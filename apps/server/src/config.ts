/** Public Firebase web config (not secrets) plus where to fetch token-signing certificates. */
export interface FirebaseConfig {
  projectId: string;
  apiKey: string;
  authDomain: string;
  /** Google's certificate URL; overridable only for the test provider. */
  certsUrl: string;
}

export const DEFAULT_FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

export interface Config {
  databaseUrl: string;
  /** Public origin of the app (https => Secure cookies). */
  publicUrl: string;
  /** null when sign-in is not configured: v0.1 link-only mode. */
  firebase: FirebaseConfig | null;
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

function loadFirebase(env: Env): FirebaseConfig | null {
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? '';
  const apiKey = env.FIREBASE_API_KEY?.trim() ?? '';
  const authDomain = env.FIREBASE_AUTH_DOMAIN?.trim() ?? '';
  const set = [projectId, apiKey, authDomain].filter((v) => v !== '').length;
  if (set === 0) return null;
  if (set !== 3) {
    throw new ConfigError(
      'set FIREBASE_PROJECT_ID, FIREBASE_API_KEY and FIREBASE_AUTH_DOMAIN together, or none',
    );
  }
  if (!/^[a-z0-9-]{4,63}$/.test(projectId)) {
    throw new ConfigError('FIREBASE_PROJECT_ID must be a Firebase project id (a-z, 0-9, -)');
  }
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(apiKey)) {
    throw new ConfigError('FIREBASE_API_KEY does not look like a Firebase web API key');
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(authDomain)) {
    throw new ConfigError('FIREBASE_AUTH_DOMAIN must be a host name like my-app.firebaseapp.com');
  }
  const certsUrl = env.FIREBASE_CERTS_URL?.trim() || DEFAULT_FIREBASE_CERTS_URL;
  try {
    new URL(certsUrl);
  } catch {
    throw new ConfigError('FIREBASE_CERTS_URL is not a valid URL');
  }
  return { projectId, apiKey, authDomain, certsUrl };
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
    throw new ConfigError('PUBLIC_URL must be an origin like https://pad.example.com');
  }
  return {
    databaseUrl,
    publicUrl,
    firebase: loadFirebase(env),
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
