import { randomUUID } from 'node:crypto';
import { Pool, escapeIdentifier } from 'pg';

/** Test helper: creates a throwaway database on the server named by TEST_DATABASE_URL. */
export interface TempDatabase {
  url: string;
  name: string;
  drop(): Promise<void>;
}

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL is required for integration tests ' +
        '(e.g. postgres://postgres:<password>@127.0.0.1:55432/postgres)',
    );
  }
  return url;
}

export async function createTempDatabase(): Promise<TempDatabase> {
  const admin = adminUrl();
  // The name is generated here (hex only) and quoted; identifiers cannot be bound as $1.
  const name = `syncpad_test_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: admin, max: 1 });
  try {
    await pool.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
  } finally {
    await pool.end();
  }
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    name,
    async drop() {
      const p = new Pool({ connectionString: admin, max: 1 });
      try {
        await p.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
      } finally {
        await p.end();
      }
    },
  };
}
