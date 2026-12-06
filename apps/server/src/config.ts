export interface OidcConfig {
  /** OpenID Connect issuer; Google by default. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Allows an http:// issuer. Only for the test provider; never for Google. */
  allowInsecure: boolean;
}

export interface Config {
  databaseUrl: string;
  /** Public origin of the app (used for the OAuth redirect URI and Secure cookies). */
  publicUrl: string;
  /** null when sign-in is not configured: v0.1 link-only mode. */
  oidc: OidcConfig | null;
  maxLoginsPerIpPer10Min: number;
  port: number;
  allowedOrigins: ReadonlySet<string>;
  trustProxy: boolean;
  maxConnectionsPerIp: number;
  maxConnectionsPerDoc: number;
  opsPerSecond: number;
  opsBurst: number;
  maxOpsPerDoc: number;
  maxNewDocsPerIpPerHour: number;
  statementTimeoutMs: number;
  /** Not configurable from env; overridable in tests. */
  helloTimeoutMs: number;
  heartbeatMs: number;
  historyPageSize: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigError(`${name} is required`);
  return v;
}

function positiveInt(env: Env, name: string, fallback: number, max = 2 ** 31 - 1): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a positive integer, got "${raw}"`);
  const n = Number(raw);
  if (n < 1 || n > max) throw new ConfigError(`${name} must be between 1 and ${max}, got ${n}`);
  return n;
}

function parseOrigins(raw: string): Set<string> {
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new ConfigError(`ALLOWED_ORIGINS entry "${entry}" is not a valid URL`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== entry) {
      throw new ConfigError(
        `ALLOWED_ORIGINS entry "${entry}" must be an exact origin like https://example.com`,
      );
    }
    out.add(entry);
  }
  if (out.size === 0) throw new ConfigError('ALLOWED_ORIGINS must list at least one origin');
  return out;
}

function bool(env: Env, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new ConfigError(`${name} must be "true" or "false", got "${raw}"`);
}

function loadOidc(env: Env): OidcConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? '';
  if (clientId === '' && clientSecret === '') return null;
  if (clientId === '' || clientSecret === '') {
    throw new ConfigError('set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither');
  }
  const issuer = env.OIDC_ISSUER?.trim() || 'https://accounts.google.com';
  const allowInsecure = bool(env, 'OIDC_ALLOW_INSECURE');
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new ConfigError(`OIDC_ISSUER "${issuer}" is not a valid URL`);
  }
  if (url.protocol !== 'https:' && !allowInsecure) {
    throw new ConfigError('OIDC_ISSUER must use https (OIDC_ALLOW_INSECURE is for tests only)');
  }
  return { issuer, clientId, clientSecret, allowInsecure };
}

/** Reads and validates configuration; throws ConfigError with a readable message. */
export function loadConfig(env: Env): Config {
  const databaseUrl = required(env, 'DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new ConfigError('DATABASE_URL must start with postgres:// or postgresql://');
  }
  const publicUrl = (env.PUBLIC_URL?.trim() || 'http://localhost:8080').replace(/\/$/, '');
  let parsedPublic: URL;
  try {
    parsedPublic = new URL(publicUrl);
  } catch {
    throw new ConfigError(`PUBLIC_URL "${publicUrl}" is not a valid URL`);
  }
  if (parsedPublic.origin !== publicUrl) {
    throw new ConfigError(`PUBLIC_URL must be an origin like https://pad.example.com`);
  }
  return {
    databaseUrl,
    publicUrl,
    oidc: loadOidc(env),
    maxLoginsPerIpPer10Min: positiveInt(env, 'MAX_LOGINS_PER_IP_PER_10_MIN', 20),
    port: positiveInt(env, 'PORT', 8080, 65535),
    allowedOrigins: parseOrigins(required(env, 'ALLOWED_ORIGINS')),
    trustProxy: bool(env, 'TRUST_PROXY'),
    maxConnectionsPerIp: positiveInt(env, 'MAX_CONNECTIONS_PER_IP', 20),
    maxConnectionsPerDoc: positiveInt(env, 'MAX_CONNECTIONS_PER_DOC', 50),
    opsPerSecond: positiveInt(env, 'OPS_PER_SECOND', 50),
    opsBurst: positiveInt(env, 'OPS_BURST', 200),
    maxOpsPerDoc: positiveInt(env, 'MAX_OPS_PER_DOC', 200_000),
    maxNewDocsPerIpPerHour: positiveInt(env, 'MAX_NEW_DOCS_PER_IP_PER_HOUR', 30),
    statementTimeoutMs: positiveInt(env, 'DB_STATEMENT_TIMEOUT_MS', 5000),
    helloTimeoutMs: 5000,
    heartbeatMs: 30_000,
    historyPageSize: 2000,
  };
}
