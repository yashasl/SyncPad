/**
 * RGA (Replicated Growable Array) for plain text.
 *
 * Logically every character is a node whose parent is the character it was typed after (or
 * ROOT); siblings are ordered by id DESCENDING and the document is the pre-order walk of that
 * tree. Physically the walk order is stored as a list of blocks (each with a cached visible
 * count and text), so an edit costs about O(sqrt(n)) instead of a walk over the whole
 * document. A new node is placed with the classic linear RGA rule: right after its parent,
 * then past every following node with a higher id. Because a child's counter is always greater
 * than its parent's (enforced in validate), that rule produces exactly the tree's pre-order;
 * `reference-rga.test-oracle.ts` keeps the tree implementation and the tests compare both.
 *
 * Because the order depends only on the set of ops (never on arrival order), replicas that
 * applied the same ops show the same text. This module is pure TypeScript: no Node or browser
 * APIs.
 */

export interface Id {
  readonly c: string;
  readonly n: number;
}

export interface InsOp {
  readonly t: 'ins';
  readonly id: Id;
  readonly parent: Id;
  readonly ch: string;
}

export interface DelOp {
  readonly t: 'del';
  readonly id: Id;
}

export type Op = InsOp | DelOp;

export const ROOT: Id = Object.freeze({ c: '', n: 0 });

/** Largest allowed Lamport counter (2^31 - 1). */
export const MAX_N = 2 ** 31 - 1;

/** Default cap on buffered ops whose parent or target has not arrived yet. */
export const MAX_PENDING = 10_000;

export type CrdtErrorCode = 'INVALID_OP' | 'N_OUT_OF_RANGE' | 'PENDING_FULL' | 'UNKNOWN_ID';

export class CrdtError extends Error {
  readonly code: CrdtErrorCode;

  constructor(code: CrdtErrorCode, message: string) {
    super(message);
    this.name = 'CrdtError';
    this.code = code;
  }
}

export function key(id: Id): string {
  return `${id.c}:${id.n}`;
}

/** Stable key for an op, matching the server's op_key column. */
export function opKey(op: Op): string {
  return `${op.t}:${key(op.id)}`;
}

/** Orders ids by counter, then by client id (plain string comparison). */
export function compare(a: Id, b: Id): number {
  if (a.n !== b.n) return a.n < b.n ? -1 : 1;
  if (a.c === b.c) return 0;
  return a.c < b.c ? -1 : 1;
}

export function isRoot(id: Id): boolean {
  return id.n === 0 && id.c === '';
}

/** 'applied' changed the replica, 'duplicate' was already known, 'pending' was buffered. */
export type ApplyResult = 'applied' | 'duplicate' | 'pending';

/** Target size of a block; blocks split at twice this size. */
const BLOCK_SIZE = 256;

interface Block {
  nodes: Node[];
  /** UTF-16 length of the visible text in this block. */
  visible: number;
  /** Cached visible text of this block (null = stale). */
  text: string | null;
}

interface Node {
  readonly id: Id;
  readonly ch: string;
  deleted: boolean;
  block: Block;
}

const isHigh = (u: number) => u >= 0xd800 && u <= 0xdbff;
const isLow = (u: number) => u >= 0xdc00 && u <= 0xdfff;

/**
 * A character is one Unicode code point: a single UTF-16 code unit, or a high + low surrogate
 * pair (most emoji). A lone surrogate is still accepted here because documents written before
 * v0.4 stored emoji as two single-unit ops; the server rejects lone surrogates in new ops.
 */
export function isCharacter(ch: unknown): ch is string {
  if (typeof ch !== 'string') return false;
  if (ch.length === 1) return true;
  return ch.length === 2 && isHigh(ch.charCodeAt(0)) && isLow(ch.charCodeAt(1));
}

function isCounter(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n);
}

