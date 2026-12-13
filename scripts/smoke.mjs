// End-to-end smoke test against the Docker stack, entirely through the public port.
// Usage: npm run smoke   (builds @syncpad/crdt, then runs this file)
//        SMOKE_BASE=http://localhost:8080 node scripts/smoke.mjs
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Rga } from '@syncpad/crdt';
import { WebSocket } from 'ws';

const BASE = process.env.SMOKE_BASE ?? 'http://localhost:8080';
const ORIGIN = new URL(BASE).origin;
const WS_BASE = BASE.replace(/^http/, 'ws');
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, cond, ms = 15_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Upgrade attempt; resolves to { status, body } (101 when accepted). */
function tryUpgrade(url, origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, origin === undefined ? {} : { origin });
    ws.on('open', () => resolve({ status: 101, ws }));
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    ws.on('error', (e) => resolve({ status: 0, body: e.message }));
  });
}

/** A protocol client with its own RGA replica. */
class Client {
  constructor(doc) {
    this.id = randomUUID();
    this.rga = new Rga(this.id);
    this.lastSeq = 0;
    this.ready = false;
    this.peers = new Map();
    this.ws = new WebSocket(`${WS_BASE}/ws?doc=${doc}`, { origin: ORIGIN });
    this.ws.on('open', () =>
      this.ws.send(JSON.stringify({ type: 'hello', clientId: this.id, since: 0 })),
    );
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'error') throw new Error(`server error ${msg.code}: ${msg.message}`);
      if (msg.type === 'snapshot') {
        this.rga = Rga.fromSnapshot(this.id, msg.state);
        this.lastSeq = msg.seq;
        return;
      }
      if (msg.type === 'peers') {
        for (const p of msg.peers) this.peers.set(p.clientId, p);
        return;
      }
      if (msg.type === 'peer') {
        this.peers.set(msg.clientId, msg);
        return;
      }
      if (msg.type === 'leave') {
        this.peers.delete(msg.clientId);
        return;
      }
      if (msg.type !== 'history' && msg.type !== 'op') return; // access, title, …
      const ops = msg.type === 'history' ? msg.ops : [{ seq: msg.seq, op: msg.op }];
      for (const { seq, op } of ops) {
        this.rga.apply(op);
        this.lastSeq = Math.max(this.lastSeq, seq);
      }
      if (msg.type === 'history' && msg.done) this.ready = true;
    });
  }
  type(index, ch) {
    this.ws.send(JSON.stringify({ type: 'op', op: this.rga.localInsert(index, ch) }));
  }
  remove(index) {
    this.ws.send(JSON.stringify({ type: 'op', op: this.rga.localDelete(index) }));
  }
  cursor(start, end) {
    this.ws.send(JSON.stringify({ type: 'cursor', start, end }));
  }
  close() {
    this.ws.close();
  }
}

// 1. Health through nginx -> server -> Postgres.
const health = await fetch(`${BASE}/health`);
check(
  'GET /health is 200 {"status":"ok"}',
  health.status === 200 && (await health.json()).status === 'ok',
);

// 2. Security headers on the app shell.
const page = await fetch(`${BASE}/`);
const html = await page.text();
check('GET / serves the app', page.status === 200 && html.includes('<div id="root">'));
const h = page.headers;
const csp = h.get('content-security-policy') ?? '';
for (const directive of [
  "default-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
]) {
  check(`CSP has ${directive}`, csp.includes(directive));
}
const directive = (name) =>
  csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d.startsWith(`${name} `));
check(
  'CSP connect-src allows only self + Firebase Auth APIs',
  directive('connect-src') ===
    "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
);
check(
  'CSP script-src allows only self + apis.google.com',
  directive('script-src') === "script-src 'self' https://apis.google.com",
);
check('CSP has no unsafe-inline or unsafe-eval', !/unsafe-(inline|eval)/.test(csp));
check(
  'COOP is same-origin-allow-popups',
  h.get('cross-origin-opener-policy') === 'same-origin-allow-popups',
);
check('X-Content-Type-Options: nosniff', h.get('x-content-type-options') === 'nosniff');
check('Referrer-Policy: no-referrer', h.get('referrer-policy') === 'no-referrer');
check('Permissions-Policy present', (h.get('permissions-policy') ?? '').includes('camera=()'));
check('Server header has no version', h.get('server') === 'nginx', `server: ${h.get('server')}`);
const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
const assetRes = asset ? await fetch(`${BASE}${asset}`) : undefined;
check(
  'hashed assets keep the security headers',
  assetRes?.status === 200 && assetRes.headers.get('x-content-type-options') === 'nosniff',
);

