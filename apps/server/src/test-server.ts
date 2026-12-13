import { randomUUID } from 'node:crypto';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { Rga, type Op, type RgaSnapshot } from '@syncpad/crdt';
import { Pool } from 'pg';
import { WebSocket } from 'ws';
import { loadConfig, type Config } from './config.js';
import { silentLogger, type Logger } from './logger.js';
import { createSyncServer } from './server.js';
import { Accounts } from './accounts.js';
import { Comments } from './comments.js';
import { History } from './history.js';
import { Snapshots } from './snapshots.js';
import { Store, type StoredOp } from './store.js';

/** Test helpers: a real server on a random port and a small protocol client. */
export const ORIGIN = 'http://localhost:5173';

export interface TestServer {
  base: string;
  wsBase: string;
  pool: Pool;
  close(): Promise<void>;
}

export interface TestServerOptions {
  /** Fixed port (e.g. from freePort()) so PUBLIC_URL can be known before listening. */
  port?: number;
  logger?: Logger;
  /** Snapshot interval (ops) for tests; defaults to SNAPSHOT_EVERY. */
  snapshotEvery?: number;
  /** Replaces the Store (e.g. a subclass that pauses at a chosen point). */
  makeStore?: (pool: Pool, maxOpsPerDoc: number) => Store;
}

/** A port that was free a moment ago (tests only). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export async function startTestServer(
  databaseUrl: string,
  overrides: Partial<Config> = {},
  options: TestServerOptions = {},
): Promise<TestServer> {
  const config: Config = {
    ...loadConfig({ DATABASE_URL: databaseUrl, ALLOWED_ORIGINS: ORIGIN }),
    ...overrides,
  };
  const pool = new Pool({ connectionString: databaseUrl, max: 10 });
  const snapshots = new Snapshots(pool, options.logger ?? silentLogger, options.snapshotEvery);
  const server = createSyncServer(
    config,
    options.makeStore?.(pool, config.maxOpsPerDoc) ?? new Store(pool, config.maxOpsPerDoc),
    new Accounts(pool),
    snapshots,
    new History(pool, snapshots),
    new Comments(pool),
    options.logger ?? silentLogger,
  );
  await new Promise<void>((resolve) => server.http.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.http.address() as AddressInfo;
  let closed = false;
  return {
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    pool,
    async close() {
      if (closed) return;
      closed = true;
      await server.close();
      await pool.end();
    },
  };
}

export interface Peer {
  clientId: string;
  name: string;
  start: { c: string; n: number } | null;
  end: { c: string; n: number } | null;
}

export type ServerMsg =
  | { type: 'access'; role: 'owner' | 'editor' | 'viewer'; canRename: boolean; title: string }
  | { type: 'title'; title: string }
  | { type: 'snapshot'; seq: number; state: RgaSnapshot }
  | { type: 'comments-changed' }
  | { type: 'peers'; peers: Peer[] }
  | ({ type: 'peer' } & Peer)
  | { type: 'leave'; clientId: string }
  | { type: 'history'; ops: StoredOp[]; done: boolean }
  | { type: 'op'; seq: number; op: Op }
  | { type: 'error'; code: string; message: string };

export interface OpenOptions {
  origin?: string;
  headers?: Record<string, string>;
  autoPong?: boolean;
  clientId?: string;
}

export class TestClient {
  readonly messages: ServerMsg[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly waiters = new Set<() => void>();

  private constructor(
    readonly ws: WebSocket,
    readonly clientId: string,
  ) {
    ws.on('message', (data: Buffer) => {
      this.messages.push(JSON.parse(data.toString('utf8')) as ServerMsg);
      this.notify();
    });
    this.closed = new Promise((resolve) => {
      ws.on('close', (code: number, reason: Buffer) => {
        resolve({ code, reason: reason.toString('utf8') });
        this.notify();
      });
    });
  }

  /** Opens a socket (no hello). Rejects with the HTTP status if the upgrade is refused. */
  static open(url: string, opts: OpenOptions = {}): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        origin: opts.origin ?? ORIGIN,
        ...(opts.headers ? { headers: opts.headers } : {}),
        autoPong: opts.autoPong ?? true,
      });
      const client = new TestClient(ws, opts.clientId ?? randomUUID());
      ws.once('open', () => resolve(client));
      ws.once('unexpected-response', (_req, res) => {
        reject(new Error(`HTTP ${res.statusCode}`));
        ws.terminate();
      });
      ws.once('error', reject);
    });
  }

  /** Opens, sends hello and waits for the complete history. */
  static async join(
    wsBase: string,
    doc: string,
    opts: OpenOptions & { since?: number } = {},
  ): Promise<TestClient> {
    const client = await TestClient.open(`${wsBase}/ws?doc=${doc}`, opts);
    client.hello(opts.since ?? 0);
    await client.waitFor((m) => m.type === 'history' && m.done);
    return client;
  }

  cursor(start: { c: string; n: number }, end: { c: string; n: number }): void {
    this.sendRaw(JSON.stringify({ type: 'cursor', start, end }));
  }

  hello(since = 0): void {
    this.sendRaw(JSON.stringify({ type: 'hello', clientId: this.clientId, since }));
  }

  send(op: Op): void {
    this.sendRaw(JSON.stringify({ type: 'op', op }));
  }

  sendRaw(data: string): void {
    this.ws.send(data);
  }

  /** Every stored op seen on this connection (history pages and broadcasts), in order. */
  seen(): StoredOp[] {
    return this.messages.flatMap((m) =>
      m.type === 'history' ? m.ops : m.type === 'op' ? [{ seq: m.seq, op: m.op }] : [],
    );
  }

  /** The document as a real client would build it: snapshot (if any) plus every op seen. */
  replicaText(): string {
    const snap = this.messages.find((m) => m.type === 'snapshot');
    const replica = snap ? Rga.fromSnapshot(this.clientId, snap.state) : new Rga(this.clientId);
    for (const { op } of this.seen()) replica.apply(op);
    return replica.text();
  }

  waitFor(pred: (m: ServerMsg) => boolean, timeoutMs = 5000): Promise<ServerMsg> {
    return this.waitUntil(() => this.messages.find(pred), timeoutMs, 'message');
  }

  waitForSeen(count: number, timeoutMs = 10_000): Promise<StoredOp[]> {
    return this.waitUntil(
      () => (this.seen().length >= count ? this.seen() : undefined),
      timeoutMs,
      `${count} ops`,
    );
  }

  close(): Promise<{ code: number; reason: string }> {
    this.ws.close();
    return this.closed;
  }

  private notify(): void {
    for (const w of [...this.waiters]) w();
  }

  private waitUntil<T>(check: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const attempt = (): void => {
        const value = check();
        if (value === undefined) return;
        this.waiters.delete(attempt);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(attempt);
        reject(new Error(`timed out waiting for ${what}; got ${JSON.stringify(this.messages)}`));
      }, timeoutMs);
      this.waiters.add(attempt);
      attempt();
    });
  }
}

/** Upgrade attempt that only reports the HTTP status (101 if it was accepted). */
export async function upgradeStatus(url: string, opts: OpenOptions = {}): Promise<number> {
  try {
    const c = await TestClient.open(url, opts);
    await c.close();
    return 101;
  } catch (err) {
    const m = /HTTP (\d+)/.exec((err as Error).message);
    if (m) return Number(m[1]);
    throw err;
  }
}

export const ins = (c: string, n: number, parent: { c: string; n: number }, ch: string): Op => ({
  t: 'ins',
  id: { c, n },
  parent,
  ch,
});

export const ROOT_ID = { c: '', n: 0 };
