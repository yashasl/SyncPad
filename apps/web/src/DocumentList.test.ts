import { describe, expect, it } from 'vitest';
import { relativeTime, withoutDoc } from './DocumentList.js';

describe('relativeTime', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const ago = (sec: number) => new Date(now - sec * 1000).toISOString();
  const en = (value: number, unit: Intl.RelativeTimeFormatUnit) =>
    new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(value, unit);

  it('picks a sensible unit', () => {
    expect(relativeTime(ago(5), now)).toBe(en(-5, 'second'));
    expect(relativeTime(ago(5 * 60), now)).toBe(en(-5, 'minute'));
    expect(relativeTime(ago(3 * 3600), now)).toBe(en(-3, 'hour'));
    expect(relativeTime(ago(2 * 86400), now)).toBe(en(-2, 'day'));
    expect(relativeTime(ago(400 * 86400), now)).toBe(en(-1, 'year'));
  });

  it('returns an empty string for a bad date', () => {
    expect(relativeTime('not a date', now)).toBe('');
  });
});

describe('withoutDoc', () => {
  it('removes only the deleted document and keeps the order', () => {
    const docs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(withoutDoc(docs, 'b')).toEqual([{ id: 'a' }, { id: 'c' }]);
    expect(withoutDoc(docs, 'zzz')).toEqual(docs);
    expect(withoutDoc([{ id: 'a' }], 'a')).toEqual([]);
  });

  it('keeps null (list not loaded yet) as null', () => {
    expect(withoutDoc(null, 'a')).toBeNull();
  });
});
