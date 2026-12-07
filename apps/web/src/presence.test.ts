import { describe, expect, it } from 'vitest';
import { colorFor, overlayParts, type PeerCursor } from './presence.js';

const peer = (name: string, start: number | null, end: number | null): PeerCursor => ({
  clientId: name,
  name,
  color: `c-${name}`,
  start,
  end,
});

describe('colorFor', () => {
  it('is stable per client and differs between clients', () => {
    expect(colorFor('a')).toBe(colorFor('a'));
    expect(colorFor('a')).toMatch(/^hsl\(\d+ 70% 42%\)$/);
    expect(new Set(['a', 'b', 'c', 'd'].map(colorFor)).size).toBeGreaterThan(1);
  });
});

describe('overlayParts', () => {
  it('returns the plain text when nobody has a cursor', () => {
    expect(overlayParts('hello', [peer('x', null, null)])).toEqual([
      { carets: [], text: 'hello', highlights: [] },
    ]);
  });

  it('places a caret without a selection', () => {
    expect(overlayParts('hello', [peer('ann', 2, 2)])).toEqual([
      { carets: [], text: 'he', highlights: [] },
      { carets: [{ name: 'ann', color: 'c-ann' }], text: 'llo', highlights: [] },
    ]);
  });

  it('highlights a selection and puts the caret at its end (either direction)', () => {
    const forward = overlayParts('hello world', [peer('bo', 0, 5)]);
    expect(forward).toEqual([
      { carets: [], text: 'hello', highlights: ['c-bo'] },
      { carets: [{ name: 'bo', color: 'c-bo' }], text: ' world', highlights: [] },
    ]);
    const backward = overlayParts('hello world', [peer('bo', 5, 0)]);
    expect(backward[0]).toEqual({
      carets: [{ name: 'bo', color: 'c-bo' }],
      text: 'hello',
      highlights: ['c-bo'],
    });
  });

  it('handles overlapping selections, carets at the end, and clamps offsets', () => {
    const parts = overlayParts('abcdef', [peer('p', 1, 4), peer('q', 3, 99)]);
    expect(parts.map((p) => [p.text, p.highlights, p.carets.map((c) => c.name)])).toEqual([
      ['a', [], []],
      ['bc', ['c-p'], []],
      ['d', ['c-p', 'c-q'], []],
      ['ef', ['c-q'], ['p']],
      ['', [], ['q']],
    ]);
    // Text is never lost or duplicated.
    expect(parts.map((p) => p.text).join('')).toBe('abcdef');
  });

  it('keeps emoji intact', () => {
    const parts = overlayParts('a😀b', [peer('e', 1, 3)]);
    expect(parts.map((p) => p.text)).toEqual(['a', '😀', 'b']);
  });
});
