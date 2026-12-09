import { ROOT, Rga, type Op, type RgaSnapshot } from '@syncpad/crdt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SyncClient, diffText, type SocketLike, type SyncState } from './sync.js';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  closedWith: number | undefined;

  constructor(readonly url: string) {}

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('send on a socket that is not open');
    this.sent.push(JSON.parse(data));
  }
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }
  // Test controls
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  receive(msg: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(msg) }));
  }
  drop(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close', { code, reason }));
  }
}

const CLIENT = '11111111-1111-4111-8111-111111111111';
const OTHER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

let sockets: FakeSocket[];
let timers: { fn: () => void; ms: number }[];
let states: SyncState[];
let selection: { start: number; end: number };
let client: SyncClient;
let rand: number;

const last = (): FakeSocket => sockets.at(-1) as FakeSocket;
const state = (): SyncState => states.at(-1) as SyncState;
const opsSent = (s: FakeSocket): Op[] =>
  s.sent.filter((m) => (m as { type: string }).type === 'op').map((m) => (m as { op: Op }).op);

function make(): SyncClient {
  return new SyncClient({
    url: 'ws://test/ws?doc=x',
    clientId: CLIENT,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    onChange: (s) => {
      states.push(s);
      selection = s.selection; // like a textarea, the selection follows the applied change
    },
    getSelection: () => selection,
    random: () => rand,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
    backoffBaseMs: 100,
    backoffMaxMs: 1000,
  });
}

/** Simulates the server echoing every op the client sent, with increasing seqs. */
function echoAll(s: FakeSocket, from = 1): number {
  let seq = from;
  for (const op of opsSent(s)) s.receive({ type: 'op', seq: seq++, op });
  return seq;
}

beforeEach(() => {
  sockets = [];
  timers = [];
  states = [];
  selection = { start: 0, end: 0 };
  rand = 0.5;
  client = make();
  client.start();
});

describe('diffText', () => {
  it.each([
    ['', 'abc', { index: 0, deleteCount: 0, insert: 'abc' }],
    ['abc', 'abXc', { index: 2, deleteCount: 0, insert: 'X' }],
    ['abc', 'ac', { index: 1, deleteCount: 1, insert: '' }],
    ['hello world', 'hello there world', { index: 6, deleteCount: 0, insert: 'there ' }],
    ['abcdef', 'aXYf', { index: 1, deleteCount: 4, insert: 'XY' }],
    ['same', 'same', { index: 4, deleteCount: 0, insert: '' }],
  ])('%j -> %j', (before, after, expected) => {
    expect(diffText(before, after)).toEqual(expected);
  });
});

