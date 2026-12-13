import { randomUUID } from 'node:crypto';
import { MAX_N, Rga, opKey, type Id, type Op } from '@syncpad/crdt';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from './config.js';
import { migrate } from './migrate.js';
import { Store } from './store.js';
import { createTempDatabase, type TempDatabase } from './test-db.js';
import {
  ORIGIN,
  ROOT_ID,
  TestClient,
  ins,
  startTestServer,
  upgradeStatus,
  type ServerMsg,
  type TestServer,
} from './test-server.js';

let db: TempDatabase;
const servers: TestServer[] = [];
const clients: TestClient[] = [];

beforeAll(async () => {
  db = await createTempDatabase();
  const pool = new Pool({ connectionString: db.url, max: 1 });
  await migrate(pool);
  await pool.end();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  for (const s of servers.splice(0)) await s.close();
});

afterAll(async () => {
  await db.drop();
});

async function server(
  overrides: Partial<Config> = {},
  options: Parameters<typeof startTestServer>[2] = {},
): Promise<TestServer> {
  const s = await startTestServer(db.url, overrides, options);
  servers.push(s);
  return s;
}

async function join(s: TestServer, doc: string, opts: Parameters<typeof TestClient.join>[2] = {}) {
  const c = await TestClient.join(s.wsBase, doc, opts);
  clients.push(c);
  return c;
}

async function open(url: string, opts: Parameters<typeof TestClient.open>[1] = {}) {
  const c = await TestClient.open(url, opts);
  clients.push(c);
  return c;
}

const isError = (code: string) => (m: ServerMsg) => m.type === 'error' && m.code === code;

/** Expects an error frame with `code` followed by a policy close (1008). */
async function expectPolicyClose(c: TestClient, code: string): Promise<void> {
  await c.waitFor(isError(code));
  expect((await c.closed).code).toBe(1008);
}

async function count(s: TestServer, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await s.pool.query<{ n: number }>(sql, params);
  return rows[0]?.n ?? -1;
}

/** Types `text` as a chain of inserts from `client`, starting after `after`. */
function chain(clientId: string, text: string, startN = 1, after: Id = ROOT_ID): Op[] {
  const ops: Op[] = [];
  let parent = after;
  [...text].forEach((ch, i) => {
    const op = ins(clientId, startN + i, parent, ch);
    ops.push(op);
    parent = op.id;
  });
  return ops;
}

