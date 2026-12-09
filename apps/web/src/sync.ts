import {
  CrdtError,
  applyTextChange,
  diffText,
  ROOT,
  Rga,
  key,
  opKey,
  type Id,
  type Op,
  type RgaSnapshot,
} from '@syncpad/crdt';

import { colorFor, type PeerCursor } from './presence.js';

/** Re-exported for existing callers; the diff now lives in @syncpad/crdt (shared with the server). */
export { diffText } from '@syncpad/crdt';
export type { TextChange } from '@syncpad/crdt';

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
  /** Whether undo / redo of this user's own edits is possible. */
  canUndo: boolean;
  canRedo: boolean;
  /** Increases whenever the server says the document's comments changed (refetch). */
  commentsVersion: number;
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
  /** Clock for grouping typing into undo steps (tests inject one). */
  now?: () => number;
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
  | { type: 'snapshot'; seq: number; state: RgaSnapshot }
  | { type: 'comments-changed' };

interface WirePeer {
  clientId: string;
  name: string;
  start: Id | null;
  end: Id | null;
}

/** One undoable op and the character it inserted or deleted. */
interface UndoEntry {
  op: Op;
  ch: string;
}

/** Edits closer together than this (and of the same kind) are undone as one step. */
const UNDO_GROUP_MS = 500;
const MAX_UNDO_STEPS = 200;

/** Cursor updates are sent at most this often. */
const CURSOR_INTERVAL_MS = 100;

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
  private readonly undoStack: UndoEntry[][] = [];
  private readonly redoStack: UndoEntry[][] = [];
  private lastEditAt = -Infinity;
  private commentsVersion = 0;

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
  /** Anchors for a comment on `selection`: the ids before its ends, plus the quoted text. */
  anchorsFor(selection: Selection): { start: Id; end: Id; quote: string } {
    const from = Math.min(selection.start, selection.end);
    const to = Math.max(selection.start, selection.end);
    const anchor = (index: number): Id =>
      index <= 0 ? ROOT : (this.rga.visibleIdAt(index - 1) ?? ROOT);
    return {
      start: anchor(from),
      end: anchor(to),
      quote: [...this.rga.text().slice(from, to)].slice(0, 200).join(''),
    };
  }

  /** Where anchored text is now (UTF-16 offsets), or null if an anchor is not known here. */
  rangeOf(start: Id, end: Id): Selection | null {
    try {
      return { start: this.rga.visibleCountThrough(start), end: this.rga.visibleCountThrough(end) };
    } catch (err) {
      if (err instanceof CrdtError) return null;
      throw err;
    }
  }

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
    const ops = applyTextChange(this.rga, diffText(this.rga.text(), newText, selection.end));
    for (const op of ops) {
      this.outbox.push(op);
      this.sendOp(op);
    }
    this.selection = selection;
    this.recordUndo(ops);
  }

  /**
   * Remembers a local edit for undo. Quick consecutive edits of the same kind (typing, or
   * deleting) become one step; any new edit clears the redo stack.
   */
  private recordUndo(ops: Op[]): void {
    if (ops.length === 0) return;
    const entries = ops.map((op) => ({
      op,
      ch: op.t === 'ins' ? op.ch : (this.rga.charOf(op.id) ?? ''),
    }));
    const now = (this.opts.now ?? Date.now)();
    const top = this.undoStack.at(-1);
    const kind = (g: UndoEntry[]) =>
      g.every((e) => e.op.t === 'ins') ? 'ins' : g.every((e) => e.op.t === 'del') ? 'del' : 'mixed';
    if (
      top &&
      now - this.lastEditAt < UNDO_GROUP_MS &&
      kind(top) !== 'mixed' &&
      kind(top) === kind(entries)
    ) {
      top.push(...entries);
    } else {
      this.undoStack.push(entries);
      if (this.undoStack.length > MAX_UNDO_STEPS) this.undoStack.shift();
    }
    this.lastEditAt = now;
    this.redoStack.length = 0;
  }

  /** Undoes this user's last edit only; collaborators' edits are never touched. */
  undo(): boolean {
    return this.step(this.undoStack, this.redoStack);
  }

  redo(): boolean {
    return this.step(this.redoStack, this.undoStack);
  }

  private step(from: UndoEntry[][], to: UndoEntry[][]): boolean {
    if (this.composing || this.role === 'viewer') return false;
    const group = from.pop();
    if (!group) return false;
    const done: UndoEntry[] = [];
    // Reverse order: the last change is undone first.
    for (const { op, ch } of [...group].reverse()) {
      let inverse: Op | null;
      if (op.t === 'ins') {
        // Typed text: remove it, unless someone already deleted it.
        inverse = this.rga.deleteById(op.id);
      } else {
        // Deleted text: put it back right after its own tombstone, i.e. where it was.
        inverse = this.rga.insertAfter(op.id, ch);
      }
      if (inverse === null) continue;
      done.push({ op: inverse, ch });
      this.outbox.push(inverse);
      this.sendOp(inverse);
    }
    // Measured after the whole step, so earlier positions are not shifted by later inserts.
    const caret = Math.max(-1, ...done.map((e) => this.rga.visibleCountThrough(e.op.id)));
    if (done.length > 0) to.push(done.reverse());
    this.lastEditAt = -Infinity; // the next typing starts a new step
    if (caret >= 0) this.selection = { start: caret, end: caret };
    this.emit();
    return true;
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
    if (msg.type === 'comments-changed') {
      this.commentsVersion++;
      this.emit();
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
      canUndo: this.undoStack.length > 0 && this.role !== 'viewer',
      canRedo: this.redoStack.length > 0 && this.role !== 'viewer',
      commentsVersion: this.commentsVersion,
    });
  }
}