describe('connection', () => {
  it('sends hello with since = lastSeq on open', () => {
    expect(state().status).toBe('connecting');
    last().open();
    expect(last().sent).toEqual([{ type: 'hello', clientId: CLIENT, since: 0 }]);
    expect(state().status).toBe('connected');
  });

  it('turns local edits into ops: deletes first, then inserts', () => {
    last().open();
    client.localChange('abc', { start: 3, end: 3 });
    client.localChange('aXYc', { start: 3, end: 3 });
    const ops = opsSent(last());
    expect(ops.map((o) => o.t)).toEqual(['ins', 'ins', 'ins', 'del', 'ins', 'ins']);
    expect(client.rga.text()).toBe('aXYc');
    expect(state().pending).toBe(6);
  });

  it('removes an op from the outbox when the server echoes it', () => {
    last().open();
    client.localChange('ab', { start: 2, end: 2 });
    expect(client.pending).toBe(2);
    echoAll(last());
    expect(client.pending).toBe(0);
    expect(client.lastSeq).toBe(2);
    expect(state().text).toBe('ab');
  });

  it('queues edits while offline and resends the outbox in order after hello', () => {
    last().open();
    client.localChange('a', { start: 1, end: 1 });
    last().receive({ type: 'op', seq: 1, op: opsSent(last())[0] });
    last().drop();
    expect(state().status).toBe('offline');

    client.localChange('abc', { start: 3, end: 3 });
    expect(client.pending).toBe(2);
    (timers.shift() as { fn: () => void }).fn();
    const s = last();
    s.open();
    expect(s.sent[0]).toEqual({ type: 'hello', clientId: CLIENT, since: 1 });
    expect(opsSent(s).map((o) => o.t === 'ins' && o.ch)).toEqual(['b', 'c']);
    // The server answers the hello with history that includes the resent ops.
    s.receive({
      type: 'history',
      ops: opsSent(s).map((op, i) => ({ seq: 2 + i, op })),
      done: true,
    });
    expect(client.pending).toBe(0);
    expect(client.lastSeq).toBe(3);
  });

  it('reconnects with capped exponential backoff and jitter', () => {
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      last().drop();
      const t = timers.shift() as { fn: () => void; ms: number };
      delays.push(t.ms);
      t.fn();
    }
    // base 100, cap 1000, random 0.5 -> 75% of min(cap, base * 2^n)
    expect(delays).toEqual([75, 150, 300, 600, 750, 750]);

    rand = 0;
    last().drop();
    expect((timers.shift() as { ms: number }).ms).toBe(500);
  });

  it('resets the backoff after a successful history', () => {
    last().drop();
    (timers.shift() as { fn: () => void }).fn();
    last().drop();
    (timers.shift() as { fn: () => void }).fn();
    last().open();
    last().receive({ type: 'history', ops: [], done: true });
    last().drop();
    expect((timers.shift() as { ms: number }).ms).toBe(75);
  });

  it('shows the error and stops reconnecting after a 1008 close', () => {
    last().open();
    last().receive({ type: 'error', code: 'BAD_DOC', message: 'the doc parameter must be a UUID' });
    last().drop(1008, 'BAD_DOC');
    expect(state().status).toBe('error');
    expect(state().error).toBe('BAD_DOC: the doc parameter must be a UUID');
    expect(timers).toHaveLength(0);
    expect(sockets).toHaveLength(1);
  });

  it('stop() closes the socket and does not reconnect', () => {
    last().open();
    client.stop();
    expect(last().closedWith).toBe(1000);
    last().drop(1000);
    expect(timers).toHaveLength(0);
  });
});

describe('remote ops', () => {
  /** Another replica that shares the client's current document. */
  function peer(): Rga {
    const r = new Rga(OTHER);
    for (const op of opsSent(last())) r.apply(op);
    return r;
  }

  it('applies history pages and keeps the caret on the same character', () => {
    last().open();
    client.localChange('hello', { start: 5, end: 5 });
    const seq = echoAll(last());
    const other = peer();
    selection = { start: 3, end: 3 }; // caret between "hel" and "lo"
    last().receive({
      type: 'history',
      ops: [
        { seq, op: other.localInsert(0, '>') },
        { seq: seq + 1, op: other.localInsert(1, '>') },
      ],
      done: true,
    });
    expect(state().text).toBe('>>hello');
    expect(state().selection).toEqual({ start: 5, end: 5 });
  });

  it('restores both ends of a selection around remote inserts and deletes', () => {
    last().open();
    client.localChange('0123456789', { start: 10, end: 10 });
    let seq = echoAll(last());
    const other = peer();
    selection = { start: 2, end: 6 }; // "2345"
    for (const op of [
      other.localInsert(0, 'a'),
      other.localDelete(4),
      other.localInsert(10, 'z'),
    ]) {
      last().receive({ type: 'op', seq: seq++, op });
    }
    const { text, selection: sel } = state();
    expect(text).toBe('a012456789z');
    expect(text.slice(sel.start, sel.end)).toBe('245');
  });

  it('moves a caret at the start of the document only for inserts before it', () => {
    last().open();
    client.localChange('ab', { start: 2, end: 2 });
    const seq = echoAll(last());
    const other = peer();
    selection = { start: 0, end: 0 };
    last().receive({ type: 'op', seq, op: other.localInsert(2, 'c') });
    expect(state().selection).toEqual({ start: 0, end: 0 });
  });

  it('applies a remote op whose parent is ROOT', () => {
    last().open();
    last().receive({
      type: 'op',
      seq: 1,
      op: { t: 'ins', id: { c: OTHER, n: 1 }, parent: ROOT, ch: 'x' },
    });
    expect(state().text).toBe('x');
    expect(client.lastSeq).toBe(1);
  });
});

