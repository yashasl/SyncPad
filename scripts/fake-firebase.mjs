// TEST-ONLY stand-in for Firebase Authentication's token signing. It serves X.509
// certificates in the same JSON shape as Google's endpoint
// (https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com)
// and mints RS256 ID tokens shaped like Firebase's, with overrides so tests can prove the
// server rejects bad tokens. Point the server at it with FIREBASE_CERTS_URL. Never use in
// production.
import 'reflect-metadata';
import { createServer } from 'node:http';
import * as x509 from '@peculiar/x509';
import { SignJWT } from 'jose';

const ALG = {
  name: 'RSASSA-PKCS1-v1_5',
  hash: 'SHA-256',
  publicExponent: new Uint8Array([1, 0, 1]),
  modulusLength: 2048,
};

async function selfSigned(cn) {
  const keys = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: String(Date.now()),
    name: `CN=${cn}`,
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 7 * 86_400_000),
    signingAlgorithm: ALG,
    keys,
  });
  return { privateKey: keys.privateKey, pem: cert.toString('pem') };
}

export async function startFakeFirebase({
  port = 0,
  host = '127.0.0.1',
  projectId = 'syncpad-test',
} = {}) {
  const good = await selfSigned('fake-securetoken');
  const other = await selfSigned('not-google');
  const kid = 'fake-kid-1';
  let certFetches = 0;

  const server = createServer((req, res) => {
    if (req.url === '/certs') {
      certFetches++;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
      });
      return res.end(JSON.stringify({ [kid]: good.pem }));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const actualPort = server.address().port;

  return {
    projectId,
    certsUrl: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/certs`,
    port: actualPort,
    get certFetches() {
      return certFetches;
    },
    /**
     * Mints a Firebase-style ID token for a Google sign-in. Overrides: iss, aud, sub, exp,
     * iat, auth_time, email, email_verified, provider, kid, alg, wrongKey.
     */
    async mint(email = 'alice@example.test', o = {}) {
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        name: email.split('@')[0],
        email,
        email_verified: o.email_verified ?? true,
        auth_time: o.auth_time ?? now,
        user_id: `uid-${email}`,
        firebase: {
          identities: { 'google.com': ['1234567890'], email: [email] },
          sign_in_provider: o.provider ?? 'google.com',
        },
      };
      if ('email' in o) claims.email = o.email;
      const alg = o.alg ?? 'RS256';
      if (alg === 'HS256') {
        // A token "signed" with a shared secret: must be rejected (alg confusion).
        return new SignJWT(claims)
          .setProtectedHeader({ alg: 'HS256', kid })
          .setIssuer(o.iss ?? `https://securetoken.google.com/${projectId}`)
          .setAudience(o.aud ?? projectId)
          .setSubject('sub' in o ? o.sub : `uid-${email}`)
          .setIssuedAt(o.iat ?? now)
          .setExpirationTime(o.exp ?? now + 3600)
          .sign(new TextEncoder().encode('x'.repeat(32)));
      }
      return new SignJWT(claims)
        .setProtectedHeader({ alg, kid: o.kid ?? kid, typ: 'JWT' })
        .setIssuer(o.iss ?? `https://securetoken.google.com/${projectId}`)
        .setAudience(o.aud ?? projectId)
        .setSubject('sub' in o ? o.sub : `uid-${email}`)
        .setIssuedAt(o.iat ?? now)
        .setExpirationTime(o.exp ?? now + 3600)
        .sign(o.wrongKey ? other.privateKey : good.privateKey);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
