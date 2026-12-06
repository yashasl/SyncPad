import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

/** Default location: apps/server/migrations (same relative path from src/ and dist/). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

/** Arbitrary app-wide key for pg_advisory_lock, so concurrent runners take turns. */
const MIGRATION_LOCK_KEY = 7_301_202_612;

const FILE_PATTERN = /^(\d+)_[\w-]+\.sql$/;

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

/** Lists migration files in numeric order and rejects duplicate numbers. */
export async function listMigrations(dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => FILE_PATTERN.test(f));
  const byNumber = new Map<number, string>();
  for (const f of files) {
    const n = Number((FILE_PATTERN.exec(f) as RegExpExecArray)[1]);
    const clash = byNumber.get(n);
    if (clash) throw new Error(`duplicate migration number ${n}: ${clash} and ${f}`);
    byNumber.set(n, f);
  }
  return [...byNumber.entries()].sort(([a], [b]) => a - b).map(([, f]) => f);
}

/**
 * Applies pending migrations. Holds a session-level advisory lock for the whole run, so two
 * servers starting at once apply each file exactly once. Each file runs in its own
 * transaction together with its schema_migrations row. Safe to run any number of times.
 */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  const files = await listMigrations(dir);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version text PRIMARY KEY,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      const { rows } = await client.query<{ version: string }>(
        'SELECT version FROM schema_migrations',
      );
      const done = new Set(rows.map((r) => r.version));
      const result: MigrateResult = { applied: [], alreadyApplied: [] };
      for (const file of files) {
        if (done.has(file)) {
          result.alreadyApplied.push(file);
          continue;
        }
        const sql = await readFile(`${dir}/${file}`, 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
        }
        result.applied.push(file);
      }
      return result;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } catch (err) {
    // A connection that failed mid-run may still hold the lock; destroy it instead of
    // returning it to the pool (closing the session releases the lock).
    broken = true;
    throw err;
  } finally {
    client.release(broken);
  }
}
