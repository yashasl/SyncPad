import {
  CrdtError,
  ROOT,
  Rga,
  key,
  opKey,
  type Id,
  type Op,
  type RgaSnapshot,
} from '@syncpad/crdt';
import { colorFor, type PeerCursor } from './presence.js';

/**
 * Client-side sync logic, independent of React and of the real WebSocket so it can be
 * unit-tested with a fake socket.
 */

export type Status = 'connecting' | 'connected' | 'offline' | 'error';
export type Role = 'owner' | 'editor' | 'viewer';

export interface Selection {
  start: number;
  end: number;
}

export interface SyncState {
  text: string;
  /** Where the caret/selection should be after this change. */
  selection: Selection;
  status: Status;
  /** Local ops not yet confirmed by the server. */
  pending: number;
  error: string | null;
  /** Access level announced by the server (null until the first hello is answered). */
  role: Role | null;
  /** Document title ('' = untitled) and whether this user may rename it. */
  title: string;
  canRename: boolean;
  /** Other people in the document, with carets resolved to offsets in `text`. */
  peers: PeerCursor[];
}

/** The subset of the browser WebSocket API used here. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
}

const OPEN = 1;

export interface SyncClientOptions {
  url: string;
  clientId: string;
  createSocket: (url: string) => SocketLike;
  onChange: (state: SyncState) => void;
  /** Current textarea selection, read just before remote ops are applied. */
  getSelection: () => Selection;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

type ServerMessage =
  | { type: 'history'; ops: { seq: number; op: Op }[]; done: boolean }
  | { type: 'op'; seq: number; op: Op }
  | { type: 'error'; code: string; message: string }
  | { type: 'access'; role: Role; title?: string; canRename?: boolean }
  | { type: 'title'; title: string }
  | { type: 'peers'; peers: WirePeer[] }
  | ({ type: 'peer' } & WirePeer)
  | { type: 'leave'; clientId: string }
  | { type: 'snapshot'; seq: number; state: RgaSnapshot };

interface WirePeer {
  clientId: string;
  name: string;
  start: Id | null;
  end: Id | null;
}

/** Cursor updates are sent at most this often. */
const CURSOR_INTERVAL_MS = 100;

export interface TextChange {
  index: number;
  deleteCount: number;
  insert: string;
}

const isHigh = (u: number) => u >= 0xd800 && u <= 0xdbff;
const isLow = (u: number) => u >= 0xdc00 && u <= 0xdfff;

/**
 * Prefix/suffix diff between two strings (UTF-16 offsets). With `caret` (the cursor position
 * in `after`, i.e. where the edit ended) the unchanged suffix may not reach past the caret, so
 * typing a repeated letter ("hel|lo" + "l") is attributed to the place the user typed instead of
 * the first matching position. The boundaries never split a surrogate pair (emoji).
 */