/** Validates an id that names a character (not ROOT). */
function checkCharId(id: Id, what: string): void {
  if (typeof id !== 'object' || id === null || typeof id.c !== 'string' || !isCounter(id.n)) {
    throw new CrdtError('INVALID_OP', `${what} must be { c: string, n: integer }`);
  }
  if (id.n > MAX_N || id.n < 1) {
    throw new CrdtError('N_OUT_OF_RANGE', `${what}.n must be between 1 and ${MAX_N}`);
  }
  if (id.c === '') {
    throw new CrdtError('INVALID_OP', `${what}.c must be a non-empty string`);
  }
}

function validate(op: Op): void {
  if (typeof op !== 'object' || op === null) {
    throw new CrdtError('INVALID_OP', 'op must be an object');
  }
  if (op.t === 'del') {
    checkCharId(op.id, 'id');
    return;
  }
  if (op.t !== 'ins') {
    throw new CrdtError('INVALID_OP', 'op.t must be "ins" or "del"');
  }
  checkCharId(op.id, 'id');
  if (typeof op.parent !== 'object' || op.parent === null || !isRoot(op.parent)) {
    checkCharId(op.parent, 'parent');
  }
  // An honest replica always has clock >= parent.n before it inserts, so a child's counter
  // is strictly greater than its parent's. The linear insertion rule relies on this.
  if (op.id.n <= op.parent.n) {
    throw new CrdtError('INVALID_OP', 'id.n must be greater than parent.n');
  }
  if (!isCharacter(op.ch)) {
    throw new CrdtError('INVALID_OP', 'ch must be exactly one character (code point)');
  }
}

/**
 * A serialized replica: every character (including tombstones) in document order. Loading it
 * is one pass instead of replaying every op. Pending (unapplied) ops are not included.
 */
export interface RgaSnapshot {
  v: 1;
  /** Distinct client ids; nodes refer to them by index. */
  clients: string[];
  /** [client index, counter, character, deleted (0 | 1)] in document order. */
  nodes: [number, number, string, 0 | 1][];
}

export interface RgaOptions {
  /** Maximum number of buffered ops (default MAX_PENDING). */
  maxPending?: number;
}

export class Rga {
  readonly clientId: string;
  private clockValue = 0;
  private readonly blocks: Block[] = [{ nodes: [], visible: 0, text: '' }];
  private readonly nodes = new Map<string, Node>();
  private visibleTotal = 0;
  private textCache: string | null = '';
  /** Buffered ops grouped by the key of the node they are waiting for. */
  private readonly waiting = new Map<string, Op[]>();
  /** opKeys of every buffered op, so duplicates are not buffered twice. */
  private readonly pendingKeys = new Set<string>();
  private readonly maxPending: number;

  constructor(clientId: string, options: RgaOptions = {}) {
    if (typeof clientId !== 'string' || clientId === '') {
      throw new CrdtError('INVALID_OP', 'clientId must be a non-empty string');
    }
    this.clientId = clientId;
    this.maxPending = options.maxPending ?? MAX_PENDING;
  }

  get clock(): number {
    return this.clockValue;
  }

  /** Number of ops waiting for a missing parent or delete target. */
  get pendingCount(): number {
    return this.pendingKeys.size;
  }

  /** Length of the visible text in UTF-16 code units (text().length). */
  get visibleLength(): number {
    return this.visibleTotal;
  }

  /** True if a character with this id has been inserted (ROOT always exists). */
  has(id: Id): boolean {
    return isRoot(id) || this.nodes.has(key(id));
  }

  /**
   * Applies a local or remote op. Idempotent and commutative: applying the same set of ops in
   * any order, with any duplicates, gives the same document.
   * @throws CrdtError for malformed ops, n out of range, or a full pending buffer.
   */
  apply(op: Op): ApplyResult {
    validate(op);
    const k = opKey(op);
    if (this.pendingKeys.has(k)) return 'duplicate';

    const result = this.tryApply(op);
    if (result !== 'pending') return result;

    if (this.pendingKeys.size >= this.maxPending) {
      throw new CrdtError(
        'PENDING_FULL',
        `pending buffer is full (${this.maxPending} ops waiting for missing parents)`,
      );
    }
    const dep = key(op.t === 'ins' ? op.parent : op.id);
    const list = this.waiting.get(dep);
    if (list) list.push(op);
    else this.waiting.set(dep, [op]);
    this.pendingKeys.add(k);
    return 'pending';
  }