// 3. Origin check and doc validation through the proxy.
const doc = randomUUID();
const bad = await tryUpgrade(`${WS_BASE}/ws?doc=${doc}`, 'https://evil.example');
check('bad Origin -> 403', bad.status === 403, `got ${bad.status}`);
const none = await tryUpgrade(`${WS_BASE}/ws?doc=${doc}`, undefined);
check('missing Origin -> 403', none.status === 403, `got ${none.status}`);

// 4. Two clients through /ws, concurrent edits, identical text.
const a = new Client(doc);
const b = new Client(doc);
await until('both clients ready', () => a.ready && b.ready);
for (const ch of 'hello world') a.type(a.rga.text().length, ch);
for (const ch of 'SYNCPAD ') b.type(0, ch);
await until('first ops', () => a.lastSeq >= 1 && b.lastSeq >= 1);
a.remove(0);
b.type(b.rga.text().length, '!');
const expectedOps = 11 + 8 + 2;
await until('all ops delivered', () => a.lastSeq === expectedOps && b.lastSeq === expectedOps);
check(
  'two clients converge',
  a.rga.text() === b.rga.text() && a.rga.pendingCount === 0 && b.rga.pendingCount === 0,
  JSON.stringify(a.rga.text()),
);

// 4b. Presence: each client sees the other, and cursors are relayed through the proxy.
await until('presence', () => a.peers.has(b.id) && b.peers.has(a.id));
const anchor = a.rga.visibleIdAt(2);
a.cursor(anchor, anchor);
await until('cursor relayed', () => {
  const p = b.peers.get(a.id);
  return p?.start?.c === anchor.c && p.start.n === anchor.n;
});
check(
  'presence and cursors are relayed between clients',
  true,
  `B sees A at ${anchor.c.slice(0, 8)}:${anchor.n}`,
);

// 5. A late joiner rebuilds the same text from Postgres history.
const c = new Client(doc);
await until('late joiner ready', () => c.ready);
check('late joiner gets the same text from history', c.rga.text() === a.rga.text());
a.close();
b.close();
c.close();

// 6. nginx limit_req on /api (second layer, 10 r/s burst 20).
const statuses = await Promise.all(
  Array.from({ length: 60 }, () => fetch(`${BASE}/api/limit-probe`).then((r) => r.status)),
);
check(
  'nginx limit_req returns 429 under a burst',
  statuses.includes(429),
  `${statuses.filter((s) => s === 429).length}/60 limited`,
);

// 7. nginx limit_conn on /ws (20 per IP). Other clients from this machine (e.g. an open
// browser tab) also count, so open sockets until one is refused instead of assuming exactly 20.
await sleep(1000);
const held = [];
let refused = null;
for (let i = 0; i < 25 && !refused; i++) {
  const r = await tryUpgrade(`${WS_BASE}/ws?doc=${randomUUID()}`, ORIGIN);
  if (r.ws) held.push(r.ws);
  else refused = r;
}
check(
  'nginx limit_conn refuses /ws connections beyond 20 per IP',
  refused?.status === 429 &&
    /nginx/i.test(refused.body ?? '') &&
    held.length <= 20 &&
    held.length >= 1,
  `held ${held.length} before refusal, status ${refused?.status}`,
);
for (const ws of held) ws.terminate();

// 7b. nginx limit_req on new /ws handshakes (5/s, burst 50). The attempts are sequential and
// each is refused by the server (bad Origin, 403) before the next starts, so at most one is
// open at a time: a 429 here comes from the handshake rate, not from limit_conn.
await sleep(1000);
let rateLimited = null;
let attempts = 0;
while (attempts < 150 && !rateLimited) {
  attempts++;
  const r = await tryUpgrade(`${WS_BASE}/ws?doc=${randomUUID()}`, 'https://evil.example');
  if (r.ws) r.ws.terminate();
  if (r.status === 429) rateLimited = r;
}
check(
  'nginx limit_req refuses a flood of /ws handshakes',
  rateLimited !== null && /nginx/i.test(rateLimited.body ?? '') && attempts > 20,
  `429 after ${attempts} attempts`,
);
// Let the handshake budget refill (50 at 5/s) before anything else connects from this IP.
await sleep(11_000);

// 8. Postgres is not published on the host. Probing a host port is not enough (another
// Postgres may legitimately listen on 5432), so ask Docker about the compose service itself.
let publishers;
try {
  const out = execFileSync('docker', ['compose', 'ps', '--format', 'json', 'postgres'], {
    encoding: 'utf8',
  });
  publishers = out
    .trim()
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => JSON.parse(line).Publishers ?? []);
} catch (err) {
  publishers = undefined;
  console.log(`could not query docker compose: ${err.message}`);
}
check(
  'compose postgres service publishes no host port',
  Array.isArray(publishers) && publishers.every((p) => p.PublishedPort === 0),
  JSON.stringify(publishers),
);

console.log(failures === 0 ? '\nSMOKE OK' : `\nSMOKE FAILED (${failures} checks)`);
process.exit(failures === 0 ? 0 : 1);