describe('sync', () => {
  it('two clients editing concurrently converge', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    const ra = new Rga(a.clientId);
    const rb = new Rga(b.clientId);
    // Seed a shared first character so both can edit around it.
    a.send(ra.localInsert(0, '|'));
    await b.waitForSeen(1);
    rb.apply((b.seen()[0] as { op: Op }).op);

    // Concurrent edits: neither waits for the other.
    for (const ch of 'hello') a.send(ra.localInsert(ra.text().length, ch));
    [...'world'].forEach((ch, i) => b.send(rb.localInsert(i, ch)));
    a.send(ra.localDelete(0));

    const total = 1 + 5 + 5 + 1;
    const seenA = await a.waitForSeen(total);
    const seenB = await b.waitForSeen(total);
    for (const { op } of seenA) ra.apply(op);
    for (const { op } of seenB) rb.apply(op);
    expect(ra.text()).toBe(rb.text());
    expect(ra.text()).toBe('worldhello');
    expect(seenA.map((x) => x.seq)).toEqual(seenB.map((x) => x.seq));

    // A fresh replica rebuilt from Postgres history matches too.
    const late = await join(s, doc);
    const rl = new Rga(late.clientId);
    for (const { op } of late.seen()) rl.apply(op);
    expect(rl.text()).toBe('worldhello');
    expect(rl.pendingCount).toBe(0);
  });

  it('broadcasts to every client including the sender, in seq order', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    for (const op of chain(a.clientId, 'abc')) a.send(op);
    const seqA = (await a.waitForSeen(3)).map((x) => x.seq);
    const seqB = (await b.waitForSeen(3)).map((x) => x.seq);
    expect(seqA).toEqual([1, 2, 3]);
    expect(seqB).toEqual([1, 2, 3]);
  });

  it('a late joiner receives the history in pages of at most historyPageSize', async () => {
    const s = await server({ historyPageSize: 5 });
    const doc = randomUUID();
    const writer = await join(s, doc);
    for (const op of chain(writer.clientId, 'abcdefghijkl')) writer.send(op);
    await writer.waitForSeen(12);

    const late = await join(s, doc);
    const pages = late.messages.filter((m) => m.type === 'history');
    expect(pages.map((p) => [p.ops.length, p.done])).toEqual([
      [5, false],
      [5, false],
      [2, true],
    ]);
    expect(late.seen().map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    const partial = await join(s, doc, { since: 9 });
    expect(partial.seen().map((x) => x.seq)).toEqual([10, 11, 12]);
  });

  it('stores and broadcasts a duplicate op only once', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    const [x, y] = chain(a.clientId, 'xy') as [Op, Op];
    a.send(x);
    a.send(x);
    a.send(y); // marker: everything before it has been processed
    await b.waitForSeen(2);
    await a.waitForSeen(2);
    expect(b.seen().map((o) => opKey(o.op))).toEqual([opKey(x), opKey(y)]);
    expect(a.seen().map((o) => o.seq)).toEqual([1, 2]);
    expect(
      await count(s, 'SELECT count(*)::int AS n FROM operations WHERE doc_id = $1', [doc]),
    ).toBe(2);
    expect(await count(s, 'SELECT op_count AS n FROM documents WHERE id = $1', [doc])).toBe(2);
  });

  it('an op committed while a client loads history is sent to it exactly once', async () => {
    // Pauses append() after COMMIT and before the server broadcasts: the window in which a
    // joining client's history query can already see the op.
    let hold: Promise<void> | null = null;
    class PausingStore extends Store {
      override async append(...args: Parameters<Store['append']>) {
        const result = await super.append(...args);
        if (hold) await hold;
        return result;
      }
    }
    const s = await server({}, { makeStore: (pool, max) => new PausingStore(pool, max) });
    const doc = randomUUID();
    const w = await join(s, doc);
    const [a, b] = chain(w.clientId, 'ab');
    w.send(a as Op);
    await w.waitForSeen(1);

    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    w.send(b as Op);
    const committed = async () =>
      (await s.pool.query('SELECT 1 FROM operations WHERE doc_id = $1 AND seq = 2', [doc]))
        .rowCount === 1;
    for (let i = 0; i < 200 && !(await committed()); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(await committed()).toBe(true);

    const reader = await join(s, doc, { since: 1 }); // its history already contains seq 2
    expect(reader.seen().map((x) => x.seq)).toEqual([2]);
    hold = null;
    release(); // now the server broadcasts seq 2
    await w.waitForSeen(2);
    await new Promise((r) => setTimeout(r, 100));
    expect(reader.seen().map((x) => x.seq)).toEqual([2]);
    expect(w.seen().map((x) => x.seq)).toEqual([1, 2]);
  });

  it('a reconnect with the exact since misses nothing under concurrent writers', async () => {
    const s = await server();
    const doc = randomUUID();
    const w1 = await join(s, doc);
    const w2 = await join(s, doc);
    const total = 300;
    const seen = new Map<number, string>();
    let reconnects = 0;
    let since = 0;

    const writers = (async () => {
      const ops1 = chain(w1.clientId, 'a'.repeat(total / 2));
      const ops2 = chain(w2.clientId, 'b'.repeat(total / 2));
      for (let i = 0; i < total / 2; i++) {
        w1.send(ops1[i] as Op);
        w2.send(ops2[i] as Op);
        if (i % 10 === 0) await new Promise((r) => setTimeout(r, 2));
      }
    })();

    // The reader drops its connection several times while ops are being written.
    while (seen.size < total) {
      const r = await join(s, doc, { since });
      const target = Math.min(total, seen.size + 40);
      try {
        await r.waitFor(() => since + r.seen().length >= target, 10_000);
      } catch {
        // fall through: count what arrived, then reconnect
      }
      const got = r.seen();
      for (let i = 1; i < got.length; i++) {
        expect((got[i] as { seq: number }).seq).toBeGreaterThan(
          (got[i - 1] as { seq: number }).seq,
        );
      }
      for (const { seq, op } of got) {
        expect(seen.has(seq)).toBe(false); // no op is delivered twice across reconnects
        seen.set(seq, opKey(op));
      }
      since = got.at(-1)?.seq ?? since;
      r.ws.terminate();
      reconnects++;
    }
    await writers;

    expect(reconnects).toBeGreaterThan(3);
    expect([...seen.keys()].sort((x, y) => x - y)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1),
    );
    const { rows } = await s.pool.query<{ op_key: string }>(
      'SELECT op_key FROM operations WHERE doc_id = $1 ORDER BY seq',
      [doc],
    );
    expect(rows.map((r) => r.op_key)).toEqual(
      [...seen.entries()].sort(([p], [q]) => p - q).map(([, k]) => k),
    );
  });

  it('hello on an unknown document returns empty history and creates no row', async () => {
    const s = await server();
    const doc = randomUUID();
    const c = await join(s, doc);
    expect(c.messages).toEqual([
      { type: 'access', role: 'editor', canRename: false, title: '' },
      { type: 'history', ops: [], done: true },
      { type: 'peers', peers: [] },
    ]);
    expect(await count(s, 'SELECT count(*)::int AS n FROM documents WHERE id = $1', [doc])).toBe(0);
  });

  it('stores an emoji as one character and rejects a lone surrogate', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    a.send(ins(a.clientId, 1, ROOT_ID, '😀'));
    const [stored] = await b.waitForSeen(1);
    expect(stored?.op).toEqual(ins(a.clientId, 1, ROOT_ID, '😀'));
    const { rows } = await s.pool.query<{ ch: string }>(
      `SELECT op->>'ch' AS ch FROM operations WHERE doc_id = $1`,
      [doc],
    );
    expect(rows).toEqual([{ ch: '😀' }]);
    b.send(ins(b.clientId, 2, ROOT_ID, '\ud83d'));
    await expectPolicyClose(b, 'BAD_MESSAGE');
  });

  it('lets any client delete any character', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    const [x] = chain(a.clientId, 'x') as [Op];
    a.send(x);
    await b.waitForSeen(1);
    b.send({ t: 'del', id: x.id });
    const seen = await a.waitForSeen(2);
    expect(seen[1]?.op).toEqual({ t: 'del', id: x.id });
  });

  it('closes sockets with 1001 on graceful shutdown', async () => {
    const s = await server();
    const c = await join(s, randomUUID());
    await s.close();
    expect((await c.closed).code).toBe(1001);
  });
});

