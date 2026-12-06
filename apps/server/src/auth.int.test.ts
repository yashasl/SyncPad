import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startFakeOidc, type FakeOidc, type TokenOverrides } from '../../../scripts/fake-oidc.mjs';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import { migrate } from './migrate.js';
import { createTempDatabase, type TempDatabase } from './test-db.js';
import {
  ORIGIN,
  ROOT_ID,
  TestClient,
  freePort,
  ins,
  startTestServer,
  type ServerMsg,
  type TestServer,
} from './test-server.js';

let db: TempDatabase;
let fake: FakeOidc;
const servers: TestServer[] = [];
const clients: TestClient[] = [];

beforeAll(async () => {
  db = await createTempDatabase();
  const pool = new Pool({ connectionString: db.url, max: 1 });
  await migrate(pool);
  await pool.end();
  fake = await startFakeOidc();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  for (const s of servers.splice(0)) await s.close();
});

afterAll(async () => {
  await fake.close();
  await db.drop();
});

interface Stack {
  s: TestServer;
  base: string;
}

async function stack(overrides: Partial<Config> = {}, logger?: Logger): Promise<Stack> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const s = await startTestServer(
    db.url,
    {
      publicUrl: base,
      allowedOrigins: new Set([ORIGIN, base]),
      oidc: {
        issuer: fake.issuer,
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
        allowInsecure: true,
      },
      ...overrides,
    },
    { port, ...(logger ? { logger } : {}) },
  );
  servers.push(s);
  return { s, base };
}

/** A minimal browser: cookie jar, manual redirects. */
class Browser {
  readonly cookies = new Map<string, string>();

