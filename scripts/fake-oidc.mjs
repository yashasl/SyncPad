// TEST-ONLY OpenID Connect provider that stands in for Google in integration tests and the CI
// smoke test. It implements discovery, JWKS, the authorization endpoint (auto-approves the
// user named by `login_hint`) and the token endpoint (client secret, one-time codes, PKCE
// S256), and signs real RS256 ID tokens. `next(overrides)` makes the next token misbehave
// so tests can prove the server rejects it. Never run this in production.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export async function startFakeOidc({
  port = 0,
  host = '127.0.0.1',
  issuer: fixedIssuer,
  authorizeBase,
  clientId = 'fake-client-id',
  clientSecret = 'fake-client-secret',
} = {}) {
  const key = await generateKeyPair('RS256');
  const otherKey = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(key.publicKey)), kid: 'fake-1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  let nextOverrides = null;
  let issuer = fixedIssuer;

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'server_error', error_description: err.message }));
    });
  });

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readForm(req) {
    let body = '';
    for await (const chunk of req) body += chunk;
    return new URLSearchParams(body);
  }

  async function handle(req, res) {
    const url = new URL(req.url, issuer);
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${authorizeBase ?? issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        scopes_supported: ['openid', 'email', 'profile'],
      });
    }
    if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });

    if (url.pathname === '/authorize' && req.method === 'GET') {
      const p = url.searchParams;
      if (p.get('client_id') !== clientId) return json(res, 400, { error: 'unauthorized_client' });
      if (p.get('response_type') !== 'code')
        return json(res, 400, { error: 'unsupported_response_type' });
      if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) {
        return json(res, 400, {
          error: 'invalid_request',
          error_description: 'PKCE S256 required',
        });
      }
      const email = p.get('login_hint') ?? 'alice@example.test';
      const code = b64url(randomBytes(24));
      codes.set(code, {
        email,
        sub: `fake-${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24)}`,
        nonce: p.get('nonce'),
        redirectUri: p.get('redirect_uri'),
        challenge: p.get('code_challenge'),
      });
      const back = new URL(p.get('redirect_uri'));
      back.searchParams.set('code', code);
      if (p.get('state') !== null) back.searchParams.set('state', p.get('state'));
      res.writeHead(302, { Location: back.href });
      return res.end();
    }

    if (url.pathname === '/token' && req.method === 'POST') {
      const form = await readForm(req);
      let id = form.get('client_id');
      let secret = form.get('client_secret');
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
      if (basic) {
        const [u, s] = Buffer.from(basic[1], 'base64').toString().split(':');
        id = decodeURIComponent(u);
        secret = decodeURIComponent(s);
      }
      if (id !== clientId || secret !== clientSecret)
        return json(res, 401, { error: 'invalid_client' });
      const grant = codes.get(form.get('code'));
      codes.delete(form.get('code')); // one-time use
      if (form.get('grant_type') !== 'authorization_code' || !grant) {
        return json(res, 400, { error: 'invalid_grant' });
      }
      if (form.get('redirect_uri') !== grant.redirectUri) {
        return json(res, 400, {
          error: 'invalid_grant',
          error_description: 'redirect_uri mismatch',
        });
      }
      const verifier = form.get('code_verifier') ?? '';
      if (b64url(createHash('sha256').update(verifier).digest()) !== grant.challenge) {
        return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
      }
      const o = nextOverrides ?? {};
      nextOverrides = null;
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        email: o.email ?? grant.email,
        email_verified: o.email_verified ?? true,
        name: grant.email.split('@')[0],
      };
      // `'nonce' in o` (not ??) so that { nonce: null } really omits the claim.
      const nonce = 'nonce' in o ? o.nonce : grant.nonce;
      if (nonce !== null) claims.nonce = nonce;
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'fake-1' })
        .setIssuer(o.iss ?? issuer)
        .setSubject(grant.sub)
        .setAudience(o.aud ?? clientId)
        .setIssuedAt(o.iat ?? now)
        .setExpirationTime(o.exp ?? now + 300)
        .sign(o.wrongKey ? otherKey.privateKey : key.privateKey);
      return json(res, 200, {
        access_token: b64url(randomBytes(24)),
        token_type: 'Bearer',
        expires_in: 300,
        id_token: idToken,
      });
    }
    return json(res, 404, { error: 'not_found' });
  }

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actualPort = server.address().port;
  issuer ??= `http://${host}:${actualPort}`;

  return {
    issuer,
    port: actualPort,
    clientId,
    clientSecret,
    /** Overrides for the next ID token only: { nonce, aud, iss, exp, iat, email, email_verified, wrongKey }. */
    next(overrides) {
      nextOverrides = overrides;
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

// `node scripts/fake-oidc.mjs` runs it standalone (used by the CI smoke test).
if (import.meta.url === new URL(process.argv[1] ?? '', 'file:').href) {
  const p = await startFakeOidc({
    port: Number(process.env.FAKE_OIDC_PORT ?? 9000),
    host: process.env.FAKE_OIDC_HOST ?? '0.0.0.0',
    issuer: process.env.FAKE_OIDC_ISSUER,
    authorizeBase: process.env.FAKE_OIDC_AUTHORIZE_BASE,
  });
  console.log(`fake OIDC provider listening on ${p.port}, issuer ${p.issuer}`);
}