  /** Inserts ch (one code point) at UTF-16 offset `index`, which must be a character boundary. */
  localInsert(index: number, ch: string): InsOp {
    if (!Number.isInteger(index) || index < 0 || index > this.visibleTotal) {
      throw new RangeError(`insert index ${index} out of range 0..${this.visibleTotal}`);
    }
    const before = index === 0 ? undefined : this.locate(index - 1);
    if (before && before.start + before.node.ch.length !== index) {
      throw new RangeError(`insert index ${index} is inside a character`);
    }
    if (this.clockValue >= MAX_N) {
      throw new CrdtError('N_OUT_OF_RANGE', 'Lamport clock exhausted');
    }
    const parent = before ? before.node.id : ROOT;
    const op: InsOp = { t: 'ins', id: { c: this.clientId, n: this.clockValue + 1 }, parent, ch };
    this.apply(op);
    return op;
  }

  /**
   * Inserts ch right after the character `after` (ROOT = document start), even if that
   * character is deleted. Used by undo to put text back exactly where it was: a tombstone
   * keeps its place in the order, so a new child of it lands at the deleted character's spot.
   * @throws CrdtError('UNKNOWN_ID') if `after` has not been inserted.
   */
  insertAfter(after: Id, ch: string): InsOp {
    if (!this.has(after)) throw new CrdtError('UNKNOWN_ID', `unknown id ${key(after)}`);
    if (this.clockValue >= MAX_N) {
      throw new CrdtError('N_OUT_OF_RANGE', 'Lamport clock exhausted');
    }
    const op: InsOp = {
      t: 'ins',
      id: { c: this.clientId, n: this.clockValue + 1 },
      parent: isRoot(after) ? ROOT : after,
      ch,
    };
    this.apply(op);
    return op;
  }

  /** Deletes the character `id` if it exists and is visible; otherwise returns null. */
  deleteById(id: Id): DelOp | null {
    const node = this.nodes.get(key(id));
    if (!node || node.deleted) return null;
    const op: DelOp = { t: 'del', id };
    this.apply(op);
    return op;
  }

  /** The character `id` (deleted or not), or undefined if unknown. */
  charOf(id: Id): string | undefined {
    return this.nodes.get(key(id))?.ch;
  }

  /** Deletes the visible character starting at UTF-16 offset `index`. */
  localDelete(index: number): DelOp {
    const hit = this.locate(index);
    if (!hit) {
      throw new RangeError(`delete index ${index} out of range 0..${this.visibleTotal - 1}`);
    }
    if (hit.start !== index) throw new RangeError(`delete index ${index} is inside a character`);
    const op: DelOp = { t: 'del', id: hit.node.id };
    this.apply(op);
    return op;
  }

  /** The visible text. Cached per block, so repeated calls without edits are cheap. */
  text(): string {
    if (this.textCache === null) {
      // join() builds one flat string; repeated += would build a deep rope that V8 must
      // flatten later (100k characters: 2.5 ms with += vs 0.06 ms with join, bench-crdt.mjs).
      const parts: string[] = [];
      for (const b of this.blocks) {
        if (b.text === null) {
          const chars: string[] = [];
          for (const node of b.nodes) if (!node.deleted) chars.push(node.ch);
          b.text = chars.join('');
        }
        parts.push(b.text);
      }
      this.textCache = parts.join('');
    }
    return this.textCache;
  }

