import { describe, expect, it } from 'vitest';
import { filterByTitle, formatStats, matchesTitle, textStats } from './stats.js';

describe('textStats', () => {
  it.each([
    ['', { words: 0, characters: 0, lines: 0 }],
    ['   ', { words: 0, characters: 3, lines: 1 }],
    ['hello world', { words: 2, characters: 11, lines: 1 }],
    ['one\ntwo  three\n', { words: 3, characters: 15, lines: 3 }],
    ['😀 ok', { words: 2, characters: 4, lines: 1 }], // an emoji is one character
    ['tab\tseparated nbsp', { words: 3, characters: 18, lines: 1 }],
  ])('%j', (text, expected) => {
    expect(textStats(text)).toEqual(expected);
  });

  it('formats singular and plural', () => {
    expect(formatStats({ words: 1, characters: 1, lines: 1 })).toBe('1 word · 1 character');
    expect(formatStats({ words: 2, characters: 0, lines: 0 })).toBe('2 words · 0 characters');
  });
});

describe('matchesTitle', () => {
  it('matches case-insensitively and treats empty titles as Untitled', () => {
    expect(matchesTitle('Project Plan', 'plan')).toBe(true);
    expect(matchesTitle('Project Plan', 'notes')).toBe(false);
    expect(matchesTitle('', 'untit')).toBe(true);
    expect(matchesTitle('Anything', '  ')).toBe(true);
  });
});

describe('filterByTitle', () => {
  const docs = [{ title: 'Plan' }, { title: '' }, { title: 'Notes' }];
  it('keeps matching items in order and returns [] when nothing matches (issue #4)', () => {
    expect(filterByTitle(docs, 'n')).toEqual([
      { title: 'Plan' },
      { title: '' },
      { title: 'Notes' },
    ]);
    expect(filterByTitle(docs, 'not')).toEqual([{ title: 'Notes' }]);
    expect(filterByTitle(docs, 'zzz')).toEqual([]);
    expect(filterByTitle([], '')).toEqual([]);
  });
});
