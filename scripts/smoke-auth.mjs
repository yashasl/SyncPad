// End-to-end sign-in smoke test against the Docker stack started with the auth-test override:
//   docker compose -f docker-compose.yml -f docker-compose.auth-test.yml up --build -d --wait
//   npm run smoke:auth
// It runs a fake Firebase certificate endpoint on the host (port 9000) in this process; the
// server container fetches it as host.docker.internal. Tokens are minted the way Firebase
// shapes them and exchanged at POST /api/auth/firebase, exactly like the web app does after
// the Google popup.
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { startFakeFirebase } from './fake-firebase.mjs';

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
/** Characters received: from a snapshot (if the server sent one) plus ops. */
const charsIn = (frames) =>
  (frames.find((f) => f.type === 'snapshot')?.state.nodes.length ?? 0) + opsIn(frames).length;

const fake = await startFakeFirebase({ port: 9000, host: '0.0.0.0', projectId: 'syncpad-smoke' });

try {
  const alice = new Browser();
  const me0 = await alice.me();
  check(
    'sign-in is enabled and the public Firebase config is served',
    me0.authEnabled === true &&
      me0.user === null &&
      me0.firebase?.projectId === 'syncpad-smoke' &&
      me0.firebase?.authDomain === 'syncpad-smoke.firebaseapp.com',
  );

  const aliceEmail = `alice-${randomUUID().slice(0, 6)}@example.test`;
  const signedIn = await alice.json('/api/auth/firebase', 'POST', {
    idToken: await fake.mint(aliceEmail),
  });
  const set = signedIn.headers.getSetCookie().find((c) => c.startsWith('syncpad_session=')) ?? '';
  check(
    'a valid Firebase ID token gets an HttpOnly SameSite=Lax session cookie',
    signedIn.status === 200 &&
      /HttpOnly/.test(set) &&
      /SameSite=Lax/.test(set) &&
      /Max-Age=604800/.test(set),
    set.replace(/=[^;]+/, '=<redacted>'),
  );
  check('signed in as alice', (await alice.me()).user?.email === aliceEmail);
  const https = BASE.startsWith('https://');
  check(
    `the session cookie is ${https ? '' : 'not '}Secure over ${https ? 'HTTPS' : 'HTTP'}`,
    /;\s*Secure(;|$)/i.test(set) === https,
  );

  const forged = await new Browser().json('/api/auth/firebase', 'POST', {
    idToken: await fake.mint('eve@example.test', { wrongKey: true }),
  });
  check('a token signed by an unknown key is rejected', forged.status === 401);
  const otherProject = await new Browser().json('/api/auth/firebase', 'POST', {
    idToken: await fake.mint('eve@example.test', { aud: 'another-project' }),
  });
  check('a token for another Firebase project is rejected', otherProject.status === 401);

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
  await bob.json('/api/auth/firebase', 'POST', { idToken: await fake.mint(bobEmail) });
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
      charsIn(b.frames) === 1 &&
      errorIn(b.frames) === 'FORBIDDEN' &&
      b.closeCode === 1008,
  );

  const out = await alice.json('/api/logout', 'POST', {});
  check('logout clears the session', out.status === 204 && (await alice.me()).user === null);

  // nginx limit_req on the sign-in exchange (6/min, burst 10), in front of the server's own
  // per-IP login limit. Runs last because it uses up this IP's sign-in budget for a while.
  const logins = await Promise.all(
    Array.from({ length: 20 }, () =>
      new Browser()
        .json('/api/auth/firebase', 'POST', { idToken: 'not-a-token' })
        .then(async (r) => ({ status: r.status, nginx: /nginx/i.test(await r.text()) })),
    ),
  );
  check(
    'nginx limit_req returns 429 for a burst of sign-in attempts',
    logins.some((r) => r.status === 429 && r.nginx),
    `${logins.filter((r) => r.status === 429).length}/20 limited`,
  );
} finally {
  await fake.close();
}

console.log(failures === 0 ? '\nAUTH SMOKE OK' : `\nAUTH SMOKE FAILED (${failures} checks)`);
process.exit(failures === 0 ? 0 : 1);
