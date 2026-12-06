import { describe, expect, it } from 'vitest';
import { canEdit, effectiveRole } from './accounts.js';
import { parseCookies } from './api.js';
import { ConfigError, DEFAULT_FIREBASE_CERTS_URL, loadConfig } from './config.js';
import { FirebaseTokenVerifier, TokenError } from './firebase.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost/db',
  ALLOWED_ORIGINS: 'http://localhost:8080',
};
const fb = {
  FIREBASE_PROJECT_ID: 'my-project-123',
  FIREBASE_API_KEY: 'AIzaSyB-4JxAe_0123456789abcdef',
  FIREBASE_AUTH_DOMAIN: 'my-project-123.firebaseapp.com',
};

describe('Firebase configuration', () => {
  it('is disabled when nothing is configured', () => {
    expect(loadConfig(base).firebase).toBeNull();
    expect(loadConfig(base).publicUrl).toBe('http://localhost:8080');
  });

  it('uses Google certificates by default', () => {
    expect(loadConfig({ ...base, ...fb }).firebase).toEqual({
      projectId: 'my-project-123',
      apiKey: 'AIzaSyB-4JxAe_0123456789abcdef',
      authDomain: 'my-project-123.firebaseapp.com',
      certsUrl: DEFAULT_FIREBASE_CERTS_URL,
    });
    expect(DEFAULT_FIREBASE_CERTS_URL).toBe(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
    );
  });

  it.each([
    [{ FIREBASE_PROJECT_ID: 'my-project-123' }, /together, or none/],
    [{ ...fb, FIREBASE_AUTH_DOMAIN: '' }, /together, or none/],
    [{ ...fb, FIREBASE_PROJECT_ID: 'My Project' }, /FIREBASE_PROJECT_ID must be/],
    [{ ...fb, FIREBASE_API_KEY: 'short' }, /FIREBASE_API_KEY does not look/],
    [{ ...fb, FIREBASE_AUTH_DOMAIN: 'https://x.firebaseapp.com' }, /host name/],
    [{ ...fb, FIREBASE_CERTS_URL: 'not a url' }, /FIREBASE_CERTS_URL/],
    [{ PUBLIC_URL: 'http://localhost:8080/app' }, /PUBLIC_URL must be an origin/],
    [{ PUBLIC_URL: 'nope' }, /not a valid URL/],
  ])('rejects invalid settings (%#)', (extra, message) => {
    expect(() => loadConfig({ ...base, ...extra })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ...extra })).toThrow(message);
  });
});

describe('FirebaseTokenVerifier', () => {
  const config = {
    projectId: 'p1',
    apiKey: 'k'.repeat(30),
    authDomain: 'p1.firebaseapp.com',
    certsUrl: 'https://certs.test/x509',
  };

  it('uses the issuer Firebase documents', () => {
    expect(new FirebaseTokenVerifier(config).issuer).toBe('https://securetoken.google.com/p1');
  });

  it('rejects malformed tokens and non-RS256 headers before fetching keys', async () => {
    let fetches = 0;
    const v = new FirebaseTokenVerifier(config, Date.now, () => {
      fetches++;
      return Promise.reject(new Error('should not fetch'));
    });
    const header = (h: object) => Buffer.from(JSON.stringify(h)).toString('base64url');
    await expect(v.verify('garbage')).rejects.toThrow(TokenError);
    await expect(v.verify(`${header({ alg: 'HS256', kid: 'a' })}.e30.sig`)).rejects.toThrow(
      'alg must be RS256',
    );
    await expect(v.verify(`${header({ alg: 'RS256' })}.e30.sig`)).rejects.toThrow('missing kid');
    expect(fetches).toBe(0);
  });

  it('refetches certificates for an unknown kid at most once a minute', async () => {
    let now = 1_000_000;
    let fetches = 0;
    const v = new FirebaseTokenVerifier(
      config,
      () => now,
      () => {
        fetches++;
        // A syntactically valid response with no usable keys.
        return Promise.resolve(
          new Response(JSON.stringify({}), { headers: { 'Cache-Control': 'max-age=3600' } }),
        );
      },
    );
    const token = `${Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k9' })).toString('base64url')}.e30.sig`;
    await expect(v.verify(token)).rejects.toThrow();
    await expect(v.verify(token)).rejects.toThrow();
    expect(fetches).toBe(1);
    now += 61_000;
    await expect(v.verify(token)).rejects.toThrow();
    expect(fetches).toBe(2);
  });
});

describe('parseCookies', () => {
  it('parses pairs and keeps the first value of a repeated name', () => {
    const c = parseCookies('a=1; syncpad_session=tok=en; a=2; bad; =x');
    expect(c.get('a')).toBe('1');
    expect(c.get('syncpad_session')).toBe('tok=en');
    expect(c.size).toBe(2);
    expect(parseCookies(undefined).size).toBe(0);
  });
});

describe('effective role', () => {
  it('prefers membership, then link access', () => {
    expect(effectiveRole('viewer', 'edit')).toBe('viewer');
    expect(effectiveRole('owner', 'none')).toBe('owner');
    expect(effectiveRole(null, 'edit')).toBe('editor');
    expect(effectiveRole(null, 'view')).toBe('viewer');
    expect(effectiveRole(null, 'none')).toBeNull();
  });

  it('only lets owners and editors edit', () => {
    expect([canEdit('owner'), canEdit('editor'), canEdit('viewer'), canEdit(null)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
