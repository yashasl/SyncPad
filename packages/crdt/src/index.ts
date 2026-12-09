export {
  CrdtError,
  MAX_N,
  MAX_PENDING,
  ROOT,
  Rga,
  compare,
  isCharacter,
  isRoot,
  key,
  opKey,
} from './rga.js';
export type {
  ApplyResult,
  CrdtErrorCode,
  DelOp,
  Id,
  InsOp,
  Op,
  RgaOptions,
  RgaSnapshot,
} from './rga.js';
export { applyTextChange, diffText } from './diff.js';
export type { TextChange } from './diff.js';
