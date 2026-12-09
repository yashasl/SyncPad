import { describe, expect, it } from 'vitest';
import { CrdtError, ROOT, Rga } from './index.js';

describe('insertAfter / deleteById / charOf', () => {
  it('re-inserting after a tombstone puts the character back where it was', () => {
    const a = new Rga('a');
    const b = new Rga('b');
    const ops = [...'hello'].map((ch, i) => a.localInsert(i, ch));
    ops.forEach((o) => b.apply(o));
    const e = ops[1]!.id; // "e"
    const del = a.deleteById(e);
    expect(del).toEqual({ t: 'del', id: e });
    expect(a.text()).toBe('hllo');
    // Meanwhile b types right after "h" (before the deleted "e").
    const x = b.localInsert(1, 'X');
    const back = a.insertAfter(e, a.charOf(e) as string);
    b.apply(del as never);
    b.apply(back);
    a.apply(x);
    expect(a.text()).toBe(b.text());
    expect(a.text()).toBe('hXello');
  });

  it('deleteById ignores unknown or already deleted characters', () => {
    const r = new Rga('a');
    const op = r.localInsert(0, 'x');
    expect(r.deleteById({ c: 'nobody', n: 3 })).toBeNull();
    expect(r.deleteById(op.id)).not.toBeNull();
    expect(r.deleteById(op.id)).toBeNull();
    expect(r.charOf(op.id)).toBe('x');
    expect(r.charOf({ c: 'nobody', n: 3 })).toBeUndefined();
  });

  it('insertAfter ROOT goes to the start; unknown anchors are rejected', () => {
    const r = new Rga('a');
    r.localInsert(0, 'b');
    r.insertAfter(ROOT, 'a');
    expect(r.text()).toBe('ab');
    expect(() => r.insertAfter({ c: 'nobody', n: 1 }, 'x')).toThrow(CrdtError);
  });
});