describe('security (adversarial)', () => {
  it('rejects a forged insert id and still accepts the real owner later', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    // B tries to claim A's id a:1. If stored, A's real a:1 would be dropped as a duplicate.
    b.send(ins(a.clientId, 1, ROOT_ID, 'B'));
    await expectPolicyClose(b, 'FORGED_ID');
    a.send(ins(a.clientId, 1, ROOT_ID, 'A'));
    const [first] = await a.waitForSeen(1);
    expect(first?.op).toEqual(ins(a.clientId, 1, ROOT_ID, 'A'));
    expect(
      await count(s, 'SELECT count(*)::int AS n FROM operations WHERE doc_id = $1', [doc]),
    ).toBe(1);
  });

  it.each([
    ['n = 2^53', 2 ** 53],
    ['n = 0', 0],
    ['n = MAX_N + 1', MAX_N + 1],
  ])('rejects %s', async (_name, n) => {
    const s = await server();
    const c = await join(s, randomUUID());
    c.send(ins(c.clientId, n, ROOT_ID, 'x'));
    await expectPolicyClose(c, 'BAD_MESSAGE');
  });

  it('rejects an insert whose parent was never stored', async () => {
    const s = await server();
    const doc = randomUUID();
    const c = await join(s, doc);
    c.send(ins(c.clientId, 5, { c: 'ghost', n: 4 }, 'x'));
    await expectPolicyClose(c, 'UNKNOWN_PARENT');
    expect(await count(s, 'SELECT count(*)::int AS n FROM documents WHERE id = $1', [doc])).toBe(0);
  });

  it('rejects a delete whose target was never stored', async () => {
    const s = await server();
    const c = await join(s, randomUUID());
    c.send({ t: 'del', id: { c: 'ghost', n: 1 } });
    await expectPolicyClose(c, 'UNKNOWN_PARENT');
  });

  it('closes the socket on an oversized frame and keeps serving', async () => {
    const s = await server();
    const c = await join(s, randomUUID());
    c.sendRaw(JSON.stringify({ type: 'op', pad: 'x'.repeat(17 * 1024) }));
    expect((await c.closed).code).toBe(1009);
    expect((await fetch(`${s.base}/health`)).status).toBe(200);
  });

  it('refuses a bad or missing Origin with HTTP 403 before the upgrade', async () => {
    const s = await server();
    const url = `${s.wsBase}/ws?doc=${randomUUID()}`;
    expect(await upgradeStatus(url, { origin: 'https://evil.example' })).toBe(403);
    expect(await upgradeStatus(url, { origin: 'http://localhost:5173.evil.example' })).toBe(403);
    expect(await upgradeStatus(url)).toBe(101);
  });

  it.each([['not-a-uuid'], [''], ["1' OR '1'='1"]])('rejects doc=%j', async (doc) => {
    const s = await server();
    const c = await open(`${s.wsBase}/ws?doc=${encodeURIComponent(doc)}`);
    await expectPolicyClose(c, 'BAD_DOC');
  });

  it('closes the socket on malformed JSON and the server stays alive', async () => {
    const s = await server();
    const doc = randomUUID();
    const c = await join(s, doc);
    c.sendRaw('{"type":"op", nope');
    await expectPolicyClose(c, 'BAD_JSON');
    expect((await fetch(`${s.base}/health`)).status).toBe(200);
    const again = await join(s, doc);
    again.send(ins(again.clientId, 1, ROOT_ID, 'k'));
    await again.waitForSeen(1);
  });

  it('closes a socket that exceeds the op rate limit', async () => {
    const s = await server({ opsPerSecond: 1, opsBurst: 5 });
    const c = await join(s, randomUUID());
    for (const op of chain(c.clientId, 'abcdefghij')) c.send(op);
    await expectPolicyClose(c, 'RATE_LIMITED');
  });

  it('rejects ops once a document reaches its op cap', async () => {
    const s = await server({ maxOpsPerDoc: 3 });
    const doc = randomUUID();
    const c = await join(s, doc);
    for (const op of chain(c.clientId, 'abcd')) c.send(op);
    await expectPolicyClose(c, 'DOC_FULL');
    expect(c.seen()).toHaveLength(3);
    expect(await count(s, 'SELECT op_count AS n FROM documents WHERE id = $1', [doc])).toBe(3);
  });

  it('limits new documents per IP per hour', async () => {
    const s = await server({ maxNewDocsPerIpPerHour: 2 });
    for (let i = 0; i < 2; i++) {
      const c = await join(s, randomUUID());
      c.send(ins(c.clientId, 1, ROOT_ID, 'd'));
      await c.waitForSeen(1);
    }
    const third = await join(s, randomUUID());
    third.send(ins(third.clientId, 1, ROOT_ID, 'd'));
    await expectPolicyClose(third, 'TOO_MANY_DOCS');
  });

  it('limits connections per IP and ignores X-Forwarded-For unless TRUST_PROXY is set', async () => {
    const s = await server({ maxConnectionsPerIp: 2 });
    const url = `${s.wsBase}/ws?doc=${randomUUID()}`;
    const first = await open(url, { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    await open(url, { headers: { 'X-Forwarded-For': '10.0.0.2' } });
    expect(await upgradeStatus(url, { headers: { 'X-Forwarded-For': '10.0.0.3' } })).toBe(429);
    await first.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await upgradeStatus(url)).toBe(101);
  });

  it('limits connections per document (client IPs from a trusted proxy)', async () => {
    const s = await server({ maxConnectionsPerDoc: 2, trustProxy: true });
    const url = `${s.wsBase}/ws?doc=${randomUUID()}`;
    await open(url, { headers: { 'X-Forwarded-For': '10.0.0.1' } });
    await open(url, { headers: { 'X-Forwarded-For': '10.0.0.2' } });
    expect(await upgradeStatus(url, { headers: { 'X-Forwarded-For': '10.0.0.3' } })).toBe(429);
    expect(await upgradeStatus(`${s.wsBase}/ws?doc=${randomUUID()}`)).toBe(101);
  });

  it('uses the right-most X-Forwarded-For entry when TRUST_PROXY is set', async () => {
    const s = await server({ maxConnectionsPerIp: 1, trustProxy: true });
    const url = `${s.wsBase}/ws?doc=${randomUUID()}`;
    await open(url, { headers: { 'X-Forwarded-For': 'spoofed, 10.0.0.9' } });
    // A client cannot escape its limit by prepending a fake address.
    expect(await upgradeStatus(url, { headers: { 'X-Forwarded-For': 'other, 10.0.0.9' } })).toBe(
      429,
    );
    expect(await upgradeStatus(url, { headers: { 'X-Forwarded-For': '10.0.0.10' } })).toBe(101);
  });

  it('requires hello first and within the hello timeout', async () => {
    const s = await server({ helloTimeoutMs: 200 });
    const url = `${s.wsBase}/ws?doc=${randomUUID()}`;
    const early = await open(url);
    early.send(ins(early.clientId, 1, ROOT_ID, 'x'));
    await expectPolicyClose(early, 'HELLO_REQUIRED');
    const silent = await open(url);
    await expectPolicyClose(silent, 'HELLO_TIMEOUT');
  });

  it('terminates sockets that miss a heartbeat pong', async () => {
    const s = await server({ heartbeatMs: 100 });
    const doc = randomUUID();
    const deaf = await join(s, doc, { autoPong: false });
    const healthy = await join(s, doc);
    expect((await deaf.closed).code).toBe(1006);
    await new Promise((r) => setTimeout(r, 300));
    expect(healthy.ws.readyState).toBe(healthy.ws.OPEN);
  });

  it('never stores an op from a rejected socket', async () => {
    const s = await server();
    const doc = randomUUID();
    const c = await join(s, doc);
    c.sendRaw(JSON.stringify({ type: 'op', op: { ...ins(c.clientId, 1, ROOT_ID, 'x'), x: 1 } }));
    await expectPolicyClose(c, 'BAD_MESSAGE');
    expect(
      await count(s, 'SELECT count(*)::int AS n FROM operations WHERE doc_id = $1', [doc]),
    ).toBe(0);
  });
});

