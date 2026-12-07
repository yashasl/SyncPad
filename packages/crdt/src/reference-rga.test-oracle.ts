// TEST ORACLE ONLY: the original tree-walk RGA (v0.3), kept verbatim so tests can prove the
// optimized block-list implementation in rga.ts produces exactly the same documents.
// Excluded from the build (tsconfig.build.json).
/**
 * RGA (Replicated Growable Array) for plain text, stored as a tree.
 *
 * Every character is a node whose parent is the character it was typed after (or ROOT).
 * Siblings are ordered by id DESCENDING, and the document is the pre-order walk of the tree.
 * Because the tree shape and sibling order depend only on the set of ops (never on arrival
 * order), any two replicas that applied the same set of ops show the same text.
 *
 * This module is pure TypeScript: no Node or browser APIs.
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

interface Node {
  readonly id: Id;
  readonly ch: string;
  deleted: boolean;
  /** Sorted by id descending. */
  readonly children: Node[];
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
  // is strictly greater than its parent's.
  if (op.id.n <= op.parent.n) {
    throw new CrdtError('INVALID_OP', 'id.n must be greater than parent.n');
  }
  if (typeof op.ch !== 'string' || op.ch.length !== 1) {
    throw new CrdtError('INVALID_OP', 'ch must be exactly one UTF-16 code unit');
  }
}

export interface RgaOptions {
  /** Maximum number of buffered ops (default MAX_PENDING). */
  maxPending?: number;
}

export class TreeRga {
  readonly clientId: string;
  private clockValue = 0;
  private readonly root: Node = { id: ROOT, ch: '', deleted: true, children: [] };
  private readonly nodes = new Map<string, Node>([[key(ROOT), this.root]]);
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

  /** True if a character with this id has been inserted (ROOT always exists). */
  has(id: Id): boolean {
    return this.nodes.has(key(id));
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

  /** Inserts ch so that it becomes the visible character at `index`. */
  localInsert(index: number, ch: string): InsOp {
    const ids = this.visibleIds();
    if (!Number.isInteger(index) || index < 0 || index > ids.length) {
      throw new RangeError(`insert index ${index} out of range 0..${ids.length}`);
    }
    if (this.clockValue >= MAX_N) {
      throw new CrdtError('N_OUT_OF_RANGE', 'Lamport clock exhausted');
    }
    const parent = index === 0 ? ROOT : (ids[index - 1] as Id);
    const op: InsOp = { t: 'ins', id: { c: this.clientId, n: this.clockValue + 1 }, parent, ch };
    this.apply(op);
    return op;
  }

  /** Deletes the visible character at `index`. */
  localDelete(index: number): DelOp {
    const ids = this.visibleIds();
    if (!Number.isInteger(index) || index < 0 || index >= ids.length) {
      throw new RangeError(`delete index ${index} out of range 0..${ids.length - 1}`);
    }
    const op: DelOp = { t: 'del', id: ids[index] as Id };
    this.apply(op);
    return op;
  }

  text(): string {
    const out: string[] = [];
    this.walk((node) => {
      if (!node.deleted) out.push(node.ch);
      return true;
    });
    return out.join('');
  }

  /** Ids of visible characters in document order; index i is the i-th character of text(). */
  visibleIds(): Id[] {
    const out: Id[] = [];
    this.walk((node) => {
      if (!node.deleted) out.push(node.id);
      return true;
    });
    return out;
  }

  /**
   * Number of visible characters at or before `id` in walk order. Tombstones keep their
   * position but are not counted. ROOT gives 0. Used to restore a caret placed after `id`.
   * @throws CrdtError('UNKNOWN_ID') if the id has not been inserted.
   */
  visibleCountThrough(id: Id): number {
    if (isRoot(id)) return 0;
    const target = this.nodes.get(key(id));
    if (!target) throw new CrdtError('UNKNOWN_ID', `unknown id ${key(id)}`);
    let count = 0;
    this.walk((node) => {
      if (!node.deleted) count++;
      return node !== target;
    });
    return count;
  }

  /** Applies op if its dependency exists; never buffers. */
  private tryApply(op: Op): ApplyResult {
    if (op.t === 'del') {
      const target = this.nodes.get(key(op.id));
      if (!target) return 'pending';
      if (target.deleted) return 'duplicate';
      target.deleted = true;
      return 'applied';
    }

    const k = key(op.id);
    if (this.nodes.has(k)) return 'duplicate';
    const parent = this.nodes.get(key(op.parent));
    if (!parent) return 'pending';

    const node: Node = { id: op.id, ch: op.ch, deleted: false, children: [] };
    insertSorted(parent.children, node);
    this.nodes.set(k, node);
    if (op.id.n > this.clockValue) this.clockValue = op.id.n;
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
        if (op.t === 'del') {
          const target = this.nodes.get(dep) as Node;
          target.deleted = true;
          continue;
        }
        const k = key(op.id);
        if (this.nodes.has(k)) continue;
        const node: Node = { id: op.id, ch: op.ch, deleted: false, children: [] };
        insertSorted((this.nodes.get(dep) as Node).children, node);
        this.nodes.set(k, node);
        if (op.id.n > this.clockValue) this.clockValue = op.id.n;
        ready.push(k);
      }
    }
  }

  /** Iterative pre-order walk from ROOT (excluded). Stops when visit returns false. */
  private walk(visit: (node: Node) => boolean): void {
    const stack: Node[] = [];
    pushChildren(stack, this.root);
    while (stack.length > 0) {
      const node = stack.pop() as Node;
      if (!visit(node)) return;
      pushChildren(stack, node);
    }
  }
}

/** Pushes children so the highest id is popped first. */
function pushChildren(stack: Node[], node: Node): void {
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i] as Node);
}

/** Inserts into a list kept in descending id order (binary search). */
function insertSorted(children: Node[], node: Node): void {
  let lo = 0;
  let hi = children.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare((children[mid] as Node).id, node.id) > 0) lo = mid + 1;
    else hi = mid;
  }
  children.splice(lo, 0, node);
}