describe('IME composition', () => {
  it('ignores input during composition and diffs once on compositionend', () => {
    last().open();
    client.compositionStart();
    client.localChange('n', { start: 1, end: 1 });
    client.localChange('ni', { start: 2, end: 2 });
    expect(opsSent(last())).toHaveLength(0);
    client.compositionEnd('你', { start: 1, end: 1 });
    expect(opsSent(last()).map((o) => (o.t === 'ins' ? o.ch : '-'))).toEqual(['你']);
    expect(client.rga.text()).toBe('你');
  });

  it('holds remote ops during composition and applies them after it', () => {
    last().open();
    client.localChange('ab', { start: 2, end: 2 });
    const seq = echoAll(last());
    const other = new Rga(OTHER);
    for (const op of opsSent(last())) other.apply(op);
    client.compositionStart();
    const stateCount = states.length;
    last().receive({ type: 'op', seq, op: other.localInsert(0, 'Z') });
    expect(states.length).toBe(stateCount); // textarea is not touched mid-composition
    expect(client.rga.text()).toBe('ab');
    client.compositionEnd('abか', { start: 3, end: 3 });
    expect(client.rga.text()).toBe('Zabか');
    expect(state().text).toBe('Zabか');
    expect(state().selection).toEqual({ start: 4, end: 4 });
    expect(client.lastSeq).toBe(seq);
  });
});

describe('access roles', () => {
  it('records the role announced by the server', () => {
    last().open();
    expect(state().role).toBeNull();
    last().receive({ type: 'access', role: 'owner' });
    expect(state().role).toBe('owner');
  });

  it('turns no input into ops for a viewer and restores the text', () => {
    last().open();
    last().receive({ type: 'access', role: 'editor' });
    client.localChange('ab', { start: 2, end: 2 });
    last().receive({ type: 'access', role: 'viewer' });
    const sent = opsSent(last()).length;
    client.localChange('abX', { start: 3, end: 3 });
    expect(opsSent(last())).toHaveLength(sent);
    expect(state().text).toBe('ab');
    client.compositionStart();
    client.compositionEnd('abか', { start: 3, end: 3 });
    expect(opsSent(last())).toHaveLength(sent);
    expect(client.rga.text()).toBe('ab');
  });

  it('shows FORBIDDEN and stops reconnecting when access is removed', () => {
    last().open();
    last().receive({ type: 'access', role: 'editor' });
    last().receive({ type: 'error', code: 'FORBIDDEN', message: 'your access was removed' });
    last().drop(1008, 'FORBIDDEN');
    expect(state().status).toBe('error');
    expect(state().error).toBe('FORBIDDEN: your access was removed');
    expect(timers).toHaveLength(0);
  });

  it('reconnects after a normal close (e.g. signed out elsewhere)', () => {
    last().open();
    last().drop(1000, 'signed out');
    expect(state().status).toBe('offline');
    expect(timers).toHaveLength(1);
  });
});

describe('caret-aware, emoji-safe diff', () => {
  it('attributes a repeated letter to where the user typed', () => {
    // "hel|lo" + "l": without the caret the first match puts it after the second "l".
    expect(diffText('hello', 'helllo')).toEqual({ index: 4, deleteCount: 0, insert: 'l' });
    expect(diffText('hello', 'helllo', 4)).toEqual({ index: 3, deleteCount: 0, insert: 'l' });
    // Backspace after "hel" in "hello": removes the first "l".
    expect(diffText('hello', 'helo', 2)).toEqual({ index: 2, deleteCount: 1, insert: '' });
  });

  it('never splits an emoji', () => {
    // 😀 and 😃 share their first (high) surrogate.
    expect(diffText('😀', '😃')).toEqual({ index: 0, deleteCount: 2, insert: '😃' });
    expect(diffText('a😀b', 'a😃b', 3)).toEqual({ index: 1, deleteCount: 2, insert: '😃' });
    expect(diffText('a😀b', 'ab', 1)).toEqual({ index: 1, deleteCount: 2, insert: '' });
    expect(diffText('ab', 'a😀b', 3)).toEqual({ index: 1, deleteCount: 0, insert: '😀' });
  });

  it('sends one op per emoji and anchors typed letters at the caret', () => {
    last().open();
    client.localChange('hello', { start: 5, end: 5 });
    const typed = opsSent(last());
    client.localChange('helllo', { start: 4, end: 4 }); // typed "l" after "hel"
    const l = opsSent(last()).at(-1) as Op;
    expect(l.t === 'ins' && l.parent).toEqual(typed[2]?.id); // parent is the first "l"
    const before = opsSent(last()).length;
    client.localChange('helllo😀', { start: 8, end: 8 });
    const emoji = opsSent(last()).slice(before);
    expect(emoji).toHaveLength(1);
    expect(emoji[0]?.t === 'ins' && emoji[0].ch).toBe('😀');
    client.localChange('helllo😃', { start: 8, end: 8 });
    expect(
      opsSent(last())
        .slice(before + 1)
        .map((o) => (o.t === 'ins' ? o.ch : 'del')),
    ).toEqual(['del', '😃']);
    expect(client.rga.text()).toBe('helllo😃');
  });
});