describe('presence and cursors', () => {
  const peerMsgs = (c: TestClient) =>
    c.messages.filter((m) => m.type === 'peer' || m.type === 'peers' || m.type === 'leave');

  it('announces joins, relays cursors to others only, and announces leaves', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    expect(a.messages.find((m) => m.type === 'peers')).toEqual({ type: 'peers', peers: [] });

    const b = await join(s, doc);
    // B gets a snapshot with A; A is told that B joined.
    expect(b.messages.find((m) => m.type === 'peers')).toEqual({
      type: 'peers',
      peers: [{ clientId: a.clientId, name: 'Anonymous', start: null, end: null }],
    });
    await a.waitFor((m) => m.type === 'peer' && m.clientId === b.clientId);

    const [x] = chain(a.clientId, 'x') as [Op];
    a.send(x);
    await b.waitForSeen(1);
    a.cursor(x.id, x.id);
    const moved = await b.waitFor((m) => m.type === 'peer' && m.start !== null);
    expect(moved).toEqual({
      type: 'peer',
      clientId: a.clientId,
      name: 'Anonymous',
      start: x.id,
      end: x.id,
    });
    // A late joiner sees A's last cursor in its snapshot.
    const c = await join(s, doc);
    const snapshot = c.messages.find((m) => m.type === 'peers') as { peers: unknown[] };
    expect(snapshot.peers).toContainEqual({
      clientId: a.clientId,
      name: 'Anonymous',
      start: x.id,
      end: x.id,
    });
    // The sender never gets its own cursor back.
    expect(peerMsgs(a).some((m) => m.type === 'peer' && m.clientId === a.clientId)).toBe(false);

    await a.close();
    await b.waitFor((m) => m.type === 'leave' && m.clientId === a.clientId);
    await c.waitFor((m) => m.type === 'leave' && m.clientId === a.clientId);
  });

  it('does not announce a leave while a reconnected copy of the client is present', async () => {
    const s = await server();
    const doc = randomUUID();
    const watcher = await join(s, doc);
    const clientId = randomUUID();
    const oldSocket = await join(s, doc, { clientId });
    const newSocket = await join(s, doc, { clientId });
    expect(newSocket.messages.some((m) => m.type === 'peers')).toBe(true);
    oldSocket.ws.terminate();
    await oldSocket.closed;
    await new Promise((r) => setTimeout(r, 150));
    expect(watcher.messages.some((m) => m.type === 'leave')).toBe(false);
    await newSocket.close();
    await watcher.waitFor((m) => m.type === 'leave' && m.clientId === clientId);
  });

  it('validates cursor messages strictly and requires hello first', async () => {
    const s = await server();
    const doc = randomUUID();
    const early = await open(`${s.wsBase}/ws?doc=${doc}`);
    early.sendRaw(JSON.stringify({ type: 'cursor', start: ROOT_ID, end: ROOT_ID }));
    await expectPolicyClose(early, 'HELLO_REQUIRED');
    for (const bad of [
      { type: 'cursor', start: ROOT_ID },
      { type: 'cursor', start: ROOT_ID, end: ROOT_ID, name: 'Mallory' },
      { type: 'cursor', start: { c: 'x', n: 0 }, end: ROOT_ID },
      { type: 'cursor', start: { c: 'x', n: MAX_N + 1 }, end: ROOT_ID },
      { type: 'cursor', start: 'here', end: ROOT_ID },
    ]) {
      const c = await join(s, doc);
      c.sendRaw(JSON.stringify(bad));
      await expectPolicyClose(c, 'BAD_MESSAGE');
    }
  });

  it('drops excess cursor updates without closing the socket', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    const b = await join(s, doc);
    for (let i = 0; i < 200; i++) a.cursor(ROOT_ID, ROOT_ID);
    // Edits still work afterwards, so the socket was not closed.
    const [x] = chain(a.clientId, 'x') as [Op];
    a.send(x);
    await b.waitForSeen(1);
    const relayed = b.messages.filter((m) => m.type === 'peer' && m.clientId === a.clientId);
    expect(relayed.length).toBeLessThanOrEqual(45); // burst 40 (+ the join announcement + refill)
    expect(relayed.length).toBeGreaterThanOrEqual(40);
    expect(a.ws.readyState).toBe(a.ws.OPEN);
  });
});