  /** Ids of visible characters in document order; index i is the i-th character of text(). */
  visibleIds(): Id[] {
    const out: Id[] = [];
    for (const b of this.blocks) for (const node of b.nodes) if (!node.deleted) out.push(node.id);
    return out;
  }

  /** The visible node covering UTF-16 offset `index` and the offset where it starts. */
  private locate(index: number): { node: Node; start: number } | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.visibleTotal) return undefined;
    let start = 0;
    for (const b of this.blocks) {
      if (index >= start + b.visible) {
        start += b.visible;
        continue;
      }
      for (const node of b.nodes) {
        if (node.deleted) continue;
        if (index < start + node.ch.length) return { node, start };
        start += node.ch.length;
      }
    }
    return undefined;
  }

  /** Id of the visible character covering UTF-16 offset `index`, or undefined. */
  visibleIdAt(index: number): Id | undefined {
    return this.locate(index)?.node.id;
  }

  /** The visible character (one code point) starting at UTF-16 offset `index`, or undefined. */
  visibleCharAt(index: number): string | undefined {
    const hit = this.locate(index);
    return hit && hit.start === index ? hit.node.ch : undefined;
  }

  /**
   * UTF-16 length of the visible text up to and including `id` in document order (the caret
   * offset just after it). Tombstones keep their position but add nothing. ROOT gives 0.
   * @throws CrdtError('UNKNOWN_ID') if the id has not been inserted.
   */
  visibleCountThrough(id: Id): number {
    if (isRoot(id)) return 0;
    const target = this.nodes.get(key(id));
    if (!target) throw new CrdtError('UNKNOWN_ID', `unknown id ${key(id)}`);
    let count = 0;
    for (const b of this.blocks) {
      if (b !== target.block) {
        count += b.visible;
        continue;
      }
      for (const node of b.nodes) {
        if (!node.deleted) count += node.ch.length;
        if (node === target) return count;
      }
    }
    return count;
  }

  /** Serializes the applied state (see RgaSnapshot). */
  toSnapshot(): RgaSnapshot {
    const clients: string[] = [];
    const index = new Map<string, number>();
    const nodes: RgaSnapshot['nodes'] = [];
    for (const b of this.blocks) {
      for (const node of b.nodes) {
        let ci = index.get(node.id.c);
        if (ci === undefined) {
          ci = clients.length;
          clients.push(node.id.c);
          index.set(node.id.c, ci);
        }
        nodes.push([ci, node.id.n, node.ch, node.deleted ? 1 : 0]);
      }
    }
    return { v: 1, clients, nodes };
  }

  /**
   * Rebuilds a replica from a snapshot. Order and ids are all that later inserts need (the
   * linear insertion rule compares ids along the order), so no parent pointers are stored.
   * @throws CrdtError('INVALID_OP') for a malformed snapshot.
   */
  static fromSnapshot(clientId: string, snapshot: RgaSnapshot, options: RgaOptions = {}): Rga {
    const bad = (why: string): never => {
      throw new CrdtError('INVALID_OP', `invalid snapshot: ${why}`);
    };
    if (typeof snapshot !== 'object' || snapshot === null || snapshot.v !== 1) bad('version');
    const { clients, nodes } = snapshot;
    if (!Array.isArray(clients) || !Array.isArray(nodes)) bad('shape');
    for (const c of clients) {
      if (typeof c !== 'string' || c === '') bad('client id');
    }
    const r = new Rga(clientId, options);
    const block = (): Block => ({ nodes: [], visible: 0, text: null });
    r.blocks.length = 0;
    let current = block();
    for (const entry of nodes) {
      if (!Array.isArray(entry) || entry.length !== 4) bad('node shape');
      const [ci, n, ch, deleted] = entry;
      const c = clients[ci];
      if (!Number.isInteger(ci) || c === undefined) bad('client index');
      if (!isCounter(n) || n < 1 || n > MAX_N) bad('counter');
      if (!isCharacter(ch)) bad('character');
      if (deleted !== 0 && deleted !== 1) bad('deleted flag');
      const id: Id = { c: c as string, n };
      const k = key(id);
      if (r.nodes.has(k)) bad(`duplicate id ${k}`);
      if (current.nodes.length >= BLOCK_SIZE) {
        r.blocks.push(current);
        current = block();
      }
      const node: Node = { id, ch, deleted: deleted === 1, block: current };
      current.nodes.push(node);
      r.nodes.set(k, node);
      if (!node.deleted) {
        current.visible += ch.length;
        r.visibleTotal += ch.length;
      }
      if (n > r.clockValue) r.clockValue = n;
    }
    r.blocks.push(current);
    r.textCache = null;
    return r;
  }

  /** Applies op if its dependency exists; never buffers. */
  private tryApply(op: Op): ApplyResult {
    if (op.t === 'del') {
      const target = this.nodes.get(key(op.id));
      if (!target) return 'pending';
      if (target.deleted) return 'duplicate';
      this.markDeleted(target);
      return 'applied';
    }

    const k = key(op.id);
    if (this.nodes.has(k)) return 'duplicate';
    let parent: Node | null = null;
    if (!isRoot(op.parent)) {
      const found = this.nodes.get(key(op.parent));
      if (!found) return 'pending';
      parent = found;
    }
    this.insertNode(op, parent);
    this.drain(k);
    return 'applied';
  }

  /** Applies buffered ops that were waiting for `readyKey`, until no more progress. */
  private drain(readyKey: string): void {
    const ready = [readyKey];
    while (ready.length > 0) {
      const dep = ready.pop() as string;
      const ops = this.waiting.get(dep);
      if (!ops) continue;
      this.waiting.delete(dep);
      for (const op of ops) {
        this.pendingKeys.delete(opKey(op));
        const target = this.nodes.get(dep) as Node;
        if (op.t === 'del') {
          if (!target.deleted) this.markDeleted(target);
          continue;
        }
        const k = key(op.id);
        if (this.nodes.has(k)) continue;
        this.insertNode(op, target);
        ready.push(k);
      }
    }
  }

  private markDeleted(node: Node): void {
    node.deleted = true;
    node.block.visible -= node.ch.length;
    node.block.text = null;
    this.visibleTotal -= node.ch.length;
    this.textCache = null;
  }

  /** Places a new node right after `parent` (null = ROOT), past every node with a higher id. */
  private insertNode(op: InsOp, parent: Node | null): void {
    let bi = 0;
    let i = 0;
    if (parent !== null) {
      bi = this.blocks.indexOf(parent.block);
      i = parent.block.nodes.indexOf(parent) + 1;
    }
    for (;;) {
      const b = this.blocks[bi] as Block;
      if (i >= b.nodes.length) {
        if (bi + 1 < this.blocks.length) {
          bi++;
          i = 0;
          continue;
        }
        break;
      }
      if (compare((b.nodes[i] as Node).id, op.id) > 0) {
        i++;
        continue;
      }
      break;
    }

    const block = this.blocks[bi] as Block;
    const node: Node = { id: op.id, ch: op.ch, deleted: false, block };
    block.nodes.splice(i, 0, node);
    block.visible += op.ch.length;
    block.text = null;
    this.nodes.set(key(op.id), node);
    this.visibleTotal += op.ch.length;
    this.textCache = null;
    if (op.id.n > this.clockValue) this.clockValue = op.id.n;
    if (block.nodes.length > 2 * BLOCK_SIZE) this.split(bi);
  }

  private split(bi: number): void {
    const block = this.blocks[bi] as Block;
    const moved = block.nodes.splice(BLOCK_SIZE);
    const next: Block = { nodes: moved, visible: 0, text: null };
    for (const node of moved) {
      node.block = next;
      if (!node.deleted) next.visible += node.ch.length;
    }
    block.visible -= next.visible;
    block.text = null;
    this.blocks.splice(bi + 1, 0, next);
  }
}
