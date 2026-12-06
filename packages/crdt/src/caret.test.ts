import { describe, expect, it } from 'vitest';
import { CrdtError, ROOT, Rga, type Id } from './index.js';

function setup(text: string): { local: Rga; remote: Rga } {
  const local = new Rga('local');
  const remote = new Rga('remote');
  [...text].forEach((ch, i) => remote.apply(local.localInsert(i, ch)));
  return { local, remote };
}

/** What the editor does: remember the id before the caret, apply ops, restore. */
function anchorFor(r: Rga, index: number): Id {
  return index === 0 ? ROOT : (r.visibleIds()[index - 1] as Id);
}

describe('visibleCountThrough', () => {
  it('is 0 for ROOT and the 1-based position for a visible id', () => {
    const { local } = setup('abc');
    const ids = local.visibleIds();
    expect(local.visibleCountThrough(ROOT)).toBe(0);
    expect(ids.map((id) => local.visibleCountThrough(id))).toEqual([1, 2, 3]);
  });

  it('counts only visible characters before a tombstone', () => {
    const { local } = setup('abcd');
    const ids = local.visibleIds();
    local.localDelete(1); // b
    local.localDelete(1); // c
    expect(local.text()).toBe('ad');
    expect(local.visibleCountThrough(ids[1] as Id)).toBe(1);
    expect(local.visibleCountThrough(ids[2] as Id)).toBe(1);
    expect(local.visibleCountThrough(ids[3] as Id)).toBe(2);
  });

  it('throws UNKNOWN_ID for an id that was never inserted', () => {
    const { local } = setup('a');
    expect(() => local.visibleCountThrough({ c: 'nobody', n: 9 })).toThrow(CrdtError);
  });
});

describe('caret and selection restore', () => {
  it('shifts the caret right when a remote insert lands before it', () => {
    const { local, remote } = setup('hello');
    const caret = anchorFor(local, 3); // caret between "hel" and "lo"
    local.apply(remote.localInsert(0, '>'));
    expect(local.text()).toBe('>hello');
    expect(local.visibleCountThrough(caret)).toBe(4);
  });

  it('keeps the caret when a remote insert lands after it', () => {
    const { local, remote } = setup('hello');
    const caret = anchorFor(local, 2);
    local.apply(remote.localInsert(5, '!'));
    expect(local.visibleCountThrough(caret)).toBe(2);
  });

  it('keeps the caret after the anchor when a remote user types at the same place', () => {
    const { local, remote } = setup('ab');
    const caret = anchorFor(local, 1); // between a and b
    local.apply(remote.localInsert(1, 'X'));
    expect(local.text()).toBe('aXb');
    expect(local.visibleCountThrough(caret)).toBe(1);
  });

  it('moves the caret to where the anchor was when the anchor is deleted remotely', () => {
    const { local, remote } = setup('abcde');
    const caret = anchorFor(local, 3); // after "c"
    local.apply(remote.localDelete(2)); // delete "c"
    local.apply(remote.localDelete(0)); // delete "a"
    expect(local.text()).toBe('bde');
    expect(local.visibleCountThrough(caret)).toBe(1);
  });

  it('restores both ends of a selection', () => {
    const { local, remote } = setup('0123456789');
    const start = anchorFor(local, 2);
    const end = anchorFor(local, 6); // selection "2345"
    local.apply(remote.localInsert(0, 'a'));
    local.apply(remote.localInsert(1, 'b'));
    local.apply(remote.localDelete(5)); // removes "3"
    local.apply(remote.localInsert(remote.text().length, 'z'));
    expect(local.text()).toBe('ab012456789z');
    const s = local.visibleCountThrough(start);
    const e = local.visibleCountThrough(end);
    expect(local.text().slice(s, e)).toBe('245');
  });

  it('keeps a caret at the start of the document at 0', () => {
    const { local, remote } = setup('abc');
    const caret = anchorFor(local, 0);
    local.apply(remote.localInsert(3, 'd'));
    expect(local.visibleCountThrough(caret)).toBe(0);
  });
});
