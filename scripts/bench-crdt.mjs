// Measures what one keystroke costs on a large document (uses the built @syncpad/crdt).
// Usage: npm run bench   (or: node scripts/bench-crdt.mjs [size])
import { ROOT, Rga } from '@syncpad/crdt';

const N = Number(process.argv[2] ?? 100_000);
const r = new Rga('bench');
let parent = ROOT;
const t0 = performance.now();
for (let n = 1; n <= N; n++) {
  const op = { t: 'ins', id: { c: 'writer', n }, parent, ch: 'abcdefghij'[n % 10] };
  r.apply(op);
  parent = op.id;
}
const build = performance.now() - t0;

function time(label, fn, reps = 200) {
  fn();
  const s = performance.now();
  for (let i = 0; i < reps; i++) fn();
  const ms = (performance.now() - s) / reps;
  console.log(`${label.padEnd(40)} ${ms.toFixed(3)} ms`);
  return ms;
}

// Reading every character forces V8 to flatten a lazily concatenated string, which is what
// the client's prefix/suffix diff does; without it text() would look unrealistically cheap.
function readAll(s) {
  let h = 0;
  for (let i = 0; i < s.length; i += 64) h ^= s.charCodeAt(i);
  return h + s.charCodeAt(s.length - 1);
}

console.log(`document: ${N} characters (built from ${N} remote ops in ${build.toFixed(0)} ms)`);
const mid = () => Math.floor(r.visibleLength / 2);
const ins = time('localInsert(middle)', () => r.localInsert(mid(), 'x'));
time('localDelete(middle)', () => r.localDelete(mid()));
const text = time('text() after an edit, fully read', () => {
  r.localInsert(5, 'q');
  return readAll(r.text());
});
const anchor = time('visibleIdAt(middle)', () => r.visibleIdAt(mid()));
const id = r.visibleIdAt(mid());
const restore = time('visibleCountThrough(id)', () => r.visibleCountThrough(id));
// Per local keystroke the client diffs text(), inserts, and re-renders text(); per remote op it
// takes 2 caret anchors, applies, restores 2 positions and re-renders text().
console.log(`≈ local keystroke total                  ${(ins + 2 * text).toFixed(3)} ms`);
console.log(
  `≈ remote op total                        ${(2 * anchor + 2 * restore + text).toFixed(3)} ms`,
);

// Initial load: replaying every op vs loading a snapshot (incl. JSON parse, like a client).
{
  const ops = [];
  let p = ROOT;
  for (let n = 1; n <= N; n++) {
    const op = { t: 'ins', id: { c: 'writer', n }, parent: p, ch: 'abcdefghij'[n % 10] };
    ops.push(op);
    p = op.id;
  }
  const json = JSON.stringify(r.toSnapshot());
  const replay = time(
    'load by replaying ops',
    () => {
      const x = new Rga('load');
      for (const op of ops) x.apply(op);
      return x.text().length;
    },
    5,
  );
  const snap = time(
    'load from snapshot (JSON.parse + build)',
    () => {
      return Rga.fromSnapshot('load', JSON.parse(json)).text().length;
    },
    5,
  );
  console.log(
    `≈ snapshot load speed-up                 ${(replay / snap).toFixed(1)}x (${(json.length / 1024).toFixed(0)} KB JSON)`,
  );
}
