import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  ALLOWED_ORIGINS: 'http://localhost:8080, https://pad.example.com',
};

describe('loadConfig', () => {
  it('applies safe defaults', () => {
    const c = loadConfig(base);
    expect(c.port).toBe(8080);
    expect([...c.allowedOrigins]).toEqual(['http://localhost:8080', 'https://pad.example.com']);
    expect(c.trustProxy).toBe(false);
    expect(c).toMatchObject({
      maxConnectionsPerIp: 20,
      maxConnectionsPerDoc: 50,
      opsPerSecond: 50,
      opsBurst: 200,
      maxOpsPerDoc: 200_000,
      maxNewDocsPerIpPerHour: 30,
      statementTimeoutMs: 5000,
      helloTimeoutMs: 5000,
      heartbeatMs: 30_000,
      historyPageSize: 2000,
    });
  });

  it('reads overrides', () => {
    const c = loadConfig({ ...base, PORT: '9000', TRUST_PROXY: 'true', OPS_BURST: '5' });
    expect(c.port).toBe(9000);
    expect(c.trustProxy).toBe(true);
    expect(c.opsBurst).toBe(5);
  });

  it.each([
    [{ ALLOWED_ORIGINS: base.ALLOWED_ORIGINS }, /DATABASE_URL is required/],
    [{ DATABASE_URL: base.DATABASE_URL }, /ALLOWED_ORIGINS is required/],
    [{ ...base, DATABASE_URL: 'mysql://x' }, /DATABASE_URL must start with postgres/],
    [{ ...base, ALLOWED_ORIGINS: 'http://a.com/' }, /exact origin/],
    [{ ...base, ALLOWED_ORIGINS: '*' }, /not a valid URL/],
    [{ ...base, ALLOWED_ORIGINS: ' , ' }, /at least one origin/],
    [{ ...base, PORT: '80a' }, /PORT must be a positive integer/],
    [{ ...base, PORT: '70000' }, /PORT must be between 1 and 65535/],
    [{ ...base, OPS_PER_SECOND: '0' }, /OPS_PER_SECOND must be between/],
    [{ ...base, TRUST_PROXY: 'yes' }, /TRUST_PROXY must be "true" or "false"/],
  ])('fails fast with a clear message (%#)', (env, message) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(message);
  });
});
