import { describe, expect, it } from 'vitest';
import { MAX_PENDING, Rga, type Op } from './index.js';

/** mulberry32: small, fast, deterministic 32-bit PRNG. */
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
 * Seeds come from CRDT_SEEDS (comma separated) so the gate can run extra seeds, e.g.
 * `CRDT_SEEDS=7,8,9 npm test -w @syncpad/crdt`. Defaults are fixed so CI is reproducible.
 */
const SEEDS = (process.env.CRDT_SEEDS ?? '1,42,1337,20261206,987654321')
  .split(',')
  .map((s) => Number.parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n));

const ROUNDS = 600;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz \n';

interface Stats {
  ops: number;
  deliveries: number;
  duplicates: number;
  maxPending: number;
}

/**
 * Each round, every replica may make a local edit (broadcast to everyone else's inbox), and
 * then random messages are delivered from random inboxes in random order, sometimes twice.
 * Messages that are never picked stay buffered until the final drain.
 */
function simulate(seed: number, replicaCount: number): { replicas: Rga[]; stats: Stats } {
  const rand = prng(seed);
  const pick = (n: number): number => Math.floor(rand() * n);
  const replicas = Array.from({ length: replicaCount }, (_, i) => new Rga(`client-${i}`));
  const inboxes: Op[][] = replicas.map(() => []);
  const stats: Stats = { ops: 0, deliveries: 0, duplicates: 0, maxPending: 0 };

  const deliver = (to: number, index: number, duplicate: boolean): void => {
    const inbox = inboxes[to] as Op[];
    const op = inbox[index] as Op;
    if (!duplicate) inbox.splice(index, 1);
    else stats.duplicates++;
    (replicas[to] as Rga).apply(op);
    stats.deliveries++;
    stats.maxPending = Math.max(stats.maxPending, (replicas[to] as Rga).pendingCount);
  };

  for (let round = 0; round < ROUNDS; round++) {
    replicas.forEach((r, i) => {
      if (rand() < 0.6) {
        const len = r.text().length;
        const op =
          len > 0 && rand() < 0.35
            ? r.localDelete(pick(len))
            : r.localInsert(pick(len + 1), ALPHABET[pick(ALPHABET.length)] as string);
        stats.ops++;
        inboxes.forEach((inbox, j) => {
          if (j !== i) inbox.push(op);
        });
      }
    });
    const deliveries = pick(replicaCount * 2);
    for (let d = 0; d < deliveries; d++) {
      const to = pick(replicaCount);
      const inbox = inboxes[to] as Op[];
      if (inbox.length === 0) continue;
      deliver(to, pick(inbox.length), rand() < 0.1);
    }
  }

  // Final drain: everything still buffered, in random order, with some duplicates.
  for (let to = 0; to < replicaCount; to++) {
    while ((inboxes[to] as Op[]).length > 0) {
      deliver(to, pick((inboxes[to] as Op[]).length), rand() < 0.05);
    }
  }
  return { replicas, stats };
}

describe('randomized convergence', () => {
  it('has seeds to run', () => {
    expect(SEEDS.length).toBeGreaterThan(0);
  });

  for (const replicaCount of [3, 5]) {
    for (const seed of SEEDS) {
      it(`${replicaCount} replicas converge (seed ${seed}, ${ROUNDS} rounds)`, () => {
        try {
          const { replicas, stats } = simulate(seed, replicaCount);
          const first = (replicas[0] as Rga).text();
          for (const r of replicas) {
            expect(r.text()).toBe(first);
            expect(r.pendingCount).toBe(0);
            expect(r.visibleIds()).toHaveLength(first.length);
          }
          // The run must actually exercise the interesting paths.
          expect(stats.ops).toBeGreaterThan(ROUNDS);
          expect(stats.duplicates).toBeGreaterThan(0);
          expect(stats.maxPending).toBeGreaterThan(0);
          expect(stats.maxPending).toBeLessThan(MAX_PENDING);
        } catch (err) {
          console.error(`convergence failure: replicas=${replicaCount} seed=${seed}`);
          throw err;
        }
      });
    }
  }
});
