import { ROOT, Rga, opKey, type Id, type Op } from '@syncpad/crdt';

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
  | { type: 'access'; role: Role };

export interface TextChange {
  index: number;
  deleteCount: number;
  insert: string;
}

/** Prefix/suffix diff between two strings (UTF-16 code units). */
export function diffText(before: string, after: string): TextChange {
  let prefix = 0;
  const max = Math.min(before.length, after.length);
  while (prefix < max && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    index: prefix,
    deleteCount: before.length - prefix - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

export class SyncClient {
  readonly rga: Rga;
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

  private applyLocalText(newText: string, selection: Selection): void {
    const { index, deleteCount, insert } = diffText(this.rga.text(), newText);
    const ops: Op[] = [];
    for (let i = 0; i < deleteCount; i++) ops.push(this.rga.localDelete(index));
    for (let i = 0; i < insert.length; i++) {
      ops.push(this.rga.localInsert(index + i, insert[i] as string));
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
        this.setStatus('error');
        return;
      }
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
    if (msg.type === 'access') {
      this.role = msg.role;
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
  private applyRemote(ops: Op[], selection: Selection): void {
    this.confirm(ops);
    const ids = this.rga.visibleIds();
    const anchor = (index: number): Id => (index <= 0 ? ROOT : (ids[index - 1] ?? ROOT));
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
    });
  }
}
