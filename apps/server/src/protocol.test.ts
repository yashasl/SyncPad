import { MAX_N } from '@syncpad/crdt';
import { describe, expect, it } from 'vitest';
import { ProtocolError, isUuid, parseClientMessage } from './protocol.js';

const CLIENT = '6f1c1f5e-8f55-4b7a-9d55-0f6f3c2f9a10';
const ins = { t: 'ins', id: { c: CLIENT, n: 2 }, parent: { c: '', n: 0 }, ch: 'x' };

function codeOf(raw: string): string {
  try {
    parseClientMessage(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(ProtocolError);
    return (err as ProtocolError).code;
  }
  return 'accepted';
}

const op = (o: unknown): string => JSON.stringify({ type: 'op', op: o });

describe('parseClientMessage', () => {
  it('accepts hello, ins (ROOT and char parent) and del', () => {
    expect(
      parseClientMessage(JSON.stringify({ type: 'hello', clientId: CLIENT, since: 0 })),
    ).toEqual({ type: 'hello', clientId: CLIENT, since: 0 });
    expect(parseClientMessage(op(ins))).toEqual({ type: 'op', op: ins });
    const child = { ...ins, id: { c: CLIENT, n: 3 }, parent: { c: 'other', n: 2 } };
    expect(parseClientMessage(op(child))).toEqual({ type: 'op', op: child });
    expect(parseClientMessage(op({ t: 'del', id: { c: 'other', n: 2 } }))).toEqual({
      type: 'op',
      op: { t: 'del', id: { c: 'other', n: 2 } },
    });
  });

  it('accepts one emoji (a surrogate pair) as a single character', () => {
    expect(codeOf(op({ ...ins, ch: '😀' }))).toBe('accepted');
    expect(codeOf(op({ ...ins, ch: 'é' }))).toBe('accepted');
  });

  it.each([
    ['a lone high surrogate', '\ud83d'],
    ['a lone low surrogate', '\ude00'],
    ['a reversed pair', '\ude00\ud83d'],
    ['two characters', 'ab'],
    ['two emoji', '😀😀'],
  ])('rejects %s as ch (since v0.4)', (_name, ch) => {
    expect(codeOf(op({ ...ins, ch }))).toBe('BAD_MESSAGE');
  });

  it('rejects malformed JSON', () => {
    expect(codeOf('{not json')).toBe('BAD_JSON');
    expect(codeOf('')).toBe('BAD_JSON');
  });

  it.each([
    ['null', 'null'],
    ['array', '[]'],
    ['unknown type', JSON.stringify({ type: 'nope' })],
    ['hello extra key', JSON.stringify({ type: 'hello', clientId: CLIENT, since: 0, x: 1 })],
    ['hello non-uuid', JSON.stringify({ type: 'hello', clientId: 'abc', since: 0 })],
    ['hello negative since', JSON.stringify({ type: 'hello', clientId: CLIENT, since: -1 })],
    ['hello float since', JSON.stringify({ type: 'hello', clientId: CLIENT, since: 1.5 })],
    ['op extra key', JSON.stringify({ type: 'op', op: ins, extra: true })],
    ['ins extra key', op({ ...ins, color: 'red' })],
    ['ins missing ch', op({ t: 'ins', id: ins.id, parent: ins.parent })],
    ['id extra key', op({ ...ins, id: { c: CLIENT, n: 2, z: 1 } })],
    ['n = 0', op({ ...ins, id: { c: CLIENT, n: 0 } })],
    ['n = MAX_N + 1', op({ ...ins, id: { c: CLIENT, n: MAX_N + 1 } })],
    ['n = 2^53', op({ ...ins, id: { c: CLIENT, n: 2 ** 53 } })],
    ['n float', op({ ...ins, id: { c: CLIENT, n: 1.5 } })],
    ['n string', op({ ...ins, id: { c: CLIENT, n: '2' } })],
    ['empty client', op({ ...ins, id: { c: '', n: 2 } })],
    ['client too long', op({ ...ins, id: { c: 'x'.repeat(65), n: 2 } })],
    ['ch two units', op({ ...ins, ch: 'ab' })],
    ['ch empty', op({ ...ins, ch: '' })],
    ['ch number', op({ ...ins, ch: 7 })],
    ['parent fake root', op({ ...ins, parent: { c: 'x', n: 0 } })],
    ['parent not before child', op({ ...ins, parent: { c: 'p', n: 2 } })],
    ['del extra key', op({ t: 'del', id: { c: 'a', n: 1 }, ch: 'x' })],
    ['del of root', op({ t: 'del', id: { c: '', n: 0 } })],
    ['unknown op type', op({ t: 'mov', id: { c: 'a', n: 1 } })],
  ])('rejects %s', (_name, raw) => {
    expect(codeOf(raw)).toBe('BAD_MESSAGE');
  });

  it('accepts the largest allowed counter', () => {
    expect(codeOf(op({ ...ins, id: { c: CLIENT, n: MAX_N } }))).toBe('accepted');
  });
});

describe('isUuid', () => {
  it('accepts UUIDs only', () => {
    expect(isUuid(CLIENT)).toBe(true);
    expect(isUuid(CLIENT.toUpperCase())).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(`${CLIENT}'; DROP TABLE documents; --`)).toBe(false);
    expect(isUuid(null)).toBe(false);
  });
});
