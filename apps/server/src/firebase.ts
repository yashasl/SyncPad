import { decodeProtectedHeader, importX509, jwtVerify, type CryptoKey } from 'jose';
import type { IdentityClaims } from './accounts.js';
import type { FirebaseConfig } from './config.js';

/** Google's public certificates for Firebase ID tokens (documented in "Verify ID tokens"). */
export const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

/** Only accept a token if the user signed in this recently (Firebase guidance for sessions). */
export const MAX_AUTH_AGE_SEC = 5 * 60;
const CLOCK_SKEW_SEC = 5;
const MIN_REFRESH_INTERVAL_MS = 60_000;

export class TokenError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TokenError';
  }
}

type Fetch = typeof fetch;

function maxAgeMs(cacheControl: string | null): number {
  const m = /max-age=(\d+)/i.exec(cacheControl ?? '');
  const sec = m ? Number(m[1]) : 3600;
  return Math.min(Math.max(sec, 60), 24 * 3600) * 1000;
}

/**
 * Verifies Firebase ID tokens without the Admin SDK, following Firebase's "Verify ID tokens
 * using a third-party JWT library": RS256, kid from Google's certificates (cached per
 * Cache-Control max-age), exp in the future, iat and auth_time in the past, aud = project id,
 * iss = https://securetoken.google.com/<projectId>, non-empty sub. SyncPad additionally
 * requires a recent sign-in, a verified email and the Google provider.
 */
export class FirebaseTokenVerifier {
  private keys = new Map<string, CryptoKey>();
  private expires = 0;
  private lastFetch = 0;
  private inflight: Promise<void> | null = null;
  readonly issuer: string;

  constructor(
    private readonly config: FirebaseConfig,
    private readonly now: () => number = Date.now,
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
  ) {
    this.issuer = `https://securetoken.google.com/${config.projectId}`;
  }

  private async refresh(): Promise<void> {
    this.inflight ??= (async () => {
      try {
        const res = await this.fetchImpl(this.config.certsUrl, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`certificate endpoint returned ${res.status}`);
        const body = (await res.json()) as Record<string, unknown>;
        const keys = new Map<string, CryptoKey>();
        for (const [kid, pem] of Object.entries(body)) {
          if (typeof pem === 'string') keys.set(kid, await importX509(pem, 'RS256'));
        }
        if (keys.size === 0) throw new Error('certificate endpoint returned no keys');
        this.keys = keys;
        this.expires = this.now() + maxAgeMs(res.headers.get('cache-control'));
      } finally {
        this.lastFetch = this.now();
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private async keyFor(kid: string): Promise<CryptoKey | undefined> {
    const stale = this.now() >= this.expires;
    // An unknown kid may mean Google rotated keys. Either way, fetch at most once a minute, so
    // a failing endpoint is not hit on every sign-in (old keys are kept if a refresh fails).
    const unknown = !this.keys.has(kid);
    const mayFetch = this.now() - this.lastFetch >= MIN_REFRESH_INTERVAL_MS;
    if ((stale || unknown) && mayFetch) await this.refresh();
    return this.keys.get(kid);
  }

  async verify(idToken: string): Promise<IdentityClaims> {
    let header;
    try {
      header = decodeProtectedHeader(idToken);
    } catch (err) {
      throw new TokenError('malformed token', { cause: err });
    }
    if (header.alg !== 'RS256') throw new TokenError('alg must be RS256');
    if (typeof header.kid !== 'string' || header.kid === '') throw new TokenError('missing kid');
    const key = await this.keyFor(header.kid);
    if (!key) throw new TokenError('unknown signing key');

    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, key, {
        algorithms: ['RS256'],
        issuer: this.issuer,
        audience: this.config.projectId,
        requiredClaims: ['exp', 'iat', 'sub', 'auth_time'],
        clockTolerance: CLOCK_SKEW_SEC,
        currentDate: new Date(this.now()),
      }));
    } catch (err) {
      throw new TokenError('token verification failed', { cause: err });
    }

    const nowSec = Math.floor(this.now() / 1000);
    const {
      iat,
      auth_time: authTime,
      sub,
    } = payload as { iat: number; auth_time: unknown; sub: string };
    if (typeof iat !== 'number' || iat > nowSec + CLOCK_SKEW_SEC)
      throw new TokenError('iat must be in the past');
    if (typeof authTime !== 'number' || authTime > nowSec + CLOCK_SKEW_SEC) {
      throw new TokenError('auth_time must be in the past');
    }
    if (nowSec - authTime > MAX_AUTH_AGE_SEC) throw new TokenError('sign-in is not recent');
    if (typeof sub !== 'string' || sub === '' || sub.length > 128) throw new TokenError('bad sub');

    const p = payload as {
      email?: unknown;
      email_verified?: unknown;
      name?: unknown;
      firebase?: { sign_in_provider?: unknown };
    };
    if (p.firebase?.sign_in_provider !== 'google.com')
      throw new TokenError('provider must be Google');
    if (p.email_verified !== true || typeof p.email !== 'string' || p.email === '') {
      throw new TokenError('email must be verified');
    }
    return {
      issuer: this.issuer,
      subject: sub,
      email: p.email.slice(0, 320),
      name: typeof p.name === 'string' ? p.name.slice(0, 200) : null,
    };
  }
}
