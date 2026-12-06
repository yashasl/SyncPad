import { describe, expect, it } from 'vitest';
import { CrdtError, MAX_N, ROOT, Rga, compare, key, opKey, type InsOp, type Op } from './index.js';

const ins = (c: string, n: number, parent: { c: string; n: number }, ch: string): InsOp => ({
  t: 'ins',
  id: { c, n },
  parent,
  ch,
});

function typeText(rga: Rga, at: number, s: string): Op[] {
  return [...s].map((ch, i) => rga.localInsert(at + i, ch));
}

function expectCrdtError(fn: () => unknown, code: CrdtError['code']): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CrdtError);
    expect((err as CrdtError).code).toBe(code);
    return;
  }
  expect.fail(`expected CrdtError ${code}`);
}

describe('ids', () => {
  it('formats keys and op keys', () => {
    expect(key({ c: 'a', n: 3 })).toBe('a:3');
    expect(key(ROOT)).toBe(':0');
    expect(opKey({ t: 'del', id: { c: 'a', n: 3 } })).toBe('del:a:3');
    expect(opKey(ins('a', 3, ROOT, 'x'))).toBe('ins:a:3');
  });

  it('compares by counter first, then client id', () => {
    expect(compare({ c: 'z', n: 1 }, { c: 'a', n: 2 })).toBe(-1);
    expect(compare({ c: 'b', n: 2 }, { c: 'a', n: 2 })).toBe(1);
    expect(compare({ c: 'a', n: 2 }, { c: 'a', n: 2 })).toBe(0);
  });
});

describe('local editing', () => {
  it('types, inserts in the middle and deletes', () => {
    const r = new Rga('a');
    typeText(r, 0, 'hello');
    expect(r.text()).toBe('hello');
    r.localInsert(0, '>');
    r.localInsert(3, '-');
    expect(r.text()).toBe('>he-llo');
    r.localDelete(0);
    r.localDelete(5);
    expect(r.text()).toBe('he-ll');
    expect(r.visibleIds()).toHaveLength(5);
  });

  it('uses ++clock for local inserts', () => {
    const r = new Rga('a');
    const [o1, o2] = typeText(r, 0, 'ab');
    expect(o1?.id).toEqual({ c: 'a', n: 1 });
    expect(o2?.id).toEqual({ c: 'a', n: 2 });
    expect(r.clock).toBe(2);
  });

  it('rejects out-of-range indexes', () => {
    const r = new Rga('a');
    expect(() => r.localInsert(1, 'x')).toThrow(RangeError);
    expect(() => r.localDelete(0)).toThrow(RangeError);
  });

  it('handles a long sequential chain without recursion', () => {
    const r = new Rga('a');
    const text = 'x'.repeat(50_000);
    let parent = ROOT;
    for (let n = 1; n <= text.length; n++) {
      const op = ins('a', n, parent, 'x');
      r.apply(op);
      parent = op.id;
    }
    expect(r.text()).toBe(text);
  });
});

describe('remote ops', () => {
  it('worked example: concurrent inserts after the same parent put the higher id first', () => {
    // Both replicas share "A" (a:1). Client "a" types "B" after it, client "b" types "C".
    const a = new Rga('a');
    const b = new Rga('b');
    const base = a.localInsert(0, 'A');
    b.apply(base);
    const fromA = a.localInsert(1, 'B'); // id a:2
    const fromB = b.localInsert(1, 'C'); // id b:2
    a.apply(fromB);
    b.apply(fromA);
    // Same counter 2, "b" > "a", so b:2 ("C") sorts first.
    expect(a.text()).toBe('ACB');
    expect(b.text()).toBe('ACB');
  });

  it('a higher counter wins over a higher client id', () => {
    const r = new Rga('r');
    r.apply(ins('z', 1, ROOT, 'z'));
    r.apply(ins('a', 2, ROOT, 'a'));
    expect(r.text()).toBe('az');
  });

  it('moves the Lamport clock forward on remote inserts', () => {
    const r = new Rga('a');
    r.apply(ins('b', 41, ROOT, 'x'));
    expect(r.clock).toBe(41);
    expect(r.localInsert(1, 'y').id).toEqual({ c: 'a', n: 42 });
    r.apply(ins('c', 5, ROOT, 'z'));
    expect(r.clock).toBe(42);
  });

  it('ignores duplicate inserts and deletes', () => {
    const r = new Rga('r');
    const op = ins('a', 1, ROOT, 'x');
    expect(r.apply(op)).toBe('applied');
    expect(r.apply(op)).toBe('duplicate');
    expect(r.apply({ ...op, ch: 'y' })).toBe('duplicate');
    expect(r.apply({ t: 'del', id: op.id })).toBe('applied');
    expect(r.apply({ t: 'del', id: op.id })).toBe('duplicate');
    expect(r.text()).toBe('');
  });

  it('buffers a child that arrives before its parent', () => {
    const r = new Rga('r');
    const parent = ins('a', 1, ROOT, 'a');
    const child = ins('a', 2, parent.id, 'b');
    const grandchild = ins('a', 3, child.id, 'c');
    expect(r.apply(grandchild)).toBe('pending');
    expect(r.apply(child)).toBe('pending');
    expect(r.apply(child)).toBe('duplicate');
    expect(r.pendingCount).toBe(2);
    expect(r.text()).toBe('');
    expect(r.apply(parent)).toBe('applied');
    expect(r.text()).toBe('abc');
    expect(r.pendingCount).toBe(0);
    expect(r.clock).toBe(3);
  });

  it('buffers a delete that arrives before its insert', () => {
    const r = new Rga('r');
    const op = ins('a', 1, ROOT, 'x');
    expect(r.apply({ t: 'del', id: op.id })).toBe('pending');
    expect(r.pendingCount).toBe(1);
    expect(r.apply(op)).toBe('applied');
    expect(r.text()).toBe('');
    expect(r.pendingCount).toBe(0);
  });
});

