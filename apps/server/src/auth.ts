import { randomBytes } from 'node:crypto';
import * as oidc from 'openid-client';
import type { IdentityClaims } from './accounts.js';
import type { OidcConfig } from './config.js';

export const LOGIN_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_LOGINS = 10_000;

export class LoginError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LoginError';
  }
}

interface PendingLogin {
  verifier: string;
  state: string;
  nonce: string;
  returnTo: string;
  expires: number;
}

/** Only same-site relative paths are allowed after login (no open redirects). */
export function safeReturnTo(value: string | null): string {
  if (!value || value.length > 512) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\s]/.test(value)) return '/';
  return value;
}

/**
 * OpenID Connect authorization code flow with PKCE, state and nonce (Google by default).
 * Pending logins live in memory, keyed by a random id kept in an HttpOnly cookie.
 */
export class OidcLogin {
  private config: Promise<oidc.Configuration> | null = null;
  private readonly pending = new Map<string, PendingLogin>();
  readonly redirectUri: string;

  constructor(
    private readonly settings: OidcConfig,
    publicUrl: string,
    private readonly now: () => number = Date.now,
  ) {
    this.redirectUri = `${publicUrl}/api/auth/google/callback`;
  }

  /** Discovery is lazy and retried after a failure, so startup does not depend on Google. */
  private configuration(): Promise<oidc.Configuration> {
    if (!this.config) {
      const { issuer, clientId, clientSecret, allowInsecure } = this.settings;
      this.config = oidc
        .discovery(new URL(issuer), clientId, undefined, oidc.ClientSecretPost(clientSecret), {
          // Also verify every ID token's signature against the provider's JWKS. Optional
          // per OIDC Core 3.1.3.7 for TLS token responses, but cheap defense in depth.
          execute: allowInsecure
            ? [oidc.enableNonRepudiationChecks, oidc.allowInsecureRequests]
            : [oidc.enableNonRepudiationChecks],
          timeout: 10,
        })
        .catch((err: unknown) => {
          this.config = null;
          throw err;
        });
    }
    return this.config;
  }

  /** Returns the provider URL to redirect to and the id for the login cookie. */
  async start(returnTo: string): Promise<{ location: string; loginId: string }> {
    this.prune();
    if (this.pending.size >= MAX_PENDING_LOGINS) {
      throw new LoginError('too many logins in progress, try again later');
    }
    const config = await this.configuration();
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const loginId = randomBytes(24).toString('base64url');
    this.pending.set(loginId, {
      verifier,
      state,
      nonce,
      returnTo: safeReturnTo(returnTo),
      expires: this.now() + LOGIN_TTL_MS,
    });
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: 'openid email profile',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
      prompt: 'select_account',
    });
    return { location: url.href, loginId };
  }

  /**
   * Completes the login for the callback URL. Every check (state, PKCE, ID token signature,
   * issuer, audience, expiry, nonce) is done by openid-client; the email must be verified.
   */
  async finish(
    loginId: string | undefined,
    callbackUrl: URL,
  ): Promise<{
    claims: IdentityClaims;
    returnTo: string;
  }> {
    const login = loginId ? this.pending.get(loginId) : undefined;
    if (loginId) this.pending.delete(loginId); // one attempt per login
    if (!login || login.expires <= this.now()) {
      throw new LoginError('login session missing or expired');
    }
    const config = await this.configuration();
    let tokens;
    try {
      tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: login.verifier,
        expectedState: login.state,
        expectedNonce: login.nonce,
        idTokenExpected: true,
      });
    } catch (err) {
      throw new LoginError('the identity provider response was rejected', { cause: err });
    }
    const c = tokens.claims();
    if (!c) throw new LoginError('no ID token');
    if (c.email_verified !== true || typeof c.email !== 'string' || c.email === '') {
      throw new LoginError('the account email is not verified');
    }
    const name = typeof c.name === 'string' ? c.name.slice(0, 200) : null;
    return {
      claims: { issuer: c.iss, subject: c.sub, email: c.email.slice(0, 320), name },
      returnTo: login.returnTo,
    };
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private prune(): void {
    const t = this.now();
    for (const [id, p] of this.pending) if (p.expires <= t) this.pending.delete(id);
  }
}
