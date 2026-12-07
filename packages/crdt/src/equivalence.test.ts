import { describe, expect, it } from 'vitest';
import { Rga, type Id, type Op } from './index.js';
import { TreeRga } from './reference-rga.test-oracle.js';

/** mulberry32: small deterministic PRNG. */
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

/**
 * Produces a realistic concurrent op stream: several writers edit their own replicas and only
 * sometimes see each other's ops, so the stream has concurrent inserts at the same place,
 * late ops with low counters, deletes of other people's text and long typing runs.
 */
function opStream(seed: number, writers: number, steps: number): Op[] {
  const rand = prng(seed);
  const pick = (n: number) => Math.floor(rand() * n);
  const reps = Array.from({ length: writers }, (_, i) => new TreeRga(`w${i}`));
  const all: Op[] = [];
  for (let s = 0; s < steps; s++) {
    const w = pick(writers);
    const r = reps[w] as TreeRga;
    const len = r.text().length;
    const burst = 1 + pick(rand() < 0.2 ? 40 : 4); // sometimes a long typing run
    let at = pick(len + 1);
    for (let k = 0; k < burst; k++) {
      const cur = r.text().length;
      const op =
        cur > 0 && rand() < 0.3
          ? r.localDelete(Math.min(at, cur - 1))
          : r.localInsert(Math.min(at++, cur), 'abcdefghijklmnopqrstuvwxyz'[pick(26)] as string);
      all.push(op);
    }
    // Occasionally sync this writer with everything produced so far.
    if (rand() < 0.3) for (const op of all) r.apply(op);
  }
  return all;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}

describe('block-list Rga matches the tree RGA exactly', () => {
  for (const seed of [1, 7, 42, 2024, 99991]) {
    it(`same text, ids and caret positions for a shuffled concurrent stream (seed ${seed})`, () => {
      const ops = opStream(seed, 4, 400);
      const fast = new Rga('reader');
      const tree = new TreeRga('reader');
      const rand = prng(seed ^ 0xabcdef);
      let checks = 0;
      for (const op of shuffle(ops, rand)) {
        expect(fast.apply(op)).toBe(tree.apply(op));
        if (rand() < 0.05) {
          expect(fast.text()).toBe(tree.text());
          checks++;
        }
      }
      expect(fast.text()).toBe(tree.text());
      expect(fast.visibleLength).toBe(tree.text().length);
      expect(fast.pendingCount).toBe(0);
      const ids = tree.visibleIds();
      expect(fast.visibleIds()).toEqual(ids);
      ids.forEach((id, i) => expect(fast.visibleIdAt(i)).toEqual(id));
      // Caret positions after every inserted character, including deleted ones.
      for (const op of ops) {
        if (op.t === 'ins')
          expect(fast.visibleCountThrough(op.id)).toBe(tree.visibleCountThrough(op.id));
      }
      expect(ops.length).toBeGreaterThan(1500); // large enough to split blocks many times
      expect(checks).toBeGreaterThan(10);
    });
  }

  it('handles a long sequential document and local edits in the middle', () => {
    const fast = new Rga('a');
    const tree = new TreeRga('a');
    for (let i = 0; i < 3000; i++) {
      const op = fast.localInsert(i, String.fromCharCode(97 + (i % 26)));
      tree.apply(op);
    }
    for (let i = 0; i < 200; i++) {
      const mid = Math.floor(fast.visibleLength / 2);
      const op = i % 3 === 0 ? fast.localDelete(mid) : fast.localInsert(mid, 'X');
      tree.apply(op);
    }
    expect(fast.text()).toBe(tree.text());
    expect(fast.visibleIdAt(fast.visibleLength)).toBeUndefined();
    expect(fast.visibleIdAt(-1)).toBeUndefined();
    const ids: Id[] = tree.visibleIds();
    expect(fast.visibleIdAt(ids.length - 1)).toEqual(ids.at(-1));
  });
});