export function diffText(before: string, after: string, caret?: number): TextChange {
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  const matchSuffix = (limit: number) => {
    while (
      suffix < limit &&
      before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
    ) {
      suffix++;
    }
  };
  if (caret !== undefined && Number.isInteger(caret) && caret >= 0 && caret <= after.length) {
    matchSuffix(Math.min(max, after.length - caret));
    while (prefix < max - suffix && before.charCodeAt(prefix) === after.charCodeAt(prefix))
      prefix++;
  } else {
    while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
    matchSuffix(max - prefix);
  }
  // Keep surrogate pairs whole: move a boundary that falls between the two halves outward.
  if (
    prefix > 0 &&
    isHigh(before.charCodeAt(prefix - 1)) &&
    (isLow(before.charCodeAt(prefix)) || isLow(after.charCodeAt(prefix)))
  ) {
    prefix--;
  }
  if (
    suffix > 0 &&
    isLow(before.charCodeAt(before.length - suffix)) &&
    (isHigh(before.charCodeAt(before.length - suffix - 1)) ||
      isHigh(after.charCodeAt(after.length - suffix - 1)))
  ) {
    suffix--;
  }
  return {
    index: prefix,
    deleteCount: before.length - prefix - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

export class SyncClient {
  /** Replaced when the server sends a snapshot on the first connect. */
  rga: Rga;
  lastSeq = 0;
  /** Unconfirmed local ops, in creation order. */
  readonly outbox: Op[] = [];

  private readonly opts: Required<
    Pick<SyncClientOptions, 'random' | 'setTimer' | 'clearTimer' | 'backoffBaseMs' | 'backoffMaxMs'>
  > &
    SyncClientOptions;
  private socket: SocketLike | null = null;
  private status: Status = 'connecting';
  private error: string | null = null;
  private lastErrorFrame: string | null = null;
  private attempts = 0;
  private timer: unknown = null;
  private stopped = false;
  private composing = false;
  private heldRemote: Op[] = [];
  private selection: Selection = { start: 0, end: 0 };
  private role: Role | null = null;
  private title = '';
  private canRename = false;
  private readonly peerMap = new Map<string, WirePeer>();
  private cursorTimer: unknown = null;
  private sentCursor = '';
  private wantedCursor: { start: Id; end: Id } | null = null;

  constructor(options: SyncClientOptions) {
    this.opts = {
      random: Math.random,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      backoffBaseMs: 500,
      backoffMaxMs: 10_000,
      ...options,
    };
    this.rga = new Rga(options.clientId);
  }

  get pending(): number {
    return this.outbox.length;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.opts.clearTimer(this.timer);
    this.timer = null;
    this.socket?.close(1000, 'client closed');
    this.socket = null;
  }

  /** Called on every textarea input event (ignored while an IME composition is active). */
  localChange(newText: string, selection: Selection): void {
    if (this.composing) return;
    // Viewers cannot edit: emitting restores the textarea to the document text.
    if (this.role !== 'viewer') this.applyLocalText(newText, selection);
    this.emit();
  }

  compositionStart(): void {
    this.composing = true;
  }

  /** Diffs the composed text, then applies remote ops that arrived during composition. */
  compositionEnd(newText: string, selection: Selection): void {
    this.composing = false;
    if (this.role !== 'viewer') this.applyLocalText(newText, selection);
    const held = this.heldRemote;
    this.heldRemote = [];
    if (held.length > 0) this.applyRemote(held, selection);
    this.emit();
  }

  /**
   * Shares this user's caret/selection with collaborators. Sent as the ids of the characters
   * before start and end, so it stays on the same characters while others type; throttled.
   */
  cursorMoved(selection: Selection): void {
    const anchor = (index: number): Id =>
      index <= 0 ? ROOT : (this.rga.visibleIdAt(index - 1) ?? ROOT);
    this.wantedCursor = { start: anchor(selection.start), end: anchor(selection.end) };
    if (this.cursorTimer === null) {
      this.flushCursor();
      this.cursorTimer = this.opts.setTimer(() => {
        this.cursorTimer = null;
        this.flushCursor();
      }, CURSOR_INTERVAL_MS);
    }
  }

  private flushCursor(): void {
    const c = this.wantedCursor;
    if (!c || !this.socket || this.socket.readyState !== OPEN || this.status !== 'connected') {
      return;
    }
    const sig = `${key(c.start)}|${key(c.end)}`;
    if (sig === this.sentCursor) return;
    this.sentCursor = sig;
    this.socket.send(JSON.stringify({ type: 'cursor', start: c.start, end: c.end }));
  }

  /** Peers with their anchors turned into offsets; anchors not received yet are hidden. */
  private resolvedPeers(): PeerCursor[] {
    const at = (id: Id | null): number | null => {
      if (id === null) return null;
      try {
        return this.rga.visibleCountThrough(id);
      } catch (err) {
        if (err instanceof CrdtError) return null;
        throw err;
      }
    };
    return [...this.peerMap.values()]
      .filter((p) => p.clientId !== this.opts.clientId)
      .map((p) => {
        const start = at(p.start);
        const end = at(p.end);
        const known = start !== null && end !== null;
        return {
          clientId: p.clientId,
          name: p.name,
          color: colorFor(p.clientId),
          start: known ? start : null,
          end: known ? end : null,
        };
      });
  }

  private applyLocalText(newText: string, selection: Selection): void {
    const { index, deleteCount, insert } = diffText(this.rga.text(), newText, selection.end);
    const ops: Op[] = [];
    // Deletes first, one whole character (code point) at a time.
    for (let removed = 0; removed < deleteCount;) {
      const ch = this.rga.visibleCharAt(index);
      if (ch === undefined) break;
      ops.push(this.rga.localDelete(index));
      removed += ch.length;
    }
    // Then inserts; iterating a string yields whole code points, so emoji stay one op.
    let at = index;
    for (const ch of insert) {
      ops.push(this.rga.localInsert(at, ch));
      at += ch.length;
    }
    for (const op of ops) {
      this.outbox.push(op);
      this.sendOp(op);
    }
    this.selection = selection;
  }

  private sendOp(op: Op): void {
    if (this.socket && this.socket.readyState === OPEN && this.status === 'connected') {
      this.socket.send(JSON.stringify({ type: 'op', op }));
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.timer = null;
    this.setStatus('connecting');
    const socket = this.opts.createSocket(this.opts.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.status = 'connected';
      this.error = null;
      socket.send(
        JSON.stringify({ type: 'hello', clientId: this.opts.clientId, since: this.lastSeq }),
      );
      for (const op of this.outbox) socket.send(JSON.stringify({ type: 'op', op }));
      // Re-share the cursor on every (re)connect; the server keeps it for the peers snapshot.
      this.flushCursor();
      this.emit();
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      this.onMessage(ev.data as unknown);
    };
    socket.onerror = () => undefined; // onclose follows and decides what to do
    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      if (ev.code === 1008) {
        // Policy violation: retrying would be rejected again.
        this.error = this.lastErrorFrame ?? (ev.reason || 'connection rejected by the server');
        this.peerMap.clear();
        this.setStatus('error');
        return;
      }
      this.peerMap.clear();
      this.sentCursor = '';
      this.setStatus('offline');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    const exp = Math.min(this.opts.backoffMaxMs, this.opts.backoffBaseMs * 2 ** this.attempts);
    // "Equal jitter": between half and all of the exponential delay.
    const delay = Math.round(exp / 2 + this.opts.random() * (exp / 2));
    this.attempts++;
    this.timer = this.opts.setTimer(() => this.connect(), delay);
  }

  private onMessage(data: unknown): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(data)) as ServerMessage;
    } catch {
      return;
    }
    if (msg.type === 'snapshot') {
      this.loadSnapshot(msg.seq, msg.state);
      return;
    }
    if (msg.type === 'peers') {
      this.peerMap.clear();
      for (const p of msg.peers) this.peerMap.set(p.clientId, p);
      this.emit();
      return;
    }
    if (msg.type === 'peer') {
      const { clientId, name, start, end } = msg;
      this.peerMap.set(clientId, { clientId, name, start, end });
      this.emit();
      return;
    }
    if (msg.type === 'leave') {
      if (this.peerMap.delete(msg.clientId)) this.emit();
      return;
    }
    if (msg.type === 'title') {
      this.title = msg.title;
      this.emit();
      return;
    }
    if (msg.type === 'access') {
      this.role = msg.role;
      this.title = msg.title ?? this.title;
      this.canRename = msg.canRename ?? false;
      this.emit();
      return;
    }
    if (msg.type === 'error') {
      this.lastErrorFrame = `${msg.code}: ${msg.message}`;
      return;
    }
    const batch = msg.type === 'history' ? msg.ops : [{ seq: msg.seq, op: msg.op }];
    if (msg.type === 'history' && msg.done) this.attempts = 0;
    if (batch.length === 0) return;
    this.lastSeq = Math.max(this.lastSeq, ...batch.map((s) => s.seq));
    const ops = batch.map((s) => s.op);
    if (this.composing) {
      // Changing the textarea now would break the IME; apply at compositionend.
      this.confirm(ops);
      this.heldRemote.push(...ops);
      return;
    }
    this.applyRemote(ops, this.opts.getSelection());
    this.emit();
  }

  /** Removes server-confirmed ops from the outbox. */
  private confirm(ops: Op[]): void {
    for (const op of ops) {
      const k = opKey(op);
      const i = this.outbox.findIndex((o) => opKey(o) === k);
      if (i >= 0) this.outbox.splice(i, 1);
    }
  }

  /** Applies remote ops while keeping the caret and selection on the same characters. */
  /**
   * Starts from the server's snapshot (sent only to a client with since = 0). Edits typed before
   * the first sync are still in the outbox; they are re-applied on top so nothing is lost.
   */
  private loadSnapshot(seq: number, state: RgaSnapshot): void {
    const selection = this.composing ? this.selection : this.opts.getSelection();
    const anchor = (index: number): Id =>
      index <= 0 ? ROOT : (this.rga.visibleIdAt(index - 1) ?? ROOT);
    const startAnchor = anchor(selection.start);
    const endAnchor = anchor(selection.end);
    const fresh = Rga.fromSnapshot(this.opts.clientId, state);
    for (const op of this.outbox) fresh.apply(op);
    this.rga = fresh;
    this.lastSeq = Math.max(this.lastSeq, seq);
    const restore = (id: Id, fallback: number) => {
      try {
        return this.rga.visibleCountThrough(id);
      } catch (err) {
        if (err instanceof CrdtError) return Math.min(fallback, this.rga.visibleLength);
        throw err;
      }
    };
    this.selection = {
      start: restore(startAnchor, selection.start),
      end: restore(endAnchor, selection.end),
    };
    this.emit();
  }

  private applyRemote(ops: Op[], selection: Selection): void {
    this.confirm(ops);
    const anchor = (index: number): Id =>
      index <= 0 ? ROOT : (this.rga.visibleIdAt(index - 1) ?? ROOT);
    const startAnchor = anchor(selection.start);
    const endAnchor = anchor(selection.end);
    for (const op of ops) this.rga.apply(op);
    this.selection = {
      start: this.rga.visibleCountThrough(startAnchor),
      end: this.rga.visibleCountThrough(endAnchor),
    };
  }

  private setStatus(status: Status): void {
    this.status = status;
    this.emit();
  }

  private emit(): void {
    this.opts.onChange({
      text: this.rga.text(),
      selection: this.selection,
      status: this.status,
      pending: this.outbox.length,
      error: this.error,
      role: this.role,
      title: this.title,
      canRename: this.canRename,
      peers: this.resolvedPeers(),
    });
  }
}