describe('document title', () => {
  it('takes the title and rename permission from access, and live title updates', () => {
    last().open();
    expect(state().title).toBe('');
    expect(state().canRename).toBe(false);
    last().receive({ type: 'access', role: 'editor', title: 'Plan', canRename: true });
    expect(state()).toMatchObject({ role: 'editor', title: 'Plan', canRename: true });
    last().receive({ type: 'title', title: 'Plan v2' });
    expect(state().title).toBe('Plan v2');
    last().receive({ type: 'access', role: 'viewer', title: 'Plan v2', canRename: false });
    expect(state()).toMatchObject({ role: 'viewer', canRename: false });
  });
});

describe('presence', () => {
  const A = '22222222-2222-4222-8222-222222222222';
  const cursorsSent = (s: FakeSocket) =>
    s.sent.filter((m) => (m as { type: string }).type === 'cursor') as {
      start: { c: string; n: number };
      end: { c: string; n: number };
    }[];

  it('tracks peers from snapshot, updates and leaves, resolving anchors to offsets', () => {
    last().open();
    client.localChange('hello', { start: 5, end: 5 });
    const ids = opsSent(last()).map((o) => o.id);
    echoAll(last());
    last().receive({
      type: 'peers',
      peers: [{ clientId: A, name: 'Ann', start: null, end: null }],
    });
    expect(state().peers).toEqual([
      expect.objectContaining({ clientId: A, name: 'Ann', start: null, end: null }),
    ]);
    // Ann's caret after "hel" (anchor = id of "l").
    last().receive({ type: 'peer', clientId: A, name: 'Ann', start: ids[2], end: ids[2] });
    expect(state().peers[0]).toMatchObject({ start: 3, end: 3 });
    // A remote insert at the start moves her caret along with the text.
    const other = new Rga(OTHER);
    for (const op of opsSent(last())) other.apply(op);
    last().receive({ type: 'op', seq: 99, op: other.localInsert(0, '>') });
    expect(state().peers[0]).toMatchObject({ start: 4, end: 4 });
    last().receive({ type: 'leave', clientId: A });
    expect(state().peers).toEqual([]);
  });

  it('hides a peer whose anchor has not arrived yet', () => {
    last().open();
    last().receive({
      type: 'peer',
      clientId: A,
      name: 'Ann',
      start: { c: 'unknown', n: 7 },
      end: { c: 'unknown', n: 7 },
    });
    expect(state().peers[0]).toMatchObject({ start: null, end: null });
  });

  it('sends its own cursor as anchor ids, throttled and deduplicated, only after hello', () => {
    client.cursorMoved({ start: 0, end: 0 }); // not connected yet: nothing sent
    expect(sockets[0]?.sent).toEqual([]);
    last().open();
    client.localChange('abc', { start: 3, end: 3 });
    const ids = opsSent(last()).map((o) => o.id);
    while (timers.length > 0) (timers.shift() as { fn: () => void }).fn(); // end throttle window
    client.cursorMoved({ start: 1, end: 3 });
    expect(cursorsSent(last()).at(-1)).toEqual({ type: 'cursor', start: ids[0], end: ids[2] });
    // Within the throttle window only the latest position is sent, once.
    client.cursorMoved({ start: 2, end: 2 });
    client.cursorMoved({ start: 3, end: 3 });
    const before = cursorsSent(last()).length;
    (timers.shift() as { fn: () => void }).fn();
    expect(cursorsSent(last())).toHaveLength(before + 1);
    expect(cursorsSent(last()).at(-1)).toMatchObject({ start: ids[2], end: ids[2] });
    // Same position again: not resent.
    client.cursorMoved({ start: 3, end: 3 });
    (timers.shift() as { fn: () => void } | undefined)?.fn();
    expect(cursorsSent(last())).toHaveLength(before + 1);
  });

  it('shares the latest cursor right after hello when (re)connecting', () => {
    client.cursorMoved({ start: 0, end: 0 }); // before the socket is open
    last().open();
    expect(last().sent.map((m) => (m as { type: string }).type)).toEqual(['hello', 'cursor']);
    last().drop();
    // The reconnect timer is the 75 ms one (base 100, random 0.5); the 100 ms one is the throttle.
    (timers.find((t) => t.ms === 75) as { fn: () => void }).fn();
    expect(sockets).toHaveLength(2);
    last().open();
    expect(last()).toBe(sockets[1]);
    expect(last().sent.map((m) => (m as { type: string }).type)).toEqual(['hello', 'cursor']);
  });

  it('forgets peers when the connection drops', () => {
    last().open();
    last().receive({
      type: 'peers',
      peers: [{ clientId: A, name: 'Ann', start: null, end: null }],
    });
    last().drop();
    expect(state().peers).toEqual([]);
  });
});

