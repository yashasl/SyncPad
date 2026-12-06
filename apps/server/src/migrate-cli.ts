import { Pool } from 'pg';
import { migrate } from './migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new Pool({ connectionString: url });
try {
  const { applied, alreadyApplied } = await migrate(pool);
  console.log(
    `migrations: ${applied.length} applied (${applied.join(', ') || 'none'}), ` +
      `${alreadyApplied.length} already applied`,
  );
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
