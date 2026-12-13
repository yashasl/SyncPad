import { STATUS_CODES, createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { applyTextChange, diffText, type Id, type Op } from '@syncpad/crdt';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { canEdit, displayNameOf, type Access, type Accounts, type Role } from './accounts.js';
import { SESSION_COOKIE, createApi, parseCookies } from './api.js';
import { FirebaseTokenVerifier } from './firebase.js';
import type { Config } from './config.js';
import { ConnectionCounter, SlidingWindowCounter, TokenBucket } from './limits.js';
import { errorFields, type Logger } from './logger.js';
import { ProtocolError, isUuid, parseClientMessage, type ErrorCode } from './protocol.js';
import type { Comments } from './comments.js';
import type { History } from './history.js';
import type { Snapshots } from './snapshots.js';
import type { StoredOp, Store } from './store.js';

export const MAX_PAYLOAD_BYTES = 16 * 1024;
const CURSORS_PER_SECOND = 20;
const CURSOR_BURST = 40;
const HOUR_MS = 60 * 60 * 1000;

interface Conn {
  readonly ws: WebSocket;
  readonly ip: string;
  readonly docId: string | null;
  readonly bucket: TokenBucket;
  /** Session the socket was opened with (null = anonymous, link access only). */
  readonly sessionId: string | null;
  readonly userId: string | null;
  role: Role | null;
  canRename: boolean;
  /** Shown to other people in the document (account name, or "Anonymous"). */
  readonly displayName: string;
  /** Last caret/selection anchors (ephemeral, never stored). */
  cursor: { start: Id; end: Id } | null;
  /** Cursor updates beyond this are dropped silently (they are only cosmetic). */
  readonly cursorBucket: TokenBucket;
  clientId: string | null;
  /** False until the full history has been sent; broadcasts are queued meanwhile. */
  ready: boolean;
  queued: StoredOp[];
  /**
   * Highest op seq already sent on this socket. An op can be committed (and so be in a
   * joining client's history) before its broadcast runs; this keeps it from arriving twice.
   */
  sentSeq: number;
  alive: boolean;
  closing: boolean;
  helloTimer: NodeJS.Timeout | undefined;
}

interface Room {
  readonly conns: Set<Conn>;
  /** Ops for one document are processed one at a time, in arrival order. */
  chain: Promise<void>;
  pending: number;
}

export type RestoreResult = { status: 'ok' | 'doc-full'; ops: number };

export interface SyncServer {
  readonly http: Server;
  /** Stops accepting, closes sockets with 1001, drains in-flight ops. Does not end the pool. */
  close(): Promise<void>;
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** Ends a not-yet-upgraded socket with a plain HTTP status. */
function rejectUpgrade(socket: Duplex, status: number): void {
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\n` +
      'Connection: close\r\nContent-Length: 0\r\n\r\n',
  );
}

export function createSyncServer(
  config: Config,
  store: Store,
  accounts: Accounts,
  snapshots: Snapshots,
  history: History,
  comments: Comments,
  log: Logger,
): SyncServer {
  const ipConns = new ConnectionCounter(config.maxConnectionsPerIp);
  const docConns = new ConnectionCounter(config.maxConnectionsPerDoc);
  const newDocs = new SlidingWindowCounter(config.maxNewDocsPerIpPerHour, HOUR_MS);
  const logins = new SlidingWindowCounter(config.maxLoginsPerIpPer10Min, 10 * 60 * 1000);
  const commentWrites = new SlidingWindowCounter(60, 10 * 60 * 1000); // per user
  const firebase = config.firebase ? new FirebaseTokenVerifier(config.firebase) : null;
  const rooms = new Map<string, Room>();
  const conns = new Set<Conn>();
  let shuttingDown = false;

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  const api = createApi({
    config,
    accounts,
    firebase,
    newDocs,
    logins,
    log,
    clientIp: (req) => clientIp(req),
    reevaluate: (docId) => reevaluate(docId),
    closeSession,
    broadcastTitle,
    closeDocument,
    refreshSnapshot: (docId) => snapshots.refresh(docId),
    history,
    restore,
    comments,
    commentWrites,
    commentsChanged: (docId) => {
      for (const c of rooms.get(docId)?.conns ?? []) send(c, { type: 'comments-changed' });
    },
  });

  const http = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path.startsWith('/api/')) {
      void api(req, res);
      return;
    }
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(body));
    };
    if (path === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      store.ping().then(
        () => reply(200, { status: 'ok' }),
        (err: unknown) => {
          log.warn('health check failed', errorFields(err));
          reply(503, { status: 'unavailable' });
        },
      );
      return;
    }
    reply(404, { error: 'not found' });
  });

  function clientIp(req: IncomingMessage): string {
    if (config.trustProxy) {
      // The trusted proxy appends the address it saw, so use the right-most entry.
      const xff = req.headers['x-forwarded-for'];
      const header = Array.isArray(xff) ? xff.join(',') : xff;
      const last = header
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .pop();
      if (last) return last;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return rejectUpgrade(socket, 404);
    const origin = req.headers.origin;
    if (origin === undefined || !config.allowedOrigins.has(origin)) {
      return rejectUpgrade(socket, 403);
    }
    if (shuttingDown) return rejectUpgrade(socket, 503);

    const docParam = url.searchParams.get('doc');
    const docId = isUuid(docParam) ? docParam.toLowerCase() : null;
    const ip = clientIp(req);
    if (!ipConns.tryAcquire(ip)) return rejectUpgrade(socket, 429);
    if (docId !== null && !docConns.tryAcquire(docId)) {
      ipConns.release(ip);
      return rejectUpgrade(socket, 429);
    }
    const release = (): void => {
      ipConns.release(ip);
      if (docId !== null) docConns.release(docId);
    };
    let handedOver = false;
    socket.once('close', () => {
      if (!handedOver) release();
    });
    // The session cookie decides the role; the Origin check above stops other sites from
    // riding on it (cross-site WebSocket hijacking).
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    const lookup = token && token.length <= 128 ? accounts.sessionForToken(token) : null;
    Promise.resolve(lookup).then(
      (session) => {
        if (socket.destroyed) return;
        wss.handleUpgrade(req, socket, head, (ws) => {
          handedOver = true;
          onConnection(
            ws,
            ip,
            docId,
            session?.sessionId ?? null,
            session?.user.id ?? null,
            displayNameOf(session?.user ?? null),
            release,
          );
        });
      },
      (err: unknown) => {
        log.error('session lookup failed', errorFields(err));
        rejectUpgrade(socket, 503);
      },
    );
  });

  function send(conn: Conn, msg: unknown): void {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  /** Sends an error, then closes. 1008 = policy violation (client must not retry). */
  function fail(conn: Conn, code: ErrorCode, message: string, closeCode = 1008): void {
    if (conn.closing) return;
    conn.closing = true;
    send(conn, { type: 'error', code, message });
    conn.ws.close(closeCode, code);
    log.info('connection rejected', { code, ip: conn.ip });
  }

  function roomFor(docId: string): Room {
    let room = rooms.get(docId);
    if (!room) {
      room = { conns: new Set(), chain: Promise.resolve(), pending: 0 };
      rooms.set(docId, room);
    }
    return room;
  }

  function dropRoomIfIdle(docId: string): void {
    const room = rooms.get(docId);
    if (room && room.conns.size === 0 && room.pending === 0) rooms.delete(docId);
  }

  function broadcast(room: Room, stored: StoredOp): void {
    const frame = JSON.stringify({ type: 'op', seq: stored.seq, op: stored.op });
    for (const c of room.conns) {
      if (!c.ready) c.queued.push(stored);
      else if (stored.seq > c.sentSeq && c.ws.readyState === c.ws.OPEN) {
        c.ws.send(frame);
        c.sentSeq = stored.seq;
      }
    }
  }

  function onConnection(
    ws: WebSocket,
    ip: string,
    docId: string | null,
    sessionId: string | null,
    userId: string | null,
    displayName: string,
    release: () => void,
  ) {
    const conn: Conn = {
      ws,
      ip,
      docId,
      bucket: new TokenBucket(config.opsPerSecond, config.opsBurst),
      sessionId,
      userId,
      role: null,
      canRename: false,
      displayName,
      cursor: null,
      cursorBucket: new TokenBucket(CURSORS_PER_SECOND, CURSOR_BURST),
      clientId: null,
      ready: false,
      queued: [],
      sentSeq: 0,
      alive: true,
      closing: false,
      helloTimer: undefined,
    };
    conns.add(conn);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('error', (err) => {
      // e.g. a frame over maxPayload: ws closes the socket with 1009 itself.
      conn.closing = true;
      log.info('socket error', { ip, error: err.message });
    });
    ws.on('close', () => {
      clearTimeout(conn.helloTimer);
      conns.delete(conn);
      release();
      if (docId !== null) {
        const room = rooms.get(docId);
        room?.conns.delete(conn);
        if (room && conn.ready) announceLeave(room, conn);
        // Last one out: bring the snapshot up to date (fast next load, fresh search text).
        if (room && room.conns.size === 0) void snapshots.refresh(docId);
        dropRoomIfIdle(docId);
      }
    });

    if (docId === null) {
      fail(conn, 'BAD_DOC', 'the doc parameter must be a UUID');
      return;
    }
    conn.helloTimer = setTimeout(() => {
      fail(conn, 'HELLO_TIMEOUT', `hello not received within ${config.helloTimeoutMs} ms`);
    }, config.helloTimeoutMs);
    ws.on('message', (data, isBinary) => {
      onMessage(conn, docId, data, isBinary);
    });
  }

  function onMessage(conn: Conn, docId: string, data: RawData, isBinary: boolean): void {
    if (conn.closing) return;
    if (isBinary) return fail(conn, 'BAD_MESSAGE', 'binary frames are not supported');
    let msg;
    try {
      msg = parseClientMessage(rawToString(data));
    } catch (err) {
      if (err instanceof ProtocolError) return fail(conn, err.code, err.message);
      throw err;
    }

    if (msg.type === 'hello') {
      if (conn.clientId !== null) return fail(conn, 'BAD_MESSAGE', 'hello was already sent');
      clearTimeout(conn.helloTimer);
      conn.clientId = msg.clientId;
      void join(conn, docId, msg.since);
      return;
    }

    if (conn.clientId === null)
      return fail(conn, 'HELLO_REQUIRED', 'the first message must be hello');
    if (msg.type === 'cursor') {
      if (!conn.cursorBucket.take()) return; // cosmetic: drop, do not punish
      conn.cursor = { start: msg.start, end: msg.end };
      const room = rooms.get(docId);
      if (room && conn.ready) sendToOthers(room, conn, peerFrame(conn));
      return;
    }
    if (!conn.bucket.take()) return fail(conn, 'RATE_LIMITED', 'too many ops, slow down');
    const op = msg.op;
    if (op.t === 'ins' && op.id.c !== conn.clientId) {
      return fail(conn, 'FORGED_ID', 'insert ids must use the client id sent in hello');
    }
    const room = roomFor(docId);
    room.pending++;
    room.chain = room.chain
      .then(() => processOp(conn, docId, room, op))
      .catch((err: unknown) => {
        log.error('op processing failed', errorFields(err));
        fail(conn, 'SERVER_ERROR', 'could not store the op', 1011);
      })
      .finally(() => {
        room.pending--;
        dropRoomIfIdle(docId);
      });
  }

  async function processOp(conn: Conn, docId: string, room: Room, op: Op): Promise<void> {
    if (conn.closing) return;
    // Re-checked on every op, so revoked access takes effect immediately.
    const role = await accounts.roleFor(docId, conn.sessionId);
    if (!canEdit(role)) {
      return fail(conn, 'FORBIDDEN', role ? 'you have view-only access' : 'you have no access');
    }
    const result = await store.append(docId, op, () => newDocs.allowed(conn.ip), conn.userId);
    switch (result.status) {
      case 'stored':
        if (result.createdDoc) newDocs.record(conn.ip);
        broadcast(room, { seq: result.seq, op });
        snapshots.afterStore(docId, result.seq);
        // A signed-in creator makes the document private: re-check everyone else in it.
        if (result.createdDoc && conn.userId !== null) await reevaluate(docId);
        return;
      case 'duplicate':
        return;
      case 'unknown-parent':
        return fail(conn, 'UNKNOWN_PARENT', 'the parent or delete target does not exist');
      case 'doc-full':
        return fail(conn, 'DOC_FULL', 'this document has reached its maximum size');
      case 'doc-quota':
        return fail(conn, 'TOO_MANY_DOCS', 'too many new documents from this address');
    }
  }

  /** Checks access, tells the client its role and the title, then sends history. */
  async function join(conn: Conn, docId: string, since: number): Promise<void> {
    let access: Access | null;
    try {
      access = await accounts.accessFor(docId, conn.sessionId);
    } catch (err) {
      log.error('access check failed', errorFields(err));
      return fail(conn, 'SERVER_ERROR', 'could not check access', 1011);
    }
    if (conn.closing) return;
    if (access === null) return fail(conn, 'FORBIDDEN', 'you do not have access to this document');
    conn.role = access.role;
    conn.canRename = access.canRename;
    send(conn, { type: 'access', ...access });
    await sendHistory(conn, docId, since);
  }

  /**
   * Restores the text of version `seq` by applying the difference to the current text as
   * ordinary edits (so the restore itself becomes part of the history). It runs in the
   * document's op queue, so it never interleaves with live edits; each op is broadcast.
   */
  function restore(docId: string, seq: number): Promise<RestoreResult> {
    const room = roomFor(docId);
    room.pending++;
    const job = room.chain.then(async (): Promise<RestoreResult> => {
      const last = (await history.lastSeq(docId)) ?? 0;
      const target = (await history.replicaAt(docId, seq)).text();
      const current = await history.replicaAt(docId, last);
      const ops = applyTextChange(current, diffText(current.text(), target));
      let stored = 0;
      for (const op of ops) {
        const result = await store.append(docId, op, () => true, null);
        if (result.status === 'stored') {
          broadcast(room, { seq: result.seq, op });
          snapshots.afterStore(docId, result.seq);
          stored++;
        } else if (result.status === 'doc-full') {
          return { status: 'doc-full', ops: stored };
        } else if (result.status !== 'duplicate') {
          throw new Error(`restore op was not stored: ${result.status}`);
        }
      }
      return { status: 'ok', ops: stored };
    });
    room.chain = job
      .then(
        () => undefined,
        (err: unknown) => log.error('restore failed', errorFields(err)),
      )
      .finally(() => {
        room.pending--;
        dropRoomIfIdle(docId);
      });
    return job;
  }

  /** Closes every socket of a deleted document; marking them closing also stops queued ops. */
  function closeDocument(docId: string): void {
    snapshots.forget(docId);
    for (const c of rooms.get(docId)?.conns ?? []) {
      fail(c, 'DOC_DELETED', 'this document was deleted by its owner');
    }
  }

  function broadcastTitle(docId: string, title: string): void {
    for (const c of rooms.get(docId)?.conns ?? []) send(c, { type: 'title', title });
  }

  /** Applies permission changes to open sockets: new role, or closed when access is gone. */
  async function reevaluate(docId: string): Promise<void> {
    const room = rooms.get(docId);
    if (!room) return;
    await Promise.all(
      [...room.conns].map(async (c) => {
        const access = await accounts.accessFor(docId, c.sessionId);
        if (c.closing) return;
        if (access === null) {
          return fail(c, 'FORBIDDEN', 'your access to this document was removed');
        }
        if (access.role !== c.role || access.canRename !== c.canRename) {
          c.role = access.role;
          c.canRename = access.canRename;
          send(c, { type: 'access', ...access });
        }
      }),
    );
  }

  /** On logout, close that session's sockets; the client reconnects anonymously. */
  function closeSession(sessionId: string): void {
    for (const c of conns) {
      if (c.sessionId === sessionId && !c.closing) {
        c.closing = true;
        c.ws.close(1000, 'signed out');
      }
    }
  }

  async function sendHistory(conn: Conn, docId: string, since: number): Promise<void> {
    // Join first, so nothing committed after the history query starts can be missed.
    roomFor(docId).conns.add(conn);
    let cursor = since;
    try {
      // A fresh client starts from the latest snapshot and only gets the ops after it.
      if (since === 0) {
        const snap = await snapshots.latest(docId);
        if (conn.closing) return;
        if (snap) {
          send(conn, { type: 'snapshot', seq: snap.seq, state: snap.state });
          cursor = snap.seq;
        }
      }
      for (;;) {
        const page = await store.historyPage(docId, cursor, config.historyPageSize);
        if (conn.closing) return;
        const last = page.at(-1);
        if (last) cursor = last.seq;
        const done = page.length < config.historyPageSize;
        send(conn, { type: 'history', ops: page, done });
        if (done) break;
      }
    } catch (err) {
      log.error('history load failed', errorFields(err));
      return fail(conn, 'SERVER_ERROR', 'could not load history', 1011);
    }
    for (const stored of conn.queued) {
      if (stored.seq > cursor) {
        send(conn, { type: 'op', seq: stored.seq, op: stored.op });
        cursor = stored.seq;
      }
    }
    conn.queued = [];
    conn.sentSeq = cursor;
    conn.ready = true;
    // Presence: tell the newcomer who is here, and everyone else that it joined.
    const room = rooms.get(docId);
    if (room) {
      const peers = [...room.conns].filter((c) => c !== conn && c.ready && !c.closing);
      send(conn, { type: 'peers', peers: peers.map(peerInfo) });
      sendToOthers(room, conn, peerFrame(conn));
    }
  }

  function peerInfo(c: Conn) {
    return {
      clientId: c.clientId as string,
      name: c.displayName,
      start: c.cursor?.start ?? null,
      end: c.cursor?.end ?? null,
    };
  }

  function peerFrame(c: Conn) {
    return { type: 'peer' as const, ...peerInfo(c) };
  }

  function sendToOthers(room: Room, from: Conn, msg: unknown): void {
    const frame = JSON.stringify(msg);
    for (const c of room.conns) {
      if (c !== from && c.ready && !c.closing && c.ws.readyState === c.ws.OPEN) c.ws.send(frame);
    }
  }

  /** A reconnect can briefly overlap the old socket; only announce when no copy remains. */
  function announceLeave(room: Room, conn: Conn): void {
    const stillHere = [...room.conns].some((c) => c.clientId === conn.clientId && c.ready);
    if (!stillHere) sendToOthers(room, conn, { type: 'leave', clientId: conn.clientId });
  }

  const heartbeat = setInterval(() => {
    for (const conn of conns) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
    }
  }, config.heartbeatMs);
  heartbeat.unref();

  const prune = setInterval(
    () => {
      newDocs.prune();
      logins.prune();
      commentWrites.prune();
      accounts.deleteExpiredSessions().catch((err: unknown) => {
        log.warn('session cleanup failed', errorFields(err));
      });
    },
    10 * 60 * 1000,
  );
  prune.unref();

  async function close(): Promise<void> {
    shuttingDown = true;
    clearInterval(heartbeat);
    clearInterval(prune);
    const httpClosed = new Promise<void>((resolve) => http.close(() => resolve()));
    http.closeIdleConnections();
    // Let ops that were already received finish and be broadcast.
    await Promise.all([...rooms.values()].map((r) => r.chain));
    await snapshots.idle();
    const socketsClosed = [...conns].map(
      (c) =>
        new Promise<void>((resolve) => {
          if (c.ws.readyState === c.ws.CLOSED) return resolve();
          c.ws.once('close', () => resolve());
          c.closing = true;
          c.ws.close(1001, 'server shutting down');
        }),
    );
    const forceAfter = setTimeout(() => {
      for (const c of conns) c.ws.terminate();
    }, 5000);
    await Promise.all(socketsClosed);
    clearTimeout(forceAfter);
    await httpClosed;
    wss.close();
  }

  return { http, close };
}