describe('snapshots', () => {
  async function waitUntil(what: string, cond: () => Promise<boolean>, ms = 10_000) {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const snapSeq = async (s: TestServer, doc: string) => {
    const { rows } = await s.pool.query<{ seq: string }>(
      'SELECT seq FROM document_snapshots WHERE doc_id = $1',
      [doc],
    );
    return rows[0] ? Number(rows[0].seq) : 0;
  };

  it('snapshots every N ops; a fresh client gets the snapshot plus only later ops', async () => {
    const s = await startTestServer(db.url, {}, { snapshotEvery: 10 });
    servers.push(s);
    const doc = randomUUID();
    const w = await join(s, doc);
    const text = 'abcdefghijklmnopqrstuvwxy'; // 25 characters
    for (const op of chain(w.clientId, text)) w.send(op);
    await w.waitForSeen(25);
    await waitUntil('snapshot', async () => (await snapSeq(s, doc)) >= 20);

    const fresh = await join(s, doc);
    const snap = fresh.messages.find((m) => m.type === 'snapshot') as { seq: number };
    expect(snap.seq).toBeGreaterThanOrEqual(20);
    expect(fresh.seen().map((x) => x.seq)).toEqual(
      Array.from({ length: 25 - snap.seq }, (_, i) => snap.seq + 1 + i),
    );
    expect(fresh.replicaText()).toBe(text);

    // A reconnect with an exact since still gets plain ops, never a snapshot.
    const back = await join(s, doc, { since: 22 });
    expect(back.messages.some((m) => m.type === 'snapshot')).toBe(false);
    expect(back.seen().map((x) => x.seq)).toEqual([23, 24, 25]);
  });

  it('refreshes the snapshot when the last person leaves', async () => {
    const s = await server();
    const doc = randomUUID();
    const a = await join(s, doc);
    for (const op of chain(a.clientId, 'hey')) a.send(op);
    await a.waitForSeen(3);
    expect(await snapSeq(s, doc)).toBe(0); // far below SNAPSHOT_EVERY
    await a.close();
    await waitUntil('snapshot on leave', async () => (await snapSeq(s, doc)) === 3);
    const { rows } = await s.pool.query<{ text: string }>(
      'SELECT text FROM document_snapshots WHERE doc_id = $1',
      [doc],
    );
    expect(rows).toEqual([{ text: 'hey' }]);
    const fresh = await join(s, doc);
    expect(fresh.replicaText()).toBe('hey');
    expect(fresh.seen()).toEqual([]);
  });
});

describe('version history with snapshots', () => {
  it('rebuilds old versions and restores correctly when a newer snapshot exists', async () => {
    const s = await startTestServer(db.url, {}, { snapshotEvery: 5 });
    servers.push(s);
    const doc = randomUUID();
    const a = await join(s, doc);
    const ops = chain(a.clientId, 'hello world');
    for (const op of ops) a.send(op);
    await a.waitForSeen(11);
    const end = Date.now() + 10_000;
    while (
      (await s.pool.query('SELECT 1 FROM document_snapshots WHERE doc_id = $1', [doc])).rowCount ===
      0
    ) {
      if (Date.now() > end) throw new Error('no snapshot');
      await new Promise((r) => setTimeout(r, 50));
    }
    const at = async (seq: number) =>
      ((await (await fetch(`${s.base}/api/docs/${doc}/history/${seq}`)).json()) as { text: string })
        .text;
    expect(await at(5)).toBe('hello'); // older than the snapshot: replayed from the start
    expect(await at(11)).toBe('hello world');
    const res = await fetch(`${s.base}/api/docs/${doc}/restore`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: 5 }),
    });
    expect(res.status).toBe(200);
    const { ops: n } = (await res.json()) as { ops: number };
    await a.waitForSeen(11 + n);
    expect(a.replicaText()).toBe('hello');
  });
});
