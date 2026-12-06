export interface FakeOidcOptions {
  port?: number;
  host?: string;
  issuer?: string;
  authorizeBase?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface TokenOverrides {
  nonce?: string | null;
  aud?: string;
  iss?: string;
  exp?: number;
  iat?: number;
  email?: string;
  email_verified?: boolean;
  wrongKey?: boolean;
}

export interface FakeOidc {
  issuer: string;
  port: number;
  clientId: string;
  clientSecret: string;
  next(overrides: TokenOverrides): void;
  close(): Promise<void>;
}

export function startFakeOidc(options?: FakeOidcOptions): Promise<FakeOidc>;