describe('snapshots', () => {
  function snapshotOf(text: string): { seq: number; state: RgaSnapshot; ops: Op[] } {
    const r = new Rga(OTHER);
    const ops = [...text].map((ch, i) => r.localInsert(i, ch));
    return { seq: ops.length, state: r.toSnapshot(), ops };
  }

  it('starts from a snapshot and continues with later ops', () => {
    last().open();
    const { seq, state: snap } = snapshotOf('hello');
    last().receive({ type: 'snapshot', seq, state: snap });
    expect(state()).toMatchObject({ text: 'hello' });
    expect(client.lastSeq).toBe(5);
    const r = Rga.fromSnapshot(OTHER, snap);
    last().receive({ type: 'history', ops: [{ seq: 6, op: r.localInsert(5, '!') }], done: true });
    expect(state().text).toBe('hello!');
    expect(client.lastSeq).toBe(6);
  });

  it('keeps edits typed before the first sync', () => {
    client.localChange('hi', { start: 2, end: 2 }); // still connecting
    last().open();
    const { seq, state: snap } = snapshotOf('abc');
    last().receive({ type: 'snapshot', seq, state: snap });
    // Same result as applying the unsent ops on top of the snapshot.
    const expected = Rga.fromSnapshot('check', snap);
    for (const op of opsSent(last())) expected.apply(op);
    expect(state().text).toBe(expected.text());
    expect(state().text).toContain('hi');
    expect(state().text).toContain('abc');
    expect(client.pending).toBe(2);
  });
});

