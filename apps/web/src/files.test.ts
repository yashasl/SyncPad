import { describe, expect, it } from 'vitest';
import { exportFileName, titleFromFileName } from './files.js';

const DOC = '6f1c1f5e-8f55-4b7a-9d55-0f6f3c2f9a10';

describe('exportFileName', () => {
  it.each([
    ['Project plan', 'md', 'Project plan.md'],
    ['  Notes  ', 'txt', 'Notes.txt'],
    ['a/b\\c:d*e?f"g<h>i|j', 'txt', 'abcdefghij.txt'],
    ['line\nbreak\ttab', 'txt', 'linebreaktab.txt'],
    ['...hidden', 'md', 'hidden.md'],
    ['Plan 🚀', 'md', 'Plan 🚀.md'],
    ['', 'txt', 'syncpad-6f1c1f5e.txt'],
    ['///', 'md', 'syncpad-6f1c1f5e.md'],
  ] as const)('%j as %s -> %j', (title, format, expected) => {
    expect(exportFileName(title, DOC, format)).toBe(expected);
  });

  it('limits the length', () => {
    expect(exportFileName('x'.repeat(500), DOC, 'txt')).toBe(`${'x'.repeat(100)}.txt`);
  });
});

describe('titleFromFileName', () => {
  it.each([
    ['notes.txt', 'notes'],
    ['README.md', 'README'],
    ['plan.v2.markdown', 'plan.v2'],
    ['data.csv', 'data.csv'],
    ['.txt', 'Imported'],
  ])('%j -> %j', (name, expected) => {
    expect(titleFromFileName(name)).toBe(expected);
  });
});
