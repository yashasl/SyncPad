import { describe, expect, it } from 'vitest';
import { canEdit, effectiveRole } from './accounts.js';
import { parseCookies } from './api.js';
import { safeReturnTo } from './auth.js';
import { ConfigError, loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost/db',
  ALLOWED_ORIGINS: 'http://localhost:8080',
};

describe('OIDC configuration', () => {
  it('is disabled when no Google client is configured', () => {
    expect(loadConfig(base).oidc).toBeNull();
    expect(loadConfig(base).publicUrl).toBe('http://localhost:8080');
  });

  it('defaults to Google', () => {
    const c = loadConfig({ ...base, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    expect(c.oidc).toEqual({
      issuer: 'https://accounts.google.com',
      clientId: 'id',
      clientSecret: 'secret',
      allowInsecure: false,
    });
  });

  it.each([
    [{ GOOGLE_CLIENT_ID: 'id' }, /both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET/],
    [{ GOOGLE_CLIENT_SECRET: 's' }, /both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET/],
    [
      { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', OIDC_ISSUER: 'http://idp.test' },
      /must use https/,
    ],
    [{ PUBLIC_URL: 'http://localhost:8080/app' }, /PUBLIC_URL must be an origin/],
    [{ PUBLIC_URL: 'nope' }, /not a valid URL/],
  ])('rejects invalid settings (%#)', (extra, message) => {
    expect(() => loadConfig({ ...base, ...extra })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ...extra })).toThrow(message);
  });

  it('allows an http issuer only with OIDC_ALLOW_INSECURE (test provider)', () => {
    const c = loadConfig({
      ...base,
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 's',
      OIDC_ISSUER: 'http://idp.test:9000',
      OIDC_ALLOW_INSECURE: 'true',
    });
    expect(c.oidc?.allowInsecure).toBe(true);
  });
});

describe('safeReturnTo', () => {
  it.each([
    ['/?doc=1', '/?doc=1'],
    ['/a/b', '/a/b'],
    [null, '/'],
    ['', '/'],
    ['https://evil.example', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/ x', '/'],
    ['javascript:alert(1)', '/'],
    [`/${'a'.repeat(600)}`, '/'],
  ])('%j -> %j', (input, expected) => {
    expect(safeReturnTo(input)).toBe(expected);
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
