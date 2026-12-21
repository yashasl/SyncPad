# @syncpad/crdt

A sequence CRDT (RGA) for plain text, written from scratch with no dependencies. It is the
merge engine behind SyncPad: replicas that have applied the same set of operations show the
same text, whatever order those operations arrived in. See the main
[README](../../README.md#how-the-crdt-works) for how the algorithm works.

## Usage

```ts
import { Rga, applyTextChange, diffText } from '@syncpad/crdt';

const alice = new Rga('alice');
const bob = new Rga('bob');

// Alice types "Hi"; Bob receives her ops.
const ops = applyTextChange(alice, diffText('', 'Hi'));
for (const op of ops) bob.apply(op);

// Both edit at the same time, then exchange ops in either order.
const a = alice.localInsert(2, '!');
const b = bob.localInsert(0, '>');
bob.apply(a);
alice.apply(b);

console.log(alice.text(), bob.text()); // ">Hi!" ">Hi!"

// Save and restore a replica without replaying every op.
const copy = Rga.fromSnapshot('alice', alice.toSnapshot());
console.log(copy.text()); // ">Hi!"
```

## API

| Export                                      | What it does                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `new Rga(clientId, { maxPending? })`        | A replica. `clientId` must be unique per editing session.                          |
| `rga.apply(op)`                             | Applies a remote op: `'applied'`, `'duplicate'` or `'pending'`.                    |
| `rga.localInsert(index, ch)`                | Inserts one code point at a UTF-16 offset and returns the op to send.              |
| `rga.localDelete(index)`                    | Deletes the character at a UTF-16 offset and returns the op to send.               |
| `rga.text()`, `rga.visibleLength`           | Current text and its length in UTF-16 units.                                       |
| `rga.visibleCountThrough(id)`               | Visible length up to a character, used to keep carets in place after remote edits. |
| `rga.toSnapshot()`, `Rga.fromSnapshot()`    | Save and load a replica in one pass (pending ops are not included).                |
| `diffText(before, after, caret?)`           | Prefix/suffix diff of two strings as a `TextChange`; never splits an emoji.        |
| `applyTextChange(rga, change)`              | Turns a `TextChange` into local ops (deletes first, then inserts).                 |
| `ROOT`, `MAX_N`, `MAX_PENDING`, `CrdtError` | Document start, largest counter, pending-buffer cap, typed errors.                 |

Ops whose parent or delete target has not arrived yet wait in a bounded pending buffer
(`rga.pendingCount`); past the cap `apply()` throws `CrdtError` with code `PENDING_FULL`.

## Tests

```sh
npm test -w @syncpad/crdt                       # unit and seeded convergence tests
CRDT_SEEDS=7,8,9 npm test -w @syncpad/crdt      # extra convergence seeds
npm run bench                                   # keystroke cost on a large document
```
