import { MAX_N, isCharacter, type Id, type Op } from '@syncpad/crdt';

export type ClientMessage =
  | { type: 'hello'; clientId: string; since: number }
  | { type: 'op'; op: Op }
  /** Caret/selection as the ids of the characters just before start and end (ROOT = start). */
  | { type: 'cursor'; start: Id; end: Id };

export type ErrorCode =
  | 'BAD_JSON'
  | 'BAD_MESSAGE'
  | 'BAD_DOC'
  | 'HELLO_REQUIRED'
  | 'HELLO_TIMEOUT'
  | 'FORGED_ID'
  | 'UNKNOWN_PARENT'
  | 'RATE_LIMITED'
  | 'DOC_FULL'
  | 'TOO_MANY_DOCS'
  | 'FORBIDDEN'
  | 'DOC_DELETED'
  | 'SERVER_ERROR';

export class ProtocolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export const MAX_CLIENT_ID_LENGTH = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: unknown): s is string {
  return typeof s === 'string' && UUID_RE.test(s);
}

type Obj = Record<string, unknown>;

function bad(message: string): never {
  throw new ProtocolError('BAD_MESSAGE', message);
}

/** Exact-shape check: a plain object with exactly these keys. */
function shape(v: unknown, keys: readonly string[], what: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad(`${what} must be an object`);
  const actual = Object.keys(v);
  if (actual.length !== keys.length || !keys.every((k) => Object.hasOwn(v, k))) {
    bad(`${what} must have exactly the keys ${keys.join(', ')}`);
  }
  return v as Obj;
}

function charId(v: unknown, what: string): Id {
  const o = shape(v, ['c', 'n'], what);
  const { c, n } = o;
  if (typeof c !== 'string' || c.length < 1 || c.length > MAX_CLIENT_ID_LENGTH) {
    bad(`${what}.c must be a string of 1-${MAX_CLIENT_ID_LENGTH} characters`);
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_N) {
    bad(`${what}.n must be an integer between 1 and ${MAX_N}`);
  }
  return { c, n };
}

/** ROOT or a character id (exact shape). Throws ProtocolError('BAD_MESSAGE'). */
export function anchorId(v: unknown, what: string): Id {
  const o = shape(v, ['c', 'n'], what);
  if (o.c === '' && o.n === 0) return { c: '', n: 0 };
  return charId(o, what);
}

function parentId(v: unknown): Id {
  return anchorId(v, 'op.parent');
}

const isSurrogate = (u: number) => u >= 0xd800 && u <= 0xdfff;

/**
 * Validates an op's exact shape. `ch` must be exactly one Unicode code point: one UTF-16 code
 * unit that is not a surrogate, or a complete surrogate pair (e.g. an emoji). Lone surrogates
 * are rejected (since v0.4); the CRDT still reads them in documents written before that.
 */
export function parseOp(v: unknown): Op {
  if (typeof v === 'object' && v !== null && (v as Obj).t === 'del') {
    const o = shape(v, ['t', 'id'], 'op');
    return { t: 'del', id: charId(o.id, 'op.id') };
  }
  const o = shape(v, ['t', 'id', 'parent', 'ch'], 'op');
  if (o.t !== 'ins') bad('op.t must be "ins" or "del"');
  const id = charId(o.id, 'op.id');
  const parent = parentId(o.parent);
  if (id.n <= parent.n) bad('op.id.n must be greater than op.parent.n');
  if (!isCharacter(o.ch) || (o.ch.length === 1 && isSurrogate(o.ch.charCodeAt(0)))) {
    bad('op.ch must be exactly one character (a code point, not a lone surrogate)');
  }
  return { t: 'ins', id, parent, ch: o.ch };
}

/** Parses one text frame. Throws ProtocolError for malformed JSON or shapes. */
export function parseClientMessage(raw: string): ClientMessage {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new ProtocolError('BAD_JSON', 'message is not valid JSON');
  }
  if (typeof v !== 'object' || v === null) bad('message must be an object');
  const type = (v as Obj).type;
  if (type === 'hello') {
    const o = shape(v, ['type', 'clientId', 'since'], 'hello');
    if (!isUuid(o.clientId)) bad('hello.clientId must be a UUID');
    const since = o.since;
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) {
      bad('hello.since must be a non-negative integer');
    }
    return { type: 'hello', clientId: o.clientId, since };
  }
  if (type === 'op') {
    const o = shape(v, ['type', 'op'], 'message');
    return { type: 'op', op: parseOp(o.op) };
  }
  if (type === 'cursor') {
    const o = shape(v, ['type', 'start', 'end'], 'cursor');
    return {
      type: 'cursor',
      start: anchorId(o.start, 'cursor.start'),
      end: anchorId(o.end, 'cursor.end'),
    };
  }
  bad('message.type must be "hello", "op" or "cursor"');
}
