import type { Op, Rga } from './rga.js';

/** A text edit: at `index` (UTF-16), delete `deleteCount` units, then insert `insert`. */
export interface TextChange {
  index: number;
  deleteCount: number;
  insert: string;
}

const isHigh = (u: number) => u >= 0xd800 && u <= 0xdbff;
const isLow = (u: number) => u >= 0xdc00 && u <= 0xdfff;

/**
 * Prefix/suffix diff between two strings (UTF-16 offsets). With `caret` (the cursor position
 * in `after`, i.e. where the edit ended) the unchanged suffix may not reach past the caret, so
 * typing a repeated letter ("hel|lo" + "l") is attributed to the place the user typed instead of
 * the first matching position. The boundaries never split a surrogate pair (emoji).
 */
export function diffText(before: string, after: string, caret?: number): TextChange {
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  const matchSuffix = (limit: number) => {
    while (
      suffix < limit &&
      before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
    ) {
      suffix++;
    }
  };
  if (caret !== undefined && Number.isInteger(caret) && caret >= 0 && caret <= after.length) {
    matchSuffix(Math.min(max, after.length - caret));
    while (prefix < max - suffix && before.charCodeAt(prefix) === after.charCodeAt(prefix))
      prefix++;
  } else {
    while (prefix < max && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
    matchSuffix(max - prefix);
  }
  // Keep surrogate pairs whole: move a boundary that falls between the two halves outward.
  if (
    prefix > 0 &&
    isHigh(before.charCodeAt(prefix - 1)) &&
    (isLow(before.charCodeAt(prefix)) || isLow(after.charCodeAt(prefix)))
  ) {
    prefix--;
  }
  if (
    suffix > 0 &&
    isLow(before.charCodeAt(before.length - suffix)) &&
    (isHigh(before.charCodeAt(before.length - suffix - 1)) ||
      isHigh(after.charCodeAt(after.length - suffix - 1)))
  ) {
    suffix--;
  }
  return {
    index: prefix,
    deleteCount: before.length - prefix - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

/**
 * Applies a change to a replica as local ops: deletes first (one whole character at a time),
 * then inserts (one op per code point, so emoji stay whole). Returns the ops in order.
 */
export function applyTextChange(rga: Rga, change: TextChange): Op[] {
  const ops: Op[] = [];
  for (let removed = 0; removed < change.deleteCount;) {
    const ch = rga.visibleCharAt(change.index);
    if (ch === undefined) break;
    ops.push(rga.localDelete(change.index));
    removed += ch.length;
  }
  let at = change.index;
  for (const ch of change.insert) {
    ops.push(rga.localInsert(at, ch));
    at += ch.length;
  }
  return ops;
}
