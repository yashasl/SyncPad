import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, listMigrations, migrate } from './migrate.js';
import { createTempDatabase, type TempDatabase } from './test-db.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await (cleanups.pop() as () => Promise<void>)();
});

async function freshDb(): Promise<TempDatabase> {
  const db = await createTempDatabase();
  cleanups.push(() => db.drop());
  return db;
}

function poolFor(db: TempDatabase): Pool {
  const pool = new Pool({ connectionString: db.url, max: 2 });
  cleanups.push(() => pool.end());
  return pool;
}

/** Snapshot of everything migrations can change, to prove a re-run is a no-op. */
async function schemaSnapshot(pool: Pool): Promise<unknown> {
  const columns = await pool.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position`,
  );
  const constraints = await pool.query(
    `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY conname`,
  );
  const versions = await pool.query(
    'SELECT version, applied_at FROM schema_migrations ORDER BY version',
  );
  return { columns: columns.rows, constraints: constraints.rows, versions: versions.rows };
}

describe('migrations', () => {
  it('apply on a clean database and create the spec tables', async () => {
    const pool = poolFor(await freshDb());
    const files = await listMigrations(MIGRATIONS_DIR);
    expect(files[0]).toBe('001_init.sql');

    const result = await migrate(pool);
    expect(result).toEqual({ applied: files, alreadyApplied: [] });

    const { rows } = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('documents', 'operations')
        ORDER BY table_name, ordinal_position`,
    );
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'documents.id',
      'documents.last_seq',
      'documents.op_count',
      'documents.created_at',
      'documents.link_access',
      'documents.title',
      'documents.updated_at',
      'operations.doc_id',
      'operations.seq',
      'operations.op_key',
      'operations.op',
      'operations.created_at',
    ]);

    // Unique (doc_id, op_key) and cascade delete behave as specified.
    const doc = '6f1c1f5e-8f55-4b7a-9d55-0f6f3c2f9a10';
    await pool.query('INSERT INTO documents (id) VALUES ($1)', [doc]);
    await pool.query(
      `INSERT INTO operations (doc_id, seq, op_key, op) VALUES ($1, 1, 'ins:a:1', '{}')`,
      [doc],
    );
    await expect(
      pool.query(
        `INSERT INTO operations (doc_id, seq, op_key, op) VALUES ($1, 2, 'ins:a:1', '{}')`,
        [doc],
      ),
    ).rejects.toThrow(/operations_doc_id_op_key_key/);
    await pool.query('DELETE FROM documents WHERE id = $1', [doc]);
    const left = await pool.query('SELECT count(*)::int AS n FROM operations');
    expect(left.rows[0]).toEqual({ n: 0 });
  });

  it('changes nothing when run a second time', async () => {
    const pool = poolFor(await freshDb());
    await migrate(pool);
    const before = await schemaSnapshot(pool);
    const again = await migrate(pool);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(await listMigrations(MIGRATIONS_DIR));
    expect(await schemaSnapshot(pool)).toEqual(before);
  });

  it('two runners started at once apply each migration exactly once', async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const db = await freshDb();
      // Separate pools model two server processes.
      const [a, b] = await Promise.all([migrate(poolFor(db)), migrate(poolFor(db))]);
      const files = await listMigrations(MIGRATIONS_DIR);
      expect([...a.applied, ...b.applied].sort()).toEqual(files);
      expect([...a.alreadyApplied, ...b.alreadyApplied].sort()).toEqual(files);
      const { rows } = await poolFor(db).query('SELECT count(*)::int AS n FROM schema_migrations');
      expect(rows[0]).toEqual({ n: files.length });
    }
  });

  it('rolls back a failing migration and releases the lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'syncpad-mig-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, '001_ok.sql'), 'CREATE TABLE ok_table (id int);');
    await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE half_done (id int);\nTHIS IS NOT SQL;');
    const pool = poolFor(await freshDb());

    await expect(migrate(pool, dir)).rejects.toThrow(/migration 002_bad.sql failed/);
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(['ok_table', 'schema_migrations']);
    const versions = await pool.query('SELECT version FROM schema_migrations');
    expect(versions.rows).toEqual([{ version: '001_ok.sql' }]);

    // The advisory lock was released: fixing the file lets the next run finish.
    await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE half_done (id int);');
    expect(await migrate(pool, dir)).toEqual({
      applied: ['002_bad.sql'],
      alreadyApplied: ['001_ok.sql'],
    });
  });

  it('rejects two files with the same number', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'syncpad-mig-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, '001_a.sql'), 'SELECT 1;');
    await writeFile(join(dir, '001_b.sql'), 'SELECT 1;');
    await expect(listMigrations(dir)).rejects.toThrow(/duplicate migration number 1/);
  });
});