  constructor(private readonly base: string) {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set('Cookie', this.cookieHeader());
    const res = await fetch(new URL(url, this.base), { ...init, headers, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = (pair as string).indexOf('=');
      const name = (pair as string).slice(0, i);
      const value = (pair as string).slice(i + 1);
      if (/max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  /** Runs the whole redirect dance; returns the callback URL and the final redirect. */
  async login(
    email: string,
    opts: { returnTo?: string; overrides?: TokenOverrides; tamper?: (u: URL) => void } = {},
  ): Promise<{ callback: URL; final: Response }> {
    const start = await this.fetch(
      `/api/auth/google/start?return=${encodeURIComponent(opts.returnTo ?? '/')}`,
    );
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get('location') as string);
    expect(authorize.origin).toBe(fake.issuer);
    authorize.searchParams.set('login_hint', email);
    const approved = await fetch(authorize, { redirect: 'manual' });
    const callback = new URL(approved.headers.get('location') as string);
    opts.tamper?.(callback);
    if (opts.overrides) fake.next(opts.overrides);
    const final = await this.fetch(callback.href);
    return { callback, final };
  }

  json(path: string, method: string, body: unknown, headers: Record<string, string> = {}) {
    return this.fetch(path, {
      method,
      headers: { Origin: this.base, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  async me(): Promise<{ authEnabled: boolean; user: { email: string } | null }> {
    return (await (await this.fetch('/api/me')).json()) as never;
  }

  join(st: Stack, doc: string) {
    return joinWith(st, doc, this.cookieHeader());
  }

  open(st: Stack, doc: string) {
    return openWith(st, doc, this.cookieHeader());
  }
}

async function openWith(st: Stack, doc: string, cookie: string): Promise<TestClient> {
  const c = await TestClient.open(`${st.s.wsBase}/ws?doc=${doc}`, {
    origin: st.base,
    ...(cookie ? { headers: { Cookie: cookie } } : {}),
  });
  clients.push(c);
  return c;
}

async function joinWith(st: Stack, doc: string, cookie = ''): Promise<TestClient> {
  const c = await openWith(st, doc, cookie);
  c.hello(0);
  await c.waitFor((m) => (m.type === 'history' && m.done) || m.type === 'error');
  return c;
}

const isError = (code: string) => (m: ServerMsg) => m.type === 'error' && m.code === code;
const roleOf = (c: TestClient) =>
  (c.messages.filter((m) => m.type === 'access').at(-1) as { role: string } | undefined)?.role;

async function signedIn(st: Stack, email: string): Promise<Browser> {
  const b = new Browser(st.base);
  const { final } = await b.login(email);
  expect(final.headers.get('location')).toBe('/');
  return b;
}

async function newDoc(b: Browser): Promise<string> {
  const r = await b.json('/api/docs', 'POST', {});
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

async function count(st: Stack, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await st.s.pool.query<{ n: number }>(sql, params);
  return rows[0]?.n ?? -1;
}

const email = () => `user-${randomUUID().slice(0, 8)}@example.test`;

describe('sign-in with an OpenID Connect provider', () => {
  it('signs in, sets a hardened session cookie and stores only its hash', async () => {
    const st = await stack();
    const b = new Browser(st.base);
    expect(await b.me()).toEqual({ authEnabled: true, user: null });
    const who = email();
    const { final } = await b.login(who, { returnTo: '/?doc=abc' });
    expect(final.status).toBe(302);
    expect(final.headers.get('location')).toBe('/?doc=abc');

    const set = final.headers.getSetCookie().find((c) => c.startsWith('syncpad_session='));
    expect(set).toMatch(/; Path=\//);
    expect(set).toMatch(/; Max-Age=604800/);
    expect(set).toMatch(/; HttpOnly/);
    expect(set).toMatch(/; SameSite=Lax/);
    expect(set).not.toMatch(/Secure/); // http://localhost; Secure is set when PUBLIC_URL is https

    expect((await b.me()).user?.email).toBe(who);
    const token = b.cookies.get('syncpad_session') as string;
    expect(token.length).toBeGreaterThanOrEqual(43); // 32 random bytes, base64url
    const { rows } = await st.s.pool.query<{ token_hash: Buffer; days: number }>(
      `SELECT s.token_hash, extract(epoch FROM s.expires_at - now()) / 86400 AS days
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
      [who],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(Number(rows[0]?.days)).toBeGreaterThan(6.99);
    expect(Number(rows[0]?.days)).toBeLessThanOrEqual(7);
  });

  it('marks the cookie Secure when PUBLIC_URL is https', async () => {
    const st = await stack({ publicUrl: 'https://pad.example.test' });
    const start = await fetch(`${st.s.base}/api/auth/google/start`, { redirect: 'manual' });
    expect(start.headers.getSetCookie()[0]).toMatch(/; Secure/);
  });

  it('never redirects off-site after login', async () => {
    const st = await stack();
    for (const evil of ['//evil.example/x', 'https://evil.example', '/\\evil.example']) {
      const { final } = await new Browser(st.base).login(email(), { returnTo: evil });
      expect(final.headers.get('location')).toBe('/');
    }
  });

  it.each<[string, { overrides?: TokenOverrides; tamper?: (u: URL) => void }]>([
    ['a forged state', { tamper: (u) => u.searchParams.set('state', 'forged') }],
    ['a wrong nonce', { overrides: { nonce: 'not-the-nonce' } }],
    ['a missing nonce', { overrides: { nonce: null } }],
    ['a token signed by another key', { overrides: { wrongKey: true } }],
    ['a token for another client (aud)', { overrides: { aud: 'someone-else' } }],
    ['a token from another issuer', { overrides: { iss: 'https://evil.example' } }],
    ['an expired token', { overrides: { exp: Math.floor(Date.now() / 1000) - 3600 } }],
    ['an unverified email', { overrides: { email_verified: false } }],
  ])('rejects %s', async (_name, opts) => {
    const st = await stack();
    const b = new Browser(st.base);
    const { final } = await b.login(email(), opts);
    expect(final.headers.get('location')).toBe('/?login=failed');
    expect(b.cookies.has('syncpad_session')).toBe(false);
    expect((await b.me()).user).toBeNull();
  });

  it('rejects a callback from a browser that did not start the login (login CSRF)', async () => {
    const st = await stack();
    const attacker = new Browser(st.base);
    const { callback } = await attacker.login(email(), { tamper: () => undefined }).catch(() => {
      throw new Error('setup failed');
    });
    // The attacker's (already used) callback URL is replayed in the victim's browser.
    const victim = new Browser(st.base);
    const res = await victim.fetch(callback.href);
    expect(res.headers.get('location')).toBe('/?login=failed');
    expect((await victim.me()).user).toBeNull();
  });

  it('accepts each authorization response only once', async () => {
    const st = await stack();
    const b = new Browser(st.base);
    const { callback } = await b.login(email());
    const again = new Browser(st.base);
    again.cookies.set('syncpad_login', 'replayed');
    expect((await again.fetch(callback.href)).headers.get('location')).toBe('/?login=failed');
  });

  it('rate limits sign-in attempts per IP', async () => {
    const st = await stack({ maxLoginsPerIpPer10Min: 3 });
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push(
        (await fetch(`${st.s.base}/api/auth/google/start`, { redirect: 'manual' })).status,
      );
    }
    expect(statuses).toEqual([302, 302, 302, 429]);
  });

  it('ignores an expired session', async () => {
    const st = await stack();
    const b = await signedIn(st, email());
    const doc = await newDoc(b);
    await st.s.pool.query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
    expect((await b.me()).user).toBeNull();
    const c = await b.join(st, doc);
    expect(c.messages.some(isError('FORBIDDEN'))).toBe(true);
    expect((await c.closed).code).toBe(1008);
  });

  it('logout deletes the session, clears the cookie and closes its sockets', async () => {
    const st = await stack();
    const b = await signedIn(st, email());
    const doc = await newDoc(b);
    const c = await b.join(st, doc);
    expect(roleOf(c)).toBe('owner');
    const r = await b.json('/api/logout', 'POST', {});
    expect(r.status).toBe(204);
    expect(b.cookies.has('syncpad_session')).toBe(false);
    expect((await c.closed).code).toBe(1000);
    expect(await count(st, 'SELECT count(*)::int AS n FROM sessions', [])).toBe(
      await count(
        st,
        "SELECT count(*)::int AS n FROM sessions WHERE expires_at > now() - interval '1 day'",
        [],
      ),
    );
    expect((await b.me()).user).toBeNull();
  });

  it('reports sign-in as disabled when no client is configured', async () => {
    const st = await stack({ oidc: null });
    expect(await new Browser(st.base).me()).toEqual({ authEnabled: false, user: null });
    expect((await fetch(`${st.s.base}/api/auth/google/start`, { redirect: 'manual' })).status).toBe(
      404,
    );
  });

  it('never logs session tokens, emails or document ids', async () => {
    const lines: string[] = [];
    const capture: Logger = {
      info: (m, f) => lines.push(JSON.stringify({ m, f })),
      warn: (m, f) => lines.push(JSON.stringify({ m, f })),
      error: (m, f) => lines.push(JSON.stringify({ m, f })),
    };
    const st = await stack({}, capture);
    const who = email();
    const b = await signedIn(st, who);
    const doc = await newDoc(b);
    const c = await b.join(st, doc);
    c.send(ins(c.clientId, 1, ROOT_ID, 'x'));
    await c.waitForSeen(1);
    await new Browser(st.base).login(email(), { overrides: { wrongKey: true } });
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join('\n');
    expect(all).not.toContain(b.cookies.get('syncpad_session'));
    expect(all).not.toContain(who);
    expect(all).not.toContain(doc);
  });
});

describe('CSRF on state-changing API requests', () => {
  it('requires an allowed Origin and a JSON content type', async () => {
    const st = await stack();
    const b = await signedIn(st, email());
    expect(
      (
        await b.fetch('/api/docs', {
          method: 'POST',
          body: '{}',
          headers: { 'Content-Type': 'application/json' },
        })
      ).status,
    ).toBe(403);
    expect((await b.json('/api/docs', 'POST', {}, { Origin: 'https://evil.example' })).status).toBe(
      403,
    );
    expect((await b.json('/api/docs', 'POST', {}, { 'Content-Type': 'text/plain' })).status).toBe(
      415,
    );
    expect(
      (await b.json('/api/logout', 'POST', {}, { Origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect((await b.me()).user).not.toBeNull(); // the blocked logout did nothing
    expect((await b.json('/api/docs', 'POST', {})).status).toBe(201);
  });

  it('requires sign-in to create a private document', async () => {
    const st = await stack();
    expect((await new Browser(st.base).json('/api/docs', 'POST', {})).status).toBe(401);
  });
});

describe('roles and link access', () => {
  it('keeps a private document closed to anonymous users and non-members', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bob = await signedIn(st, email());
    const doc = await newDoc(alice);
    expect(roleOf(await alice.join(st, doc))).toBe('owner');
    for (const c of [await joinWith(st, doc), await bob.join(st, doc)]) {
      expect(c.messages.some(isError('FORBIDDEN'))).toBe(true);
      expect(c.messages.some((m) => m.type === 'history')).toBe(false);
      expect((await c.closed).code).toBe(1008);
    }
  });

  it('lets a viewer read live but rejects every op it sends', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    const a = await alice.join(st, doc);
    a.send(ins(a.clientId, 1, ROOT_ID, 'h'));
    await a.waitForSeen(1);
    const r = await alice.json(`/api/docs/${doc}/members`, 'PUT', {
      email: bobEmail,
      role: 'viewer',
    });
    expect(r.status).toBe(200);

    const v = await bob.join(st, doc);
    expect(roleOf(v)).toBe('viewer');
    expect(v.seen()).toHaveLength(1);
    a.send(ins(a.clientId, 2, { c: a.clientId, n: 1 }, 'i'));
    await v.waitForSeen(2);
    v.send(ins(v.clientId, 3, ROOT_ID, 'X'));
    await v.waitFor(isError('FORBIDDEN'));
    expect((await v.closed).code).toBe(1008);
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM operations WHERE doc_id = $1', [doc]),
    ).toBe(2);
  });

  it('closes a member socket immediately when access is revoked', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    const c = await bob.join(st, doc);
    expect(roleOf(c)).toBe('editor');
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: null });
    await c.waitFor(isError('FORBIDDEN'));
    expect((await c.closed).code).toBe(1008);
  });

  it('downgrades an editor to viewer without disconnecting', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    const c = await bob.join(st, doc);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'viewer' });
    await c.waitFor((m) => m.type === 'access' && m.role === 'viewer');
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  it('applies link access to anonymous sockets (view, then none)', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    expect(
      (await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'view' })).status,
    ).toBe(200);
    const anon = await joinWith(st, doc);
    expect(roleOf(anon)).toBe('viewer');
    await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'none' });
    await anon.waitFor(isError('FORBIDDEN'));
    expect((await anon.closed).code).toBe(1008);
  });

  it('blocks IDOR: another user cannot read or change members or link access', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    expect((await bob.fetch(`/api/docs/${doc}/members`)).status).toBe(404);
    expect(
      (await bob.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' }))
        .status,
    ).toBe(404);
    expect(
      (await bob.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'edit' })).status,
    ).toBe(404);
    expect((await new Browser(st.base).fetch(`/api/docs/${doc}/members`)).status).toBe(401);
    // An editor is still not an owner.
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    expect((await bob.fetch(`/api/docs/${doc}/members`)).status).toBe(404);
    const members = (await (await alice.fetch(`/api/docs/${doc}/members`)).json()) as {
      linkAccess: string;
      members: { role: string }[];
    };
    expect(members.linkAccess).toBe('none');
    expect(members.members.map((m) => m.role)).toEqual(['owner', 'editor']);
  });

  it('validates member updates', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const put = (body: unknown) => alice.json(`/api/docs/${doc}/members`, 'PUT', body);
    expect((await put({ email: 'nobody@example.test', role: 'editor' })).status).toBe(404);
    expect((await put({ email: 'x@example.test', role: 'owner' })).status).toBe(400);
    expect((await put({ email: 'x@example.test', role: 'editor', extra: 1 })).status).toBe(400);
    const me = (await alice.me()).user?.email as string;
    expect((await put({ email: me, role: null })).status).toBe(400);
  });

  it('makes a document private when a signed-in user creates it by typing', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = randomUUID();
    const anon = await joinWith(st, doc); // joined while the doc did not exist yet
    expect(roleOf(anon)).toBe('editor');
    const a = await alice.join(st, doc);
    a.send(ins(a.clientId, 1, ROOT_ID, 'p'));
    await a.waitForSeen(1);
    await anon.waitFor(isError('FORBIDDEN'));
    const { rows } = await st.s.pool.query<{ link_access: string; role: string }>(
      `SELECT d.link_access, m.role FROM documents d
         JOIN document_members m ON m.doc_id = d.id WHERE d.id = $1`,
      [doc],
    );
    expect(rows).toEqual([{ link_access: 'none', role: 'owner' }]);
  });

  it('keeps v0.1 anonymous documents editable by link', async () => {
    const st = await stack();
    const doc = randomUUID();
    const a = await joinWith(st, doc);
    a.send(ins(a.clientId, 1, ROOT_ID, 'v'));
    await a.waitForSeen(1);
    const b = await joinWith(st, doc);
    expect(roleOf(b)).toBe('editor');
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM document_members WHERE doc_id = $1', [doc]),
    ).toBe(0);
  });
});
