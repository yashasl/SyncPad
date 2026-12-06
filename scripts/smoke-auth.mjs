// End-to-end sign-in smoke test against the Docker stack started with the auth-test override:
//   docker compose -f docker-compose.yml -f docker-compose.auth-test.yml up --build -d --wait
//   npm run smoke:auth
// It runs the fake OpenID provider on the host (port 9000) in this process. The server
// container reaches it as host.docker.internal; this "browser" reaches it as localhost.
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { startFakeOidc } from './fake-oidc.mjs';

const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8080';
const WS_BASE = BASE.replace(/^http/, 'ws');
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

class Browser {
  cookies = new Map();

  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async fetch(url, init = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', this.header());
    const res = await fetch(new URL(url, BASE), { ...init, headers, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0];
      const i = pair.indexOf('=');
      if (/max-age=0/i.test(sc)) this.cookies.delete(pair.slice(0, i));
      else this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  json(path, method, body, extra = {}) {
    return this.fetch(path, {
      method,
      headers: { Origin: BASE, 'Content-Type': 'application/json', ...extra },
      body: JSON.stringify(body),
    });
  }

  async me() {
    return (await this.fetch('/api/me')).json();
  }

  async login(email, tamper) {
    const start = await this.fetch('/api/auth/google/start?return=%2F');
    const authorize = new URL(start.headers.get('location'));
    authorize.searchParams.set('login_hint', email);
    const approved = await fetch(authorize, { redirect: 'manual' });
    const callback = new URL(approved.headers.get('location'));
    tamper?.(callback);
    // The callback is served by our app; route it through the public origin.
    const final = await this.fetch(`${callback.pathname}${callback.search}`);
    return { start, final };
  }
}

/** Opens /ws with the browser's cookies, sends hello, collects frames until close/timeout. */
function session(browser, doc, { send = [], waitMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const clientId = randomUUID();
    const frames = [];
    const ws = new WebSocket(`${WS_BASE}/ws?doc=${doc}`, {
      origin: BASE,
      headers: browser?.cookies.size ? { Cookie: browser.header() } : {},
    });
    let closeCode = null;
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', clientId, since: 0 }));
      setTimeout(() => {
        for (const make of send) ws.send(JSON.stringify({ type: 'op', op: make(clientId) }));
      }, 300);
    });
    ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
    ws.on('close', (code) => {
      closeCode = code;
    });
    setTimeout(() => {
      if (ws.readyState === ws.OPEN) ws.close();
      setTimeout(() => resolve({ frames, closeCode }), 100);
    }, waitMs);
  });
}

const roleIn = (frames) => frames.find((f) => f.type === 'access')?.role ?? null;
const errorIn = (frames) => frames.find((f) => f.type === 'error')?.code ?? null;
const opsIn = (frames) =>
  frames.flatMap((f) => (f.type === 'history' ? f.ops : f.type === 'op' ? [f] : []));

const fake = await startFakeOidc({
  port: 9000,
  host: '0.0.0.0',
  issuer: 'http://host.docker.internal:9000',
  authorizeBase: 'http://localhost:9000',
});

try {
  const alice = new Browser();
  check(
    'sign-in is enabled and nobody is signed in',
    JSON.stringify(await alice.me()) === '{"authEnabled":true,"user":null}',
  );

  const aliceEmail = `alice-${randomUUID().slice(0, 6)}@example.test`;
  const { start, final } = await alice.login(aliceEmail);
  check(
    'start redirects to the provider',
    start.status === 302 &&
      start.headers.get('location').startsWith('http://localhost:9000/authorize?'),
  );
  const set = final.headers.getSetCookie().find((c) => c.startsWith('syncpad_session=')) ?? '';
  check(
    'callback sets an HttpOnly SameSite=Lax session cookie',
    /HttpOnly/.test(set) && /SameSite=Lax/.test(set) && /Max-Age=604800/.test(set),
    set.replace(/=[^;]+/, '=<redacted>'),
  );
  check('signed in as alice', (await alice.me()).user?.email === aliceEmail);

  check(
    'POST /api/docs without Origin is blocked (CSRF)',
    (
      await alice.fetch('/api/docs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status === 403,
  );
  const created = await alice.json('/api/docs', 'POST', {});
  const doc = (await created.json()).id;
  check(
    'POST /api/docs creates a private document',
    created.status === 201 && typeof doc === 'string',
  );

  const a = await session(alice, doc, {
    send: [(c) => ({ t: 'ins', id: { c, n: 1 }, parent: { c: '', n: 0 }, ch: 'h' })],
  });
  check(
    'owner connects with role owner and can edit',
    roleIn(a.frames) === 'owner' && opsIn(a.frames).length === 1,
  );

  const anon = await session(null, doc);
  check(
    'anonymous user is refused (FORBIDDEN, 1008)',
    errorIn(anon.frames) === 'FORBIDDEN' && anon.closeCode === 1008,
  );

  const bob = new Browser();
  const bobEmail = `bob-${randomUUID().slice(0, 6)}@example.test`;
  await bob.login(bobEmail);
  check(
    "IDOR: bob cannot read alice's members",
    (await bob.fetch(`/api/docs/${doc}/members`)).status === 404,
  );
  const shared = await alice.json(`/api/docs/${doc}/members`, 'PUT', {
    email: bobEmail,
    role: 'viewer',
  });
  check('alice shares with bob as viewer', shared.status === 200);
  const b = await session(bob, doc, {
    send: [(c) => ({ t: 'ins', id: { c, n: 2 }, parent: { c: '', n: 0 }, ch: 'X' })],
  });
  check(
    'viewer receives history but its op is rejected',
    roleIn(b.frames) === 'viewer' &&
      opsIn(b.frames).length === 1 &&
      errorIn(b.frames) === 'FORBIDDEN' &&
      b.closeCode === 1008,
  );

  const forged = await new Browser().login(`eve-${randomUUID().slice(0, 6)}@example.test`, (u) =>
    u.searchParams.set('state', 'forged'),
  );
  check('forged state is rejected', forged.final.headers.get('location') === '/?login=failed');

  const out = await alice.json('/api/logout', 'POST', {});
  check('logout clears the session', out.status === 204 && (await alice.me()).user === null);
} finally {
  await fake.close();
}

console.log(failures === 0 ? '\nAUTH SMOKE OK' : `\nAUTH SMOKE FAILED (${failures} checks)`);
process.exit(failures === 0 ? 0 : 1);
