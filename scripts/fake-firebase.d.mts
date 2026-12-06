export interface FakeFirebaseOptions {
  port?: number;
  host?: string;
  projectId?: string;
}

export interface TokenOverrides {
  iss?: string;
  aud?: string;
  sub?: string;
  exp?: number;
  iat?: number;
  auth_time?: number;
  email?: string;
  email_verified?: boolean;
  provider?: string;
  kid?: string;
  alg?: 'RS256' | 'HS256';
  wrongKey?: boolean;
}

export interface FakeFirebase {
  projectId: string;
  certsUrl: string;
  port: number;
  readonly certFetches: number;
  mint(email?: string, overrides?: TokenOverrides): Promise<string>;
  close(): Promise<void>;
}

export function startFakeFirebase(options?: FakeFirebaseOptions): Promise<FakeFirebase>;