describe('tombstones', () => {
  it('keeps deleted characters as anchors for later inserts', () => {
    const a = new Rga('a');
    const b = new Rga('b');
    const ops = typeText(a, 0, 'abc');
    ops.forEach((o) => b.apply(o));
    // a deletes "b" while b concurrently types "X" right after "b".
    const del = a.localDelete(1);
    const x = b.localInsert(2, 'X');
    a.apply(x);
    b.apply(del);
    expect(a.text()).toBe('aXc');
    expect(b.text()).toBe('aXc');
    expect(a.has(del.id)).toBe(true);
  });

  it('does not count tombstones as visible', () => {
    const r = new Rga('a');
    typeText(r, 0, 'abc');
    r.localDelete(1);
    expect(r.text()).toBe('ac');
    expect(r.visibleIds().map(key)).toEqual(['a:1', 'a:3']);
  });
});

describe('validation', () => {
  it('rejects counters above MAX_N or below 1', () => {
    const r = new Rga('r');
    expectCrdtError(() => r.apply(ins('a', 2 ** 53, ROOT, 'x')), 'N_OUT_OF_RANGE');
    expectCrdtError(() => r.apply(ins('a', MAX_N + 1, ROOT, 'x')), 'N_OUT_OF_RANGE');
    expectCrdtError(() => r.apply(ins('a', 0, ROOT, 'x')), 'N_OUT_OF_RANGE');
    expectCrdtError(() => r.apply({ t: 'del', id: { c: 'a', n: 2 ** 53 } }), 'N_OUT_OF_RANGE');
    expectCrdtError(() => r.apply(ins('a', 5, { c: 'b', n: MAX_N + 1 }, 'x')), 'N_OUT_OF_RANGE');
    expect(r.apply(ins('a', MAX_N, ROOT, 'x'))).toBe('applied');
    expect(r.clock).toBe(MAX_N);
  });

  it('refuses to create a local op once the clock reaches MAX_N', () => {
    const r = new Rga('r');
    r.apply(ins('a', MAX_N, ROOT, 'x'));
    expectCrdtError(() => r.localInsert(0, 'y'), 'N_OUT_OF_RANGE');
  });

  it('rejects malformed ops', () => {
    const r = new Rga('r');
    expectCrdtError(() => r.apply(ins('a', 1, ROOT, 'xy')), 'INVALID_OP');
    expectCrdtError(() => r.apply(ins('a', 1, ROOT, '')), 'INVALID_OP');
    expectCrdtError(() => r.apply(ins('', 1, ROOT, 'x')), 'INVALID_OP');
    expectCrdtError(() => r.apply(ins('a', 1.5, ROOT, 'x')), 'INVALID_OP');
    expectCrdtError(() => r.apply(ins('a', 3, { c: 'b', n: 3 }, 'x')), 'INVALID_OP');
    expectCrdtError(() => r.apply({ t: 'del', id: ROOT }), 'N_OUT_OF_RANGE');
    expectCrdtError(() => r.apply({ t: 'mov' } as unknown as Op), 'INVALID_OP');
    expect(() => new Rga('')).toThrow(CrdtError);
  });
});

describe('pending buffer limit', () => {
  it('throws PENDING_FULL instead of growing past the cap', () => {
    const r = new Rga('r', { maxPending: 3 });
    for (let n = 2; n <= 4; n++) r.apply(ins('a', n, { c: 'missing', n: 1 }, 'x'));
    expect(r.pendingCount).toBe(3);
    expectCrdtError(() => r.apply(ins('a', 5, { c: 'missing', n: 1 }, 'x')), 'PENDING_FULL');
    expect(r.pendingCount).toBe(3);
    // A duplicate of a buffered op is not counted again.
    expect(r.apply(ins('a', 2, { c: 'missing', n: 1 }, 'x'))).toBe('duplicate');
    r.apply(ins('missing', 1, ROOT, 'm'));
    expect(r.pendingCount).toBe(0);
    expect(r.text()).toBe('mxxx');
  });
});
