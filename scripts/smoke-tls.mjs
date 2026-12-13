// HTTPS-mode checks against the stack started with docker-compose.tls.yml:
//   npm run cert:dev
//   docker compose -f docker-compose.yml -f docker-compose.tls.yml up --build -d --wait
//   npm run smoke:tls
// The rest of the app is covered over HTTPS by running the other smoke tests with
// SMOKE_BASE=https://localhost NODE_EXTRA_CA_CERTS=docker/nginx/certs/ca.pem.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { connect } from 'node:tls';
import { WebSocket } from 'ws';

const HOST = process.env.TLS_HOST ?? 'localhost';
const PORT = Number(process.env.HTTPS_PORT ?? 443);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 80);
const CA = readFileSync(process.env.TLS_CA ?? 'docker/nginx/certs/ca.pem');
const ORIGIN = `https://${HOST}${PORT === 443 ? '' : `:${PORT}`}`;
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

/** TLS handshake only; resolves to the negotiated details or the error. */
function handshake(options) {
  return new Promise((resolve) => {
    const socket = connect({ host: HOST, port: PORT, servername: HOST, ca: CA, ...options });
    socket.once('secureConnect', () => {
      resolve({
        ok: socket.authorized,
        protocol: socket.getProtocol(),
        alpn: socket.alpnProtocol,
        cipher: socket.getCipher().name,
      });
      socket.end();
    });
    socket.once('error', (err) => resolve({ ok: false, error: err }));
  });
}

/** GET over HTTPS with full certificate verification against the local CA. */
function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: HOST, port: PORT, path, headers, ca: CA, servername: HOST },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// 1. The certificate chains to the local CA and names this host; modern TLS is used.
const tls13 = await handshake({ ALPNProtocols: ['h2', 'http/1.1'] });
check(
  'certificate verifies for the host and TLS 1.3 is negotiated',
  tls13.ok && tls13.protocol === 'TLSv1.3',
  tls13.error?.message ?? `${tls13.protocol} ${tls13.cipher}`,
);
check('HTTP/2 is offered (ALPN h2)', tls13.alpn === 'h2', `alpn=${tls13.alpn}`);

// 2. TLS 1.2 still works (older clients) with a forward-secret cipher.
const tls12 = await handshake({ maxVersion: 'TLSv1.2' });
check(
  'TLS 1.2 works with an ECDHE cipher',
  tls12.ok && tls12.protocol === 'TLSv1.2' && /^ECDHE-/.test(tls12.cipher),
  tls12.error?.message ?? `${tls12.protocol} ${tls12.cipher}`,
);

// 3. TLS 1.0/1.1 are refused by the server. SECLEVEL=0 lets this client offer them, so the
// refusal must come from nginx (a protocol_version alert), not from the client's own policy.
const old = await handshake({
  minVersion: 'TLSv1',
  maxVersion: 'TLSv1.1',
  ciphers: 'DEFAULT@SECLEVEL=0',
});
check(
  'TLS 1.0 and 1.1 are refused by the server',
  !old.ok && /alert protocol version|unsupported protocol/i.test(old.error?.message ?? ''),
  old.error?.message ?? `negotiated ${old.protocol}`,
);

// 4. Plain HTTP redirects to HTTPS, keeping path and query; the health check is not redirected.
for (const port of [HTTP_PORT, 8080]) {
  const res = await fetch(`http://${HOST}:${port}/some/path?x=1`, { redirect: 'manual' });
  check(
    `http://…:${port} redirects to https with 301`,
    res.status === 301 && res.headers.get('location') === `${ORIGIN}/some/path?x=1`,
    `${res.status} ${res.headers.get('location')}`,
  );
}
const healthz = await fetch(`http://${HOST}:${HTTP_PORT}/healthz`, { redirect: 'manual' });
check('/healthz answers over plain HTTP for the container check', healthz.status === 200);

// 5. The app is served over HTTPS with the security headers. No HSTS for localhost (it would
// force https on every localhost port, including the Vite dev server), HSTS for real hosts.
const page = await get('/');
check(
  'the app loads over HTTPS with CSP and nosniff',
  page.statusCode === 200 &&
    /default-src 'self'/.test(page.headers['content-security-policy'] ?? '') &&
    page.headers['x-content-type-options'] === 'nosniff',
  `status ${page.statusCode}`,
);
check(
  'no HSTS header for localhost',
  page.headers['strict-transport-security'] === undefined,
  page.headers['strict-transport-security'] ?? 'absent',
);
const named = await get('/', { Host: 'pad.example.com' });
check(
  'HSTS (1 year) for a real host name',
  named.headers['strict-transport-security'] === 'max-age=31536000',
  named.headers['strict-transport-security'] ?? 'absent',
);

// 6. WebSockets work over TLS (wss://) with the https origin; the old http origin is refused.
const history = await new Promise((resolve) => {
  const ws = new WebSocket(`wss://${HOST}:${PORT}/ws?doc=${randomUUID()}`, {
    origin: ORIGIN,
    ca: CA,
  });
  const timer = setTimeout(() => {
    ws.terminate();
    resolve(null);
  }, 10_000);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', clientId: randomUUID(), since: 0 })));
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'history' && msg.done) {
      clearTimeout(timer);
      ws.close();
      resolve(msg);
    }
  });
  ws.on('error', () => {
    clearTimeout(timer);
    resolve(null);
  });
});
check('wss:// connects and receives history', history !== null && Array.isArray(history.ops));

const httpOrigin = await new Promise((resolve) => {
  const ws = new WebSocket(`wss://${HOST}:${PORT}/ws?doc=${randomUUID()}`, {
    origin: `http://${HOST}:8080`,
    ca: CA,
  });
  ws.on('open', () => {
    ws.terminate();
    resolve(101);
  });
  ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
  ws.on('error', () => resolve(0));
});
check(
  'an http:// Origin is refused in HTTPS mode (403)',
  httpOrigin === 403,
  `status ${httpOrigin}`,
);

console.log(failures === 0 ? '\nTLS SMOKE OK' : `\nTLS SMOKE FAILED (${failures} checks)`);
process.exit(failures === 0 ? 0 : 1);
