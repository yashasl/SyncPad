import { Pool } from 'pg';
import { ConfigError, loadConfig } from './config.js';
import { errorFields, jsonLogger as log } from './logger.js';
import { migrate } from './migrate.js';
import { createSyncServer, type SyncServer } from './server.js';
import { Accounts } from './accounts.js';
import { Comments } from './comments.js';
import { History } from './history.js';
import { Snapshots } from './snapshots.js';
import { Store } from './store.js';

let server: SyncServer | undefined;
let pool: Pool | undefined;
let stopping = false;

async function shutdown(reason: string, exitCode: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { reason });
  const force = setTimeout(() => process.exit(exitCode || 1), 10_000);
  force.unref();
  try {
    await server?.close();
    await pool?.end();
  } catch (err) {
    log.error('error during shutdown', errorFields(err));
    exitCode ||= 1;
  }
  process.exit(exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  log.error('uncaught exception', errorFields(err));
  void shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (err) => {
  log.error('unhandled rejection', errorFields(err));
  void shutdown('unhandledRejection', 1);
});

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      log.error(`invalid configuration: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  pool = new Pool({
    connectionString: config.databaseUrl,
    // statement_timeout is enforced by Postgres; the client-side timeouts also cover a
    // database that stops answering (so /health turns 503 instead of hanging).
    statement_timeout: config.statementTimeoutMs,
    query_timeout: config.statementTimeoutMs + 1000,
    connectionTimeoutMillis: 5000,
    max: 10,
  });
  pool.on('error', (err) => log.error('idle database client error', errorFields(err)));

  const { applied } = await migrate(pool);
  log.info('migrations done', { applied });

  const snapshots = new Snapshots(pool, log);

  server = createSyncServer(
    config,
    new Store(pool, config.maxOpsPerDoc),
    new Accounts(pool),
    snapshots,
    new History(pool, snapshots),
    new Comments(pool),
    log,
  );
  server.http.listen(config.port, () => {
    log.info('listening', { port: config.port });
  });
}

main().catch((err: unknown) => {
  log.error('startup failed', errorFields(err));
  void shutdown('startup failure', 1);
});