describe('collaborative undo / redo', () => {
  let clock = 0;
  let u: SyncClient;
  let sock: FakeSocket;
  let ustate: SyncState;

  /** A client with an injected clock; type() simulates typing at the caret. */
  beforeEach(() => {
    clock = 1000;
    u = new SyncClient({
      url: 'ws://test/ws?doc=x',
      clientId: CLIENT,
      createSocket: (url) => {
        sock = new FakeSocket(url);
        return sock;
      },
      onChange: (s) => {
        ustate = s;
      },
      getSelection: () => ustate?.selection ?? { start: 0, end: 0 },
      setTimer: () => 0,
      clearTimer: () => undefined,
      now: () => clock,
    });
    u.start();
    sock.open();
    sock.receive({ type: 'access', role: 'editor' });
  });

  const type = (text: string, ms = 50) => {
    clock += ms;
    u.localChange(text, { start: text.length, end: text.length });
  };
  const remote = new Map<string, Rga>();
  /** Applies an edit made by another person (its ops come from the server). */
  const fromOther = (edit: (r: Rga) => Op[]) => {
    let r = remote.get('o');
    if (!r) {
      r = new Rga(OTHER);
      remote.set('o', r);
    }
    for (const op of opsSent(sock)) r.apply(op);
    for (const op of edit(r)) sock.receive({ type: 'op', seq: 1, op });
  };
  afterEach(() => remote.clear());

  it('undoes and redoes typing as one step', () => {
    for (const t of ['h', 'he', 'hel', 'hell', 'hello']) type(t);
    expect(ustate.canUndo).toBe(true);
    expect(u.undo()).toBe(true);
    expect(ustate.text).toBe('');
    expect(ustate.canRedo).toBe(true);
    u.redo();
    expect(ustate.text).toBe('hello');
  });

  it('separates steps after a pause, and a new edit clears redo', () => {
    type('one');
    type('one two', 2000);
    u.undo();
    expect(ustate.text).toBe('one');
    type('one!', 2000);
    expect(ustate.canRedo).toBe(false);
    expect(u.redo()).toBe(false);
  });

  it('only undoes my own edits while others keep theirs', () => {
    type('abc');
    fromOther((r) => [r.localInsert(0, 'X'), r.localInsert(4, 'Y')]);
    expect(ustate.text).toBe('XabcY');
    u.undo();
    expect(ustate.text).toBe('XY');
    u.redo();
    expect(ustate.text).toBe('XabcY');
  });

  it('puts deleted text back exactly where it was, even after concurrent edits', () => {
    fromOther((r) => [...'hello'].map((ch, i) => r.localInsert(i, ch)));
    clock += 2000;
    u.localChange('ho', { start: 1, end: 1 }); // I delete "ell" (someone else's text)
    fromOther((r) => [r.localInsert(1, '>'), r.localInsert(r.visibleLength, '!')]);
    expect(ustate.text).toBe('h>o!');
    u.undo();
    expect(ustate.text).toBe('h>ello!');
    expect(ustate.selection).toEqual({ start: 5, end: 5 }); // after the restored text
    u.redo();
    expect(ustate.text).toBe('h>o!');
    u.undo();
    expect(ustate.text).toBe('h>ello!');
  });

  it('skips text that someone else already deleted', () => {
    type('abc');
    fromOther((r) => [r.localDelete(1)]); // they delete my "b"
    u.undo();
    expect(ustate.text).toBe('');
    u.redo();
    expect(ustate.text).toBe('ac'); // "b" was removed by them, not by my undo
  });

  it('sends undo and redo as ordinary ops and does nothing for viewers', () => {
    type('hi');
    const before = opsSent(sock).length;
    u.undo();
    expect(
      opsSent(sock)
        .slice(before)
        .map((o) => o.t),
    ).toEqual(['del', 'del']);
    sock.receive({ type: 'access', role: 'viewer' });
    expect(ustate.canRedo).toBe(false);
    expect(u.redo()).toBe(false);
  });
});

describe('comment anchors', () => {
  it('anchors a selection to characters, so it follows the text', () => {
    last().open();
    client.localChange('hello world', { start: 11, end: 11 });
    const seq = echoAll(last());
    const a = client.anchorsFor({ start: 6, end: 11 }); // "world"
    expect(a.quote).toBe('world');
    expect(client.rangeOf(a.start, a.end)).toEqual({ start: 6, end: 11 });
    const other = new Rga(OTHER);
    for (const op of opsSent(last())) other.apply(op);
    last().receive({ type: 'op', seq, op: other.localInsert(0, '>') });
    expect(client.rangeOf(a.start, a.end)).toEqual({ start: 7, end: 12 });
    expect(state().text.slice(7, 12)).toBe('world');
  });

  it('handles a backwards selection and unknown anchors', () => {
    last().open();
    client.localChange('abc', { start: 3, end: 3 });
    expect(client.anchorsFor({ start: 3, end: 1 }).quote).toBe('bc');
    expect(client.rangeOf({ c: 'ghost', n: 9 }, { c: 'ghost', n: 9 })).toBeNull();
  });

  it('counts comment changes pushed by the server', () => {
    last().open();
    expect(state().commentsVersion).toBe(0);
    last().receive({ type: 'comments-changed' });
    last().receive({ type: 'comments-changed' });
    expect(state().commentsVersion).toBe(2);
  });
});
