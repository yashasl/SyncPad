import { describe, expect, it } from 'vitest';
import { ConnectionCounter, SlidingWindowCounter, TokenBucket } from './limits.js';

describe('TokenBucket', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let now = 0;
    const bucket = new TokenBucket(10, 3, () => now);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    now += 100; // 10/s -> one token per 100 ms
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
    now += 10_000; // refill is capped at the burst size
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });
});

describe('SlidingWindowCounter', () => {
  it('limits events per key inside the window', () => {
    let now = 0;
    const c = new SlidingWindowCounter(2, 1000, () => now);
    c.record('ip');
    c.record('ip');
    expect(c.allowed('ip')).toBe(false);
    expect(c.allowed('other')).toBe(true);
    now = 1001;
    expect(c.allowed('ip')).toBe(true);
    c.prune();
  });
});

describe('ConnectionCounter', () => {
  it('caps concurrent connections per key and frees slots on release', () => {
    const c = new ConnectionCounter(2);
    expect(c.tryAcquire('a')).toBe(true);
    expect(c.tryAcquire('a')).toBe(true);
    expect(c.tryAcquire('a')).toBe(false);
    c.release('a');
    expect(c.count('a')).toBe(1);
    expect(c.tryAcquire('a')).toBe(true);
  });
});
