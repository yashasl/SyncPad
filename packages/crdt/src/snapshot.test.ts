import { describe, expect, it } from 'vitest';
import { CrdtError, Rga, type Op, type RgaSnapshot } from './index.js';
import { TreeRga } from './reference-rga.test-oracle.js';

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Concurrent edits from several writers who only sometimes see each other's ops. */
function edits(writers: Rga[], rand: () => number, steps: number, shared: Op[]): Op[] {
  const out: Op[] = [];
  const pick = (n: number) => Math.floor(rand() * n);
  for (let s = 0; s < steps; s++) {
    const w = writers[pick(writers.length)] as Rga;
    const len = w.visibleLength;
    const op =
      len > 0 && rand() < 0.3
        ? w.localDelete(pick(len))
        : w.localInsert(pick(len + 1), 'abcdefghij'[pick(10)] as string);
    out.push(op);
    shared.push(op);
    if (rand() < 0.2) for (const o of shared) w.apply(o);
  }
  return out;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}

describe('snapshots', () => {
  for (const seed of [5, 17, 2026]) {
    it(`a replica loaded from a snapshot keeps converging (seed ${seed})`, () => {
      const rand = prng(seed);
      const writers = ['w0', 'w1', 'w2'].map((c) => new Rga(c));
      const shared: Op[] = [];
      const first = edits(writers, rand, 800, shared);

      const original = new Rga('reader');
      for (const op of shuffle(first, rand)) original.apply(op);
      expect(original.pendingCount).toBe(0);

      // Through JSON, like the server sends it.
      const snap = JSON.parse(JSON.stringify(original.toSnapshot())) as RgaSnapshot;
      const loaded = Rga.fromSnapshot('reader2', snap);
      expect(loaded.text()).toBe(original.text());
      expect(loaded.visibleIds()).toEqual(original.visibleIds());
      expect(loaded.clock).toBe(original.clock);
      expect(loaded.visibleLength).toBe(original.visibleLength);
      for (const op of first) {
        if (op.t === 'ins') {
          expect(loaded.visibleCountThrough(op.id)).toBe(original.visibleCountThrough(op.id));
        }
      }

      // More concurrent edits arrive afterwards, in a different order for each replica.
      const second = edits(writers, rand, 800, shared);
      for (const op of shuffle(second, rand)) original.apply(op);
      for (const op of shuffle(second, rand)) loaded.apply(op);
      const oracle = new TreeRga('oracle');
      for (const op of shuffle([...first, ...second], rand)) oracle.apply(op);
      expect(loaded.text()).toBe(original.text());
      expect(loaded.text()).toBe(oracle.text());
      expect(loaded.pendingCount).toBe(0);

      // Local edits on the loaded replica get counters above everything it has seen.
      const op = loaded.localInsert(0, 'Z');
      expect(op.id.n).toBe(loaded.clock);
      expect(op.id.n).toBeGreaterThan(Math.max(...[...first, ...second].map((o) => o.id.n)));
    });
  }

  it('keeps tombstones and emoji, and is compact', () => {
    const r = new Rga('a');
    r.localInsert(0, 'x');
    r.localInsert(1, '😀');
    r.localInsert(3, 'y');
    r.localDelete(0);
    const snap = r.toSnapshot();
    expect(snap).toEqual({
      v: 1,
      clients: ['a'],
      nodes: [
        [0, 1, 'x', 1],
        [0, 2, '😀', 0],
        [0, 3, 'y', 0],
      ],
    });
    const back = Rga.fromSnapshot('b', snap);
    expect(back.text()).toBe('😀y');
    expect(back.visibleLength).toBe(3);
  });

  it('handles an empty document', () => {
    const back = Rga.fromSnapshot('b', new Rga('a').toSnapshot());
    expect(back.text()).toBe('');
    expect(back.localInsert(0, 'q').id).toEqual({ c: 'b', n: 1 });
  });

  it.each<[string, unknown]>([
    ['a wrong version', { v: 2, clients: [], nodes: [] }],
    ['missing arrays', { v: 1 }],
    ['an empty client id', { v: 1, clients: [''], nodes: [] }],
    ['a bad client index', { v: 1, clients: ['a'], nodes: [[1, 1, 'x', 0]] }],
    ['a zero counter', { v: 1, clients: ['a'], nodes: [[0, 0, 'x', 0]] }],
    ['two characters', { v: 1, clients: ['a'], nodes: [[0, 1, 'xy', 0]] }],
    ['a bad deleted flag', { v: 1, clients: ['a'], nodes: [[0, 1, 'x', 2]] }],
    [
      'a duplicate id',
      {
        v: 1,
        clients: ['a'],
        nodes: [
          [0, 1, 'x', 0],
          [0, 1, 'y', 0],
        ],
      },
    ],
  ])('rejects a snapshot with %s', (_name, snap) => {
    expect(() => Rga.fromSnapshot('b', snap as RgaSnapshot)).toThrow(CrdtError);
  });
});
