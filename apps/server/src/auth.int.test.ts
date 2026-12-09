import { createHash, randomUUID } from 'node:crypto';
import { Rga, type RgaSnapshot } from '@syncpad/crdt';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  startFakeFirebase,
  type FakeFirebase,
  type TokenOverrides,
} from '../../../scripts/fake-firebase.mjs';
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
let fake: FakeFirebase;
const servers: TestServer[] = [];
const clients: TestClient[] = [];

beforeAll(async () => {
  db = await createTempDatabase();
  const pool = new Pool({ connectionString: db.url, max: 1 });
  await migrate(pool);
  await pool.end();
  fake = await startFakeFirebase();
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
      firebase: {
        projectId: fake.projectId,
        apiKey: 'AIzaFakeKeyForTests_0123456789',
        authDomain: `${fake.projectId}.firebaseapp.com`,
        certsUrl: fake.certsUrl,
      },
      ...overrides,
    },
    { port, ...(logger ? { logger } : {}) },
  );
  servers.push(s);
  return { s, base };
}

/** A minimal browser: cookie jar, same-origin JSON requests. */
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
      if (/max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, (pair as string).slice(i + 1));
    }
    return res;
  }

  json(path: string, method: string, body: unknown, headers: Record<string, string> = {}) {
    return this.fetch(path, {
      method,
      headers: { Origin: this.base, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  /** What the web app does after the Firebase popup: send the ID token once. */
  async login(email: string, overrides?: TokenOverrides): Promise<Response> {
    return this.json('/api/auth/firebase', 'POST', { idToken: await fake.mint(email, overrides) });
  }

  async me(): Promise<{ authEnabled: boolean; firebase: unknown; user: { email: string } | null }> {
    return (await (await this.fetch('/api/me')).json()) as never;
  }

  join(st: Stack, doc: string) {
    return joinWith(st, doc, this.cookieHeader());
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
  expect((await b.login(email)).status).toBe(200);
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
const nowSec = () => Math.floor(Date.now() / 1000);

describe('Firebase sign-in', () => {
  it('exchanges a valid ID token for a hardened session cookie and stores only its hash', async () => {
    const st = await stack();
    const b = new Browser(st.base);
    const me0 = await b.me();
    expect(me0.authEnabled).toBe(true);
    expect(me0.firebase).toEqual({
      apiKey: 'AIzaFakeKeyForTests_0123456789',
      authDomain: `${fake.projectId}.firebaseapp.com`,
      projectId: fake.projectId,
    });
    expect(me0.user).toBeNull();

    const who = email();
    const res = await b.login(who);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { email: who, name: who.split('@')[0] } });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('syncpad_session='));
    expect(set).toMatch(/; Path=\//);
    expect(set).toMatch(/; Max-Age=604800/);
    expect(set).toMatch(/; HttpOnly/);
    expect(set).toMatch(/; SameSite=Lax/);
    expect(set).not.toMatch(/Secure/);
    expect((await b.me()).user?.email).toBe(who);

    const token = b.cookies.get('syncpad_session') as string;
    const { rows } = await st.s.pool.query<{ token_hash: Buffer; issuer: string; subject: string }>(
      `SELECT s.token_hash, u.issuer, u.subject FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE u.email = $1`,
      [who],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(rows[0]?.issuer).toBe(`https://securetoken.google.com/${fake.projectId}`);
    expect(rows[0]?.subject).toBe(`uid-${who}`);
  });

  it('marks the cookie Secure when PUBLIC_URL is https', async () => {
    const st = await stack({ publicUrl: 'https://pad.example.test' });
    const b = new Browser(st.base);
    const res = await b.login(email());
    expect(res.headers.getSetCookie()[0]).toMatch(/; Secure/);
  });

  it.each<[string, TokenOverrides]>([
    ['a token signed by a key Google does not publish', { wrongKey: true }],
    ['an unknown key id', { kid: 'not-a-google-kid' }],
    ['an HS256 token (algorithm confusion)', { alg: 'HS256' }],
    ['a token for another project (aud)', { aud: 'someone-elses-project' }],
    ['a token from another issuer', { iss: 'https://evil.example' }],
    ['an expired token', { exp: nowSec() - 60, iat: nowSec() - 3700 }],
    ['an iat in the future', { iat: nowSec() + 600 }],
    ['an auth_time in the future', { auth_time: nowSec() + 600 }],
    ['a sign-in older than 5 minutes', { auth_time: nowSec() - 600 }],
    ['an empty subject', { sub: '' }],
    ['an unverified email', { email_verified: false }],
    ['a non-Google provider', { provider: 'password' }],
  ])('rejects %s', async (_name, overrides) => {
    const st = await stack();
    const b = new Browser(st.base);
    const res = await b.login(email(), overrides);
    expect(res.status).toBe(401);
    expect(b.cookies.has('syncpad_session')).toBe(false);
    expect((await b.me()).user).toBeNull();
  });

  it('rejects a token with alg "none"', async () => {
    const st = await stack();
    const good = await fake.mint(email());
    const [, payload] = good.split('.');
    const header = Buffer.from(JSON.stringify({ alg: 'none', kid: 'fake-kid-1' })).toString(
      'base64url',
    );
    const res = await new Browser(st.base).json('/api/auth/firebase', 'POST', {
      idToken: `${header}.${payload as string}.`,
    });
    expect(res.status).toBe(401);
  });

  it('validates the request body', async () => {
    const st = await stack();
    const b = new Browser(st.base);
    expect((await b.json('/api/auth/firebase', 'POST', {})).status).toBe(400);
    expect((await b.json('/api/auth/firebase', 'POST', { idToken: 5 })).status).toBe(400);
    expect(
      (await b.json('/api/auth/firebase', 'POST', { idToken: 'x'.repeat(30), extra: 1 })).status,
    ).toBe(400);
    expect(
      (await b.json('/api/auth/firebase', 'POST', { idToken: 'not.a.jwt.at.all' })).status,
    ).toBe(400);
    expect(
      (await b.json('/api/auth/firebase', 'POST', { idToken: 'xxxxxxxxxxxxxxxxxxxxxxxx' })).status,
    ).toBe(401);
  });

  it('requires an allowed Origin and JSON for the token exchange (login CSRF)', async () => {
    const st = await stack();
    const b = new Browser(st.base);
    const idToken = await fake.mint(email());
    const noOrigin = await b.fetch('/api/auth/firebase', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    expect(noOrigin.status).toBe(403);
    expect(
      (await b.json('/api/auth/firebase', 'POST', { idToken }, { Origin: 'https://evil.example' }))
        .status,
    ).toBe(403);
    expect(
      (await b.json('/api/auth/firebase', 'POST', { idToken }, { 'Content-Type': 'text/plain' }))
        .status,
    ).toBe(415);
    expect(b.cookies.has('syncpad_session')).toBe(false);
  });

  it('caches Google certificates instead of fetching them per sign-in', async () => {
    const st = await stack();
    const before = fake.certFetches;
    for (let i = 0; i < 3; i++) await signedIn(st, email());
    expect(fake.certFetches - before).toBe(1);
  });

  it('rate limits sign-in attempts per IP', async () => {
    const st = await stack({ maxLoginsPerIpPer10Min: 3 });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await new Browser(st.base).login(email())).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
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
    const token = b.cookies.get('syncpad_session') as string;
    const r = await b.json('/api/logout', 'POST', {});
    expect(r.status).toBe(204);
    expect(b.cookies.has('syncpad_session')).toBe(false);
    expect((await c.closed).code).toBe(1000);
    const hash = createHash('sha256').update(token).digest();
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1', [hash]),
    ).toBe(0);
    expect((await b.me()).user).toBeNull();
  });

  it('reports sign-in as disabled when Firebase is not configured', async () => {
    const st = await stack({ firebase: null });
    const b = new Browser(st.base);
    expect(await b.me()).toEqual({ authEnabled: false, firebase: null, user: null });
    expect((await b.json('/api/auth/firebase', 'POST', { idToken: 'x'.repeat(30) })).status).toBe(
      404,
    );
  });

  it('never logs session tokens, ID tokens, emails or document ids', async () => {
    const lines: string[] = [];
    const capture: Logger = {
      info: (m, f) => lines.push(JSON.stringify({ m, f })),
      warn: (m, f) => lines.push(JSON.stringify({ m, f })),
      error: (m, f) => lines.push(JSON.stringify({ m, f })),
    };
    const st = await stack({}, capture);
    const who = email();
    const idToken = await fake.mint(who);
    const b = new Browser(st.base);
    expect((await b.json('/api/auth/firebase', 'POST', { idToken })).status).toBe(200);
    const doc = await newDoc(b);
    const c = await b.join(st, doc);
    c.send(ins(c.clientId, 1, ROOT_ID, 'x'));
    await c.waitForSeen(1);
    await new Browser(st.base).login(email(), { wrongKey: true });
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join('\n');
    for (const secret of [b.cookies.get('syncpad_session') as string, idToken, who, doc]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('CSRF on state-changing API requests', () => {
  it('requires an allowed Origin and a JSON content type', async () => {
    const st = await stack();
    const b = await signedIn(st, email());
    const plain = await b.fetch('/api/docs', {
      method: 'POST',
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(plain.status).toBe(403);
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
    const r = await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'view' });
    expect(r.status).toBe(200);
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
    expect((await put({ email: 'not an email', role: 'editor' })).status).toBe(400); // unknown + invalid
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

describe('my documents and titles', () => {
  it('lists only my documents with my role, most recently edited first', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const first = await newDoc(alice);
    const second = await newDoc(alice);
    await newDoc(bob); // not shared with alice
    await alice.json(`/api/docs/${first}/members`, 'PUT', { email: bobEmail, role: 'viewer' });
    // Editing "first" makes it the most recently edited.
    await new Promise((r) => setTimeout(r, 20));
    const a = await alice.join(st, first);
    a.send(ins(a.clientId, 1, ROOT_ID, 'x'));
    await a.waitForSeen(1);

    const res = await alice.fetch('/api/docs');
    expect(res.status).toBe(200);
    const { documents } = (await res.json()) as {
      documents: { id: string; title: string; role: string; updatedAt: string }[];
    };
    expect(documents.map((d) => [d.id, d.role, d.title])).toEqual([
      [first, 'owner', ''],
      [second, 'owner', ''],
    ]);
    expect(Date.parse(documents[0]?.updatedAt as string)).toBeGreaterThan(
      Date.parse(documents[1]?.updatedAt as string),
    );
    const bobs = (await (await bob.fetch('/api/docs')).json()) as {
      documents: { id: string; role: string }[];
    };
    expect(bobs.documents.find((d) => d.id === first)?.role).toBe('viewer');
    expect((await new Browser(st.base).fetch('/api/docs')).status).toBe(401);
  });

  it('lets owners and editors rename, and pushes the title to open sockets', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    const watcher = await bob.join(st, doc);
    expect(watcher.messages[0]).toEqual({
      type: 'access',
      role: 'editor',
      canRename: true,
      title: '',
    });

    const r = await alice.json(`/api/docs/${doc}/title`, 'PUT', { title: '  Plan 🚀 ' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ title: 'Plan 🚀' });
    await watcher.waitFor((m) => m.type === 'title' && m.title === 'Plan 🚀');
    expect((await bob.json(`/api/docs/${doc}/title`, 'PUT', { title: 'Bob' })).status).toBe(200);

    const late = await alice.join(st, doc);
    expect(late.messages[0]).toMatchObject({ type: 'access', role: 'owner', title: 'Bob' });
  });

  it('refuses rename to viewers, link-only users and strangers (IDOR)', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const carol = await signedIn(st, email());
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'viewer' });
    await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'edit' });
    expect((await bob.json(`/api/docs/${doc}/title`, 'PUT', { title: 'x' })).status).toBe(404);
    expect((await carol.json(`/api/docs/${doc}/title`, 'PUT', { title: 'x' })).status).toBe(404);
    expect(
      (await new Browser(st.base).json(`/api/docs/${doc}/title`, 'PUT', { title: 'x' })).status,
    ).toBe(401);
    // A link editor can type but cannot rename, and is told so.
    const linkEditor = await joinWith(st, doc);
    expect(linkEditor.messages[0]).toMatchObject({ role: 'editor', canRename: false });
    const { rows } = await st.s.pool.query<{ title: string }>(
      'SELECT title FROM documents WHERE id = $1',
      [doc],
    );
    expect(rows).toEqual([{ title: '' }]);
  });

  it('validates titles and requires CSRF protection', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const put = (body: unknown, headers?: Record<string, string>) =>
      alice.json(`/api/docs/${doc}/title`, 'PUT', body, headers);
    expect((await put({ title: 'x'.repeat(201) })).status).toBe(400);
    expect((await put({ title: '😀'.repeat(200) })).status).toBe(200); // 200 characters
    expect((await put({ title: 'a\u0000b' })).status).toBe(400);
    expect((await put({ title: 'line\nbreak' })).status).toBe(400);
    expect((await put({ title: 5 })).status).toBe(400);
    expect((await put({ title: 'ok', extra: 1 })).status).toBe(400);
    expect((await put({ title: 'ok' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await put({ title: 'ok' }, { 'Content-Type': 'text/plain' })).status).toBe(415);
  });
});

describe('presence names', () => {
  it('shows the account name to collaborators and Anonymous for link users', async () => {
    const st = await stack();
    const alice = await signedIn(st, 'alice.liddell@example.test');
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'view' });
    await alice.join(st, doc);
    const anon = await joinWith(st, doc);
    const snapshot = anon.messages.find((m) => m.type === 'peers') as {
      peers: { name: string }[];
    };
    expect(snapshot.peers.map((p) => p.name)).toEqual(['alice.liddell']);
  });
});

describe('import a text file', () => {
  it('creates a private, owned document whose history replays to the exact text', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const text = 'Hello 😀\r\nline two\r\n\ttabbed — end';
    const r = await alice.json('/api/import', 'POST', { title: ' notes.txt ', text });
    expect(r.status).toBe(201);
    const { id, characters } = (await r.json()) as { id: string; characters: number };
    const expected = text.replace(/\r\n/g, '\n');
    expect(characters).toBe([...expected].length);

    const c = await alice.join(st, id);
    expect(c.messages[0]).toMatchObject({ type: 'access', role: 'owner', title: 'notes.txt' });
    // Imports are snapshotted right away, so the client loads a snapshot, not every op.
    const snap = c.messages.find((m) => m.type === 'snapshot');
    expect(snap).toMatchObject({ type: 'snapshot', seq: characters });
    expect(c.seen()).toEqual([]);
    expect(c.replicaText()).toBe(expected);
    // The imported document keeps working: the owner can type after it.
    const replica = Rga.fromSnapshot(c.clientId, (snap as { state: RgaSnapshot }).state);
    c.send(replica.localInsert(replica.visibleLength, '!'));
    await c.waitForSeen(1);

    const anon = await joinWith(st, id);
    expect(anon.messages.some(isError('FORBIDDEN'))).toBe(true);
    const list = (await (await alice.fetch('/api/docs')).json()) as {
      documents: { id: string; title: string }[];
    };
    expect(list.documents.find((d) => d.id === id)?.title).toBe('notes.txt');
  });

  it('imports an empty file', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const r = await alice.json('/api/import', 'POST', { title: 'empty', text: '' });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    const c = await alice.join(st, id);
    expect(c.seen()).toEqual([]);
  });

  it('validates the request', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const post = (body: unknown, headers?: Record<string, string>) =>
      alice.json('/api/import', 'POST', body, headers);
    expect((await post({ title: 'x', text: 'a'.repeat(50_001) })).status).toBe(413);
    expect((await post({ title: 'x', text: '😀'.repeat(50_000) })).status).toBe(201);
    expect((await post({ title: 'x', text: 'broken \ud83d emoji' })).status).toBe(400);
    expect((await post({ title: 'x', text: 5 })).status).toBe(400);
    expect((await post({ title: 'a\nb', text: 'ok' })).status).toBe(400);
    expect((await post({ title: 'x', text: 'ok', extra: 1 })).status).toBe(400);
    expect(
      (await post({ title: 'x', text: 'ok' }, { Origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect(
      (await new Browser(st.base).json('/api/import', 'POST', { title: 'x', text: 'ok' })).status,
    ).toBe(401);
  });

  it('keeps the small body limit on other API routes', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const big = await alice.json(`/api/docs/${doc}/title`, 'PUT', { title: 'x'.repeat(20_000) });
    expect(big.status).toBe(413);
  });
});

describe('document management', () => {
  it('lets the owner delete a document: data gone, open sockets told and not reconnecting', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    const a = await alice.join(st, doc);
    a.send(ins(a.clientId, 1, ROOT_ID, 'x'));
    await a.waitForSeen(1);
    const b = await bob.join(st, doc);

    expect((await bob.json(`/api/docs/${doc}`, 'DELETE', {})).status).toBe(404); // not owner
    expect(
      (await alice.json(`/api/docs/${doc}`, 'DELETE', {}, { Origin: 'https://evil.example' }))
        .status,
    ).toBe(403);
    expect((await alice.json(`/api/docs/${doc}`, 'DELETE', {})).status).toBe(204);

    for (const c of [a, b]) {
      await c.waitFor(isError('DOC_DELETED'));
      expect((await c.closed).code).toBe(1008);
    }
    for (const table of ['documents', 'operations', 'document_members']) {
      const col = table === 'documents' ? 'id' : 'doc_id';
      expect(
        await count(st, `SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [doc]),
      ).toBe(0);
    }
    const list = (await (await alice.fetch('/api/docs')).json()) as { documents: { id: string }[] };
    expect(list.documents.some((d) => d.id === doc)).toBe(false);
  });

  it('transfers ownership to a member; the old owner becomes an editor', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const carolEmail = email();
    await signedIn(st, carolEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'viewer' });
    const aliceSocket = await alice.join(st, doc);

    const put = (b: Browser, body: unknown) => b.json(`/api/docs/${doc}/owner`, 'PUT', body);
    expect((await put(alice, { email: carolEmail })).status).toBe(404); // not a member
    expect((await put(alice, { email: 'nobody@example.test' })).status).toBe(404);
    expect((await put(bob, { email: bobEmail })).status).toBe(404); // bob is not the owner
    const me = (await alice.me()).user?.email as string;
    expect((await put(alice, { email: me })).status).toBe(400);
    const r = await put(alice, { email: bobEmail });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { members: { email: string; role: string }[] };
    expect(body.members.map((m) => [m.email, m.role])).toEqual([
      [bobEmail, 'owner'],
      [me, 'editor'],
    ]);
    await aliceSocket.waitFor((m) => m.type === 'access' && m.role === 'editor');
    // Bob now manages sharing; Alice no longer can.
    expect((await bob.fetch(`/api/docs/${doc}/members`)).status).toBe(200);
    expect((await alice.fetch(`/api/docs/${doc}/members`)).status).toBe(404);
  });

  it('invites someone who has not signed in yet; access is granted on first sign-in', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const newcomer = `New.Person-${randomUUID().slice(0, 6)}@Example.test`;
    const r = await alice.json(`/api/docs/${doc}/members`, 'PUT', {
      email: newcomer,
      role: 'viewer',
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { invites: unknown[] }).invites).toEqual([
      { email: newcomer.toLowerCase(), role: 'viewer' },
    ]);
    // Changing the role of a pending invite.
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: newcomer, role: 'editor' });

    const person = await signedIn(st, newcomer.toLowerCase());
    const list = (await (await person.fetch('/api/docs')).json()) as {
      documents: { id: string; role: string }[];
    };
    expect(list.documents.find((d) => d.id === doc)?.role).toBe('editor');
    expect(roleOf(await person.join(st, doc))).toBe('editor');
    const sharing = (await (await alice.fetch(`/api/docs/${doc}/members`)).json()) as {
      invites: unknown[];
      members: { role: string }[];
    };
    expect(sharing.invites).toEqual([]);
    expect(sharing.members.map((m) => m.role)).toEqual(['owner', 'editor']);
  });

  it('cancels invites and caps them per document', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const put = (e: string, role: string | null) =>
      alice.json(`/api/docs/${doc}/members`, 'PUT', { email: e, role });
    await put('gone@example.test', 'viewer');
    const cancelled = (await (await put('gone@example.test', null)).json()) as { invites: [] };
    expect(cancelled.invites).toEqual([]);
    // The cancelled person signs in later and gets nothing.
    const gone = await signedIn(st, 'gone@example.test');
    expect(roleOf(await gone.join(st, doc))).toBeUndefined();

    await st.s.pool.query(
      `INSERT INTO document_invites (doc_id, email, role)
       SELECT $1, 'bulk' || g || '@example.test', 'viewer' FROM generate_series(1, 100) g`,
      [doc],
    );
    expect((await put('one-more@example.test', 'viewer')).status).toBe(409);
    expect((await put('bulk1@example.test', 'editor')).status).toBe(200); // existing invite
  });
});

describe('search my documents', () => {
  async function typeAndLeave(st: Stack, b: Browser, doc: string, text: string) {
    const c = await b.join(st, doc);
    const r = new Rga(c.clientId);
    for (const ch of text) c.send(r.localInsert(r.visibleLength, ch));
    await c.waitForSeen([...text].length);
    await c.close();
    const end = Date.now() + 10_000;
    for (;;) {
      const { rows } = await st.s.pool.query<{ text: string }>(
        'SELECT text FROM document_snapshots WHERE doc_id = $1',
        [doc],
      );
      if (rows[0]?.text === text) return;
      if (Date.now() > end) throw new Error('snapshot not written');
      await new Promise((res) => setTimeout(res, 50));
    }
  }

  async function search(b: Browser, q: string) {
    const r = await b.fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const body = (await r.json()) as { results?: { id: string; snippet: string | null }[] };
    return { status: r.status, results: body.results };
  }

  it('finds my documents by text or title, with a snippet', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const bob = await signedIn(st, email());
    const a1 = await newDoc(alice);
    const a2 = await newDoc(alice);
    const b1 = await newDoc(bob);
    await typeAndLeave(st, alice, a1, 'The quarterly Budget is 50% done_ok');
    await alice.json(`/api/docs/${a2}/title`, 'PUT', { title: 'Budget notes' });
    await typeAndLeave(st, bob, b1, 'Bob also has a budget');

    const found = await search(alice, 'budget');
    expect(found.status).toBe(200);
    expect(found.results?.map((r) => r.id).sort()).toEqual([a1, a2].sort());
    expect(found.results?.find((r) => r.id === a1)?.snippet).toContain('Budget');
    expect(found.results?.find((r) => r.id === a2)?.snippet).toBeNull(); // title match only
    // % and _ are literal characters, not wildcards.
    expect((await search(alice, '50%')).results?.map((r) => r.id)).toEqual([a1]);
    expect((await search(alice, 'B_dget')).results).toEqual([]); // _ would match 'u' if it were a wildcard
    // Never another user's documents.
    expect((await search(bob, 'quarterly')).results).toEqual([]);
    expect((await search(alice, ' ')).status).toBe(400);
    expect((await search(alice, 'x'.repeat(101))).status).toBe(400);
    expect((await new Browser(st.base).fetch('/api/search?q=budget')).status).toBe(401);
  });

  it('removes the snapshot with a deleted document', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    await typeAndLeave(st, alice, doc, 'secret plan');
    await alice.json(`/api/docs/${doc}`, 'DELETE', {});
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM document_snapshots WHERE doc_id = $1', [doc]),
    ).toBe(0);
  });
});

describe('version history', () => {
  /** Types text at the end through a socket and waits until it is stored. */
  async function type(c: TestClient, r: Rga, text: string, seen: number) {
    for (const ch of text) c.send(r.localInsert(r.visibleLength, ch));
    await c.waitForSeen(seen);
  }
  const getJson = async <T>(b: Browser, path: string) => {
    const res = await b.fetch(path);
    return { status: res.status, body: (await res.json()) as T };
  };

  it('groups edits into versions and rebuilds the exact text of any version', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const doc = await newDoc(alice);
    const c = await alice.join(st, doc);
    const r = new Rga(c.clientId);
    await type(c, r, 'ab😀', 3);
    // Pretend the first session happened an hour ago, then keep typing.
    await st.s.pool.query(
      `UPDATE operations SET created_at = now() - interval '1 hour' WHERE doc_id = $1`,
      [doc],
    );
    await type(c, r, 'cd', 5);

    const t = await getJson<{ latestSeq: number; versions: { seq: number; ops: number }[] }>(
      alice,
      `/api/docs/${doc}/history`,
    );
    expect(t.status).toBe(200);
    expect(t.body.latestSeq).toBe(5);
    expect(t.body.versions.map((v) => [v.seq, v.ops])).toEqual([
      [5, 2],
      [3, 3],
    ]);
    for (const [seq, text] of [
      [0, ''],
      [2, 'ab'],
      [3, 'ab😀'],
      [5, 'ab😀cd'],
    ] as const) {
      const v = await getJson<{ text: string }>(alice, `/api/docs/${doc}/history/${seq}`);
      expect(v.body.text).toBe(text);
    }
    expect((await alice.fetch(`/api/docs/${doc}/history/6`)).status).toBe(404);
  });

  it('restores a version as new edits that everyone receives, keeping the history', async () => {
    const st = await stack({}, undefined);
    const alice = await signedIn(st, email());
    const bobEmail = email();
    const bob = await signedIn(st, bobEmail);
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: bobEmail, role: 'editor' });
    const a = await alice.join(st, doc);
    const ra = new Rga(a.clientId);
    await type(a, ra, 'first draft', 11);
    a.send(ra.localDelete(0));
    a.send(ra.localDelete(0)); // "rst draft"
    await type(a, ra, ' v2', 16);
    const watcher = await bob.join(st, doc);

    const res = await bob.json(`/api/docs/${doc}/restore`, 'POST', { seq: 11 });
    expect(res.status).toBe(200);
    const { ops } = (await res.json()) as { ops: number };
    expect(ops).toBeGreaterThan(0);
    await watcher.waitForSeen(16 + ops);
    expect(watcher.replicaText()).toBe('first draft');
    // The old state is still there: restoring added history, it did not rewrite it.
    const v16 = (await (await alice.fetch(`/api/docs/${doc}/history/16`)).json()) as {
      text: string;
    };
    expect(v16.text).toBe('rst draft v2');
    const latest = (await (await alice.fetch(`/api/docs/${doc}/history/${16 + ops}`)).json()) as {
      text: string;
    };
    expect(latest.text).toBe('first draft');
  });

  it('lets only editors restore; others with access may look; strangers get 404', async () => {
    const st = await stack();
    const alice = await signedIn(st, email());
    const viewerEmail = email();
    const viewer = await signedIn(st, viewerEmail);
    const stranger = await signedIn(st, email());
    const doc = await newDoc(alice);
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: viewerEmail, role: 'viewer' });
    const c = await alice.join(st, doc);
    await type(c, new Rga(c.clientId), 'hi', 2);

    expect((await viewer.fetch(`/api/docs/${doc}/history`)).status).toBe(200);
    expect((await viewer.json(`/api/docs/${doc}/restore`, 'POST', { seq: 0 })).status).toBe(403);
    expect((await stranger.fetch(`/api/docs/${doc}/history`)).status).toBe(404);
    expect((await stranger.fetch(`/api/docs/${doc}/history/1`)).status).toBe(404);
    expect((await stranger.json(`/api/docs/${doc}/restore`, 'POST', { seq: 0 })).status).toBe(404);
    // Anonymous users with a view link can look but not restore.
    await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'view' });
    const anon = new Browser(st.base);
    expect((await anon.fetch(`/api/docs/${doc}/history/1`)).status).toBe(200);
    expect((await anon.json(`/api/docs/${doc}/restore`, 'POST', { seq: 0 })).status).toBe(403);
    // Validation and CSRF.
    const post = (body: unknown, headers?: Record<string, string>) =>
      alice.json(`/api/docs/${doc}/restore`, 'POST', body, headers);
    expect((await post({ seq: 3 })).status).toBe(400);
    expect((await post({ seq: -1 })).status).toBe(400);
    expect((await post({ seq: '1' })).status).toBe(400);
    expect((await post({ seq: 1, x: 1 })).status).toBe(400);
    expect((await post({ seq: 1 }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ seq: 0 })).status).toBe(200); // restoring the empty start is allowed
  });
});

describe('comments', () => {
  interface Thread {
    id: string;
    author: string;
    body: string;
    start: { c: string; n: number };
    end: { c: string; n: number };
    quote: string;
    resolved: boolean;
    replies: { id: string; author: string; body: string }[];
  }
  const threadsOf = async (b: Browser, doc: string) => {
    const r = await b.fetch(`/api/docs/${doc}/comments`);
    return { status: r.status, threads: ((await r.json()) as { threads?: Thread[] }).threads };
  };

  /** A private doc with "hello world" typed by Alice; returns the op ids of the text. */
  async function setup(st: Stack) {
    const aliceEmail = `alice.${randomUUID().slice(0, 6)}@example.test`;
    const alice = await signedIn(st, aliceEmail);
    const doc = await newDoc(alice);
    const c = await alice.join(st, doc);
    const r = new Rga(c.clientId);
    const ops = [...'hello world'].map((ch, i) => r.localInsert(i, ch));
    for (const op of ops) c.send(op);
    await c.waitForSeen(ops.length);
    return { alice, aliceEmail, doc, c, r, ids: ops.map((o) => o.id) };
  }

  it('creates threads and replies, pushes changes live, and keeps anchors valid after edits', async () => {
    const st = await stack();
    const { alice, aliceEmail, doc, c, r, ids } = await setup(st);
    const post = await alice.json(`/api/docs/${doc}/comments`, 'POST', {
      body: '  Is "world" right?\nCheck it. ',
      start: ids[5], // the character before "world" (the space)
      end: ids[10], // the last "d"
      quote: 'world',
    });
    expect(post.status).toBe(201);
    const { id } = (await post.json()) as { id: string };
    await c.waitFor((m) => m.type === 'comments-changed');

    const reply = await alice.json(`/api/docs/${doc}/comments/${id}/replies`, 'POST', {
      body: 'Yes 👍',
    });
    expect(reply.status).toBe(201);
    const { threads } = await threadsOf(alice, doc);
    expect(threads).toHaveLength(1);
    expect(threads?.[0]).toMatchObject({
      id,
      author: aliceEmail.split('@')[0],
      body: 'Is "world" right?\nCheck it.',
      start: ids[5],
      end: ids[10],
      quote: 'world',
      resolved: false,
      replies: [{ body: 'Yes 👍' }],
    });
    // Text inserted before the comment does not detach it: the anchors are character ids.
    c.send(r.localInsert(0, '>'));
    await c.waitForSeen(12);
    expect(r.visibleCountThrough(ids[5]!)).toBe(7);
    expect(r.visibleCountThrough(ids[10]!)).toBe(12);
    expect(r.text().slice(7, 12)).toBe('world');

    expect(
      (await alice.json(`/api/docs/${doc}/comments/${id}`, 'PUT', { resolved: true })).status,
    ).toBe(200);
    expect((await threadsOf(alice, doc)).threads?.[0]?.resolved).toBe(true);
    expect((await alice.json(`/api/docs/${doc}/comments/${id}`, 'DELETE', {})).status).toBe(204);
    expect((await threadsOf(alice, doc)).threads).toEqual([]);
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM comments WHERE doc_id = $1', [doc]),
    ).toBe(0);
  });

  it('enforces who may read, write, resolve and delete', async () => {
    const st = await stack();
    const { alice, doc, ids } = await setup(st);
    const viewerEmail = email();
    const editorEmail = email();
    const viewer = await signedIn(st, viewerEmail);
    const editor = await signedIn(st, editorEmail);
    const stranger = await signedIn(st, email());
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: viewerEmail, role: 'viewer' });
    await alice.json(`/api/docs/${doc}/members`, 'PUT', { email: editorEmail, role: 'editor' });
    const anchor = { start: ids[0], end: ids[4], quote: 'hello' };

    // A viewer may comment; a stranger and an anonymous user may not even see comments.
    const v = await viewer.json(`/api/docs/${doc}/comments`, 'POST', { body: 'nice', ...anchor });
    expect(v.status).toBe(201);
    const { id } = (await v.json()) as { id: string };
    expect((await threadsOf(stranger, doc)).status).toBe(404);
    expect(
      (await stranger.json(`/api/docs/${doc}/comments`, 'POST', { body: 'x', ...anchor })).status,
    ).toBe(404);
    expect(
      (
        await new Browser(st.base).json(`/api/docs/${doc}/comments`, 'POST', {
          body: 'x',
          ...anchor,
        })
      ).status,
    ).toBe(401);
    // With view link access, anonymous users can read comments but not write.
    await alice.json(`/api/docs/${doc}/link-access`, 'PUT', { linkAccess: 'view' });
    expect((await threadsOf(new Browser(st.base), doc)).status).toBe(200);

    // Resolve: the author or an editor; a stranger cannot.
    const other = await signedIn(st, email());
    await alice.json(`/api/docs/${doc}/members`, 'PUT', {
      email: (await other.me()).user?.email,
      role: 'viewer',
    });
    expect(
      (await other.json(`/api/docs/${doc}/comments/${id}`, 'PUT', { resolved: true })).status,
    ).toBe(403);
    expect(
      (await editor.json(`/api/docs/${doc}/comments/${id}`, 'PUT', { resolved: true })).status,
    ).toBe(200);
    expect(
      (await viewer.json(`/api/docs/${doc}/comments/${id}`, 'PUT', { resolved: false })).status,
    ).toBe(200);
    // Delete: the author or the owner; an editor who is not the author cannot.
    expect((await editor.json(`/api/docs/${doc}/comments/${id}`, 'DELETE', {})).status).toBe(403);
    expect((await alice.json(`/api/docs/${doc}/comments/${id}`, 'DELETE', {})).status).toBe(204);
  });

  it('validates comments and requires CSRF protection', async () => {
    const st = await stack();
    const { alice, doc, ids } = await setup(st);
    const post = (body: unknown, headers?: Record<string, string>) =>
      alice.json(`/api/docs/${doc}/comments`, 'POST', body, headers);
    const ok = { body: 'ok', start: ids[0], end: ids[1], quote: 'he' };
    expect((await post({ ...ok, body: '   ' })).status).toBe(400);
    expect((await post({ ...ok, body: 'x'.repeat(2001) })).status).toBe(400);
    expect((await post({ ...ok, body: 'bad\u0000char' })).status).toBe(400);
    expect((await post({ ...ok, start: { c: 'ghost', n: 9 } })).status).toBe(400); // not in doc
    expect((await post({ ...ok, start: { c: 'x', n: 0 } })).status).toBe(400);
    expect((await post({ ...ok, quote: 'q'.repeat(201) })).status).toBe(400);
    expect((await post({ ...ok, extra: 1 })).status).toBe(400);
    expect((await post(ok, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ ...ok, start: { c: '', n: 0 } })).status).toBe(201); // ROOT is fine
    const missing = randomUUID();
    expect(
      (await alice.json(`/api/docs/${doc}/comments/${missing}/replies`, 'POST', { body: 'x' }))
        .status,
    ).toBe(404);
    expect((await alice.json(`/api/docs/${doc}/comments/not-a-uuid`, 'DELETE', {})).status).toBe(
      404,
    );
  });

  it('caps threads per document and deletes comments with the document', async () => {
    const st = await stack();
    const { alice, doc, ids } = await setup(st);
    await st.s.pool.query(
      `INSERT INTO comments (doc_id, author_name, body, anchor_start, anchor_end, quote)
       SELECT $1, 'bulk', 'x', '{"c":"","n":0}', '{"c":"","n":0}', '' FROM generate_series(1, 500)`,
      [doc],
    );
    const r = await alice.json(`/api/docs/${doc}/comments`, 'POST', {
      body: 'one more',
      start: ids[0],
      end: ids[1],
      quote: 'h',
    });
    expect(r.status).toBe(409);
    await alice.json(`/api/docs/${doc}`, 'DELETE', {});
    expect(
      await count(st, 'SELECT count(*)::int AS n FROM comments WHERE doc_id = $1', [doc]),
    ).toBe(0);
  });
});
