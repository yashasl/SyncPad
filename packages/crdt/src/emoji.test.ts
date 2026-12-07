import { describe, expect, it } from 'vitest';
import { ROOT, Rga, isCharacter, type Op } from './index.js';

/** True if the string has a lone (unpaired) surrogate, i.e. a broken emoji. */
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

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

describe('characters are code points', () => {
  it('classifies characters', () => {
    expect(['a', 'é', '😀', '𝄞', '\ud83d'].map(isCharacter)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['', 'ab', '😀😀', '\ude00\ud83d', 5].map(isCharacter)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('stores an emoji as one op and indexes it in UTF-16 units', () => {
    const r = new Rga('a');
    r.localInsert(0, 'a');
    const emoji = r.localInsert(1, '😀');
    r.localInsert(3, 'b');
    expect(r.text()).toBe('a😀b');
    expect(r.visibleLength).toBe(4);
    expect(r.visibleIdAt(1)).toEqual(emoji.id);
    expect(r.visibleIdAt(2)).toEqual(emoji.id); // both halves belong to the same character
    expect(r.visibleCharAt(1)).toBe('😀');
    expect(r.visibleCharAt(2)).toBeUndefined(); // not a character start
    expect(r.visibleCountThrough(emoji.id)).toBe(3);
  });

  it('refuses edits that would split an emoji', () => {
    const r = new Rga('a');
    r.localInsert(0, '😀');
    expect(() => r.localInsert(1, 'x')).toThrow(/inside a character/);
    expect(() => r.localDelete(1)).toThrow(/inside a character/);
    r.localDelete(0);
    expect(r.text()).toBe('');
    expect(r.visibleLength).toBe(0);
  });

  it('a concurrent insert next to an emoji never breaks it', () => {
    const a = new Rga('a');
    const b = new Rga('b');
    const e = a.localInsert(0, '😀');
    b.apply(e);
    const x = a.localInsert(2, 'x');
    const y = b.localInsert(0, 'y');
    a.apply(y);
    b.apply(x);
    expect(a.text()).toBe(b.text());
    expect(a.text()).toBe('y😀x');
  });

  it('still reads documents written before v0.4 (emoji as two single-unit ops)', () => {
    const r = new Rga('reader');
    const hi: Op = { t: 'ins', id: { c: 'old', n: 1 }, parent: ROOT, ch: '\ud83d' };
    const lo: Op = { t: 'ins', id: { c: 'old', n: 2 }, parent: hi.id, ch: '\ude00' };
    r.apply(hi);
    r.apply(lo);
    expect(r.text()).toBe('😀');
    expect(r.visibleLength).toBe(2);
    expect(r.visibleCharAt(0)).toBe('\ud83d');
  });

  it('replicas converge on mixed text and never contain a broken emoji', () => {
    const alphabet = ['a', 'b', ' ', 'é', '😀', '🎉', '𝄞', '中'];
    for (const seed of [3, 11, 2026]) {
      const rand = prng(seed);
      const pick = (n: number) => Math.floor(rand() * n);
      const reps = [new Rga('r0'), new Rga('r1'), new Rga('r2')];
      const inbox: Op[][] = [[], [], []];
      for (let round = 0; round < 400; round++) {
        const i = pick(3);
        const r = reps[i] as Rga;
        // Pick a random character boundary (never the middle of an emoji).
        const starts: number[] = [];
        for (let at = 0; at < r.visibleLength; at += (r.visibleCharAt(at) as string).length) {
          starts.push(at);
        }
        const op =
          starts.length > 0 && rand() < 0.3
            ? r.localDelete(starts[pick(starts.length)] as number)
            : r.localInsert(
                [...starts, r.visibleLength][pick(starts.length + 1)] as number,
                alphabet[pick(alphabet.length)] as string,
              );
        inbox.forEach((box, j) => {
          if (j !== i) box.push(op);
        });
        const to = pick(3);
        const box = inbox[to] as Op[];
        if (box.length > 0) (reps[to] as Rga).apply(box.splice(pick(box.length), 1)[0] as Op);
      }
      inbox.forEach((box, j) => {
        for (const op of box) (reps[j] as Rga).apply(op);
      });
      const text = (reps[0] as Rga).text();
      for (const r of reps) expect(r.text()).toBe(text);
      expect(hasLoneSurrogate(text)).toBe(false);
      expect([...text].some((ch) => ch.length === 2)).toBe(true); // emoji really were used
    }
  });
});
