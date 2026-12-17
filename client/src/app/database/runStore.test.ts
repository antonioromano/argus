import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DbCell, DbResultColumn, DbResultEvent, DbRunAck, DbSimpleAck } from '@argus/shared';
import { applyResultEvent, DbRunRegistry, EMPTY_RUN, FILTER_MAX_CHARS, type RunState } from './runStore.js';
import { addRow, NO_EDITS, revertRows } from './editModel.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const col = (name: string): DbResultColumn => ({ name, type: 'INT', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: true });
const rowsOf = (from: number, n: number): DbCell[][] => Array.from({ length: n }, (_, i) => [from + i]);

function running(runId = 'r1'): RunState {
  return { ...EMPTY_RUN, runId, running: true };
}
function reduce(s: RunState, events: DbResultEvent[]): RunState {
  return events.reduce(applyResultEvent, s);
}

describe('applyResultEvent', () => {
  it('builds a result from columns, rows and done', () => {
    const s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a', columns: [col('a')] },
      { runId: 'r1', index: 0, type: 'rows', offset: 0, rows: rowsOf(0, 2) },
      { runId: 'r1', index: 0, type: 'rows', offset: 2, rows: rowsOf(2, 1) },
    ]);
    expect(s.results).toHaveLength(1);
    expect(s.results[0]).toMatchObject({ index: 0, sql: 'SELECT a', status: 'running', columns: [col('a')], rows: rowsOf(0, 3) });
    const d = applyResultEvent(s, { runId: 'r1', index: 0, type: 'done', rowCount: 3, hasMore: true, elapsedMs: 12 });
    expect(d.results[0]).toMatchObject({ status: 'rows', hasMore: true, loadingMore: false, elapsedMs: 12, rows: rowsOf(0, 3) });
    expect(d.running).toBe(true);
  });

  it('keeps the server’s notEditable on the result', () => {
    const s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a UNION SELECT b', columns: [col('a')], notEditable: 'set-operation' },
      { runId: 'r1', index: 1, type: 'columns', sql: 'SELECT a', columns: [col('a')] },
    ]);
    expect(s.results[0].notEditable).toBe('set-operation');
    expect(s.results[1].notEditable).toBeUndefined();
  });

  it('keeps cell shapes as the server encoded them (NULL, long text, binary hex)', () => {
    const cells: DbCell[] = [null, { kind: 'text', preview: 'abc', bytes: 70000, truncated: true }, { kind: 'binary', preview: '01', bytes: 1, truncated: false }, '12', 3];
    const s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT *', columns: [col('a')] },
      { runId: 'r1', index: 0, type: 'rows', offset: 0, rows: [cells] },
    ]);
    expect(s.results[0].rows[0]).toEqual(cells);
  });

  it('ok and error set their status; results stay ordered by index', () => {
    const s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'ok', affectedRows: 3, info: 'Rows matched: 3', elapsedMs: 5 },
      { runId: 'r1', index: 1, type: 'error', message: 'Cancelled.' },
    ]);
    expect(s.results.map((r) => [r.index, r.status])).toEqual([[0, 'ok'], [1, 'error']]);
    expect(s.results[0]).toMatchObject({ affectedRows: 3, info: 'Rows matched: 3', elapsedMs: 5 });
    expect(s.results[1].message).toBe('Cancelled.');
  });

  it('end clears running and records cancelled', () => {
    expect(applyResultEvent(running(), { runId: 'r1', type: 'end', cancelled: true })).toMatchObject({ running: false, cancelled: true });
    expect(applyResultEvent(running(), { runId: 'r1', type: 'end', cancelled: false })).toMatchObject({ running: false, cancelled: false });
  });

  it('ignores events of another runId (same state object back)', () => {
    const s = running('r1');
    expect(applyResultEvent(s, { runId: 'r2', type: 'end', cancelled: true })).toBe(s);
    expect(applyResultEvent(s, { runId: 'r2', index: 0, type: 'error', message: 'x' })).toBe(s);
    const idle = EMPTY_RUN;
    expect(applyResultEvent(idle, { runId: 'r1', type: 'end', cancelled: false })).toBe(idle);
  });

  it('fetchMore stream (F7): rows at offset append, done carries the cumulative count, loadingMore clears', () => {
    let s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a', columns: [col('a')] },
      { runId: 'r1', index: 0, type: 'rows', offset: 0, rows: rowsOf(0, 500) },
      { runId: 'r1', index: 0, type: 'done', rowCount: 500, hasMore: true, elapsedMs: 1 },
      { runId: 'r1', type: 'end', cancelled: false },
    ]);
    s = { ...s, results: s.results.map((r) => ({ ...r, loadingMore: true })) };
    const before = s.results[0].rows;
    s = applyResultEvent(s, { runId: 'r1', index: 0, type: 'rows', offset: 500, rows: rowsOf(500, 200) });
    expect(s.results[0]).toMatchObject({ status: 'rows', loadingMore: true, columns: [col('a')] });
    expect(s.results[0].rows).toHaveLength(700);
    expect(s.results[0].rows[699]).toEqual([699]);
    expect(before).toHaveLength(500); // the previous snapshot is not mutated
    s = applyResultEvent(s, { runId: 'r1', index: 0, type: 'done', rowCount: 700, hasMore: false, elapsedMs: 2 });
    expect(s.results[0]).toMatchObject({ status: 'rows', loadingMore: false, hasMore: false });
    expect(s.results[0].rows).toHaveLength(700);
    expect(s.running).toBe(false);
  });

  it('a stray columns event during Load more does not reset the loaded rows', () => {
    let s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a', columns: [col('a')] },
      { runId: 'r1', index: 0, type: 'rows', offset: 0, rows: rowsOf(0, 3) },
      { runId: 'r1', index: 0, type: 'done', rowCount: 3, hasMore: true, elapsedMs: 1 },
    ]);
    s = { ...s, results: s.results.map((r) => ({ ...r, loadingMore: true })) };
    s = applyResultEvent(s, { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a', columns: [col('a')] });
    expect(s.results[0].rows).toHaveLength(3);
  });

  it('an error during Load more keeps the loaded rows and reports the message', () => {
    let s = reduce(running(), [
      { runId: 'r1', index: 0, type: 'columns', sql: 'SELECT a', columns: [col('a')] },
      { runId: 'r1', index: 0, type: 'rows', offset: 0, rows: rowsOf(0, 3) },
      { runId: 'r1', index: 0, type: 'done', rowCount: 3, hasMore: true, elapsedMs: 1 },
      { runId: 'r1', type: 'end', cancelled: false },
    ]);
    s = { ...s, results: s.results.map((r) => ({ ...r, loadingMore: true })) };
    s = applyResultEvent(s, { runId: 'r1', index: 0, type: 'error', message: 'Lost connection.' });
    expect(s.results[0]).toMatchObject({ status: 'rows', loadingMore: false, hasMore: true, message: 'Lost connection.' });
    expect(s.results[0].rows).toHaveLength(3);
  });
});

// ---- RunStore / DbRunRegistry over a fake socket ----

type Handler = (...args: unknown[]) => void;
class FakeSocket {
  connected = true;
  handlers = new Map<string, Set<Handler>>();
  emitted: Array<{ event: string; payload: Record<string, unknown>; ack?: (a: unknown) => void }> = [];
  on(event: string, fn: Handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn: Handler) {
    this.handlers.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, payload: Record<string, unknown>, ack?: (a: unknown) => void) {
    this.emitted.push({ event, payload, ack });
    return this;
  }
  fire(event: string, ...args: unknown[]) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  count(event: string) {
    return this.handlers.get(event)?.size ?? 0;
  }
  last(event: string) {
    return [...this.emitted].reverse().find((e) => e.event === event)!;
  }
}

let socket: FakeSocket;
let registry: DbRunRegistry;
beforeEach(() => {
  socket = new FakeSocket();
  registry = new DbRunRegistry(socket as never, 'win-1');
});

describe('RunStore.run', () => {
  it('emits db:run with tabId, windowId, a fresh UUID runId, statements and confirmed; resets results', async () => {
    const store = registry.storeFor('tab-1');
    const p1 = store.run(['SELECT 1']);
    const first = socket.last('db:run');
    expect(first.payload).toEqual({ tabId: 'tab-1', windowId: 'win-1', runId: expect.stringMatching(UUID), statements: ['SELECT 1'], confirmed: false });
    expect(store.getSnapshot()).toMatchObject({ runId: first.payload.runId, running: true, results: [] });
    first.ack!({ ok: true });
    await expect(p1).resolves.toEqual({ ok: true });
    socket.fire('db:result', { runId: first.payload.runId, index: 0, type: 'error', message: 'boom' });
    socket.fire('db:result', { runId: first.payload.runId, type: 'end', cancelled: false });
    expect(store.getSnapshot().results).toHaveLength(1);

    void store.run(['SELECT 2']);
    const second = socket.last('db:run');
    expect(second.payload.runId).not.toBe(first.payload.runId);
    expect(store.getSnapshot().results).toEqual([]);
  });

  it('a table tab runs without statements', () => {
    void registry.storeFor('tab-t').run();
    expect(socket.last('db:run').payload).toMatchObject({ tabId: 'tab-t', statements: undefined, confirmed: false });
  });

  it('runTable sends the table query and remembers it for Refresh and reload', async () => {
    const store = registry.storeFor('tab-t');
    expect(store.lastTable()).toEqual({});
    const q = { filter: 'id > 1', orderBy: { column: 'name', dir: 'desc' as const } };
    const p = store.runTable(q);
    expect(socket.last('db:run').payload).toEqual({
      tabId: 'tab-t', windowId: 'win-1', runId: expect.stringMatching(UUID), statements: undefined, confirmed: false, table: q,
    });
    // Kept only once the server accepts it.
    expect(store.lastTable()).toEqual({});
    q.filter = 'changed later';
    socket.last('db:run').ack!({ ok: true });
    await expect(p).resolves.toEqual({ ok: true });
    expect(store.lastTable()).toEqual({ filter: 'id > 1', orderBy: { column: 'name', dir: 'desc' } });
    socket.fire('db:result', { runId: socket.last('db:run').payload.runId, type: 'end', cancelled: false });
    void store.runTable(store.lastTable());
    expect(socket.last('db:run').payload.table).toEqual({ filter: 'id > 1', orderBy: { column: 'name', dir: 'desc' } });
  });

  it('a refused filter or sort isn’t kept: Refresh runs the last accepted query', async () => {
    const store = registry.storeFor('tab-t');
    void store.runTable({ filter: 'id > 1' });
    socket.last('db:run').ack!({ ok: true });
    await Promise.resolve();
    socket.fire('db:result', { runId: socket.last('db:run').payload.runId, type: 'end', cancelled: false });
    const refused = store.runTable({ filter: 'x INTO OUTFILE', orderBy: { column: 'nope', dir: 'asc' } });
    socket.last('db:run').ack!({ ok: false, error: 'The filter can only read data.' });
    await refused;
    expect(store.lastTable()).toEqual({ filter: 'id > 1' });
  });

  it('runTable follows run’s rules: busy, closed, disconnected and the filter limit refuse without sending', async () => {
    const store = registry.storeFor('tab-t');
    void store.runTable({});
    expect((await store.runTable({ filter: 'x' })).ok).toBe(false);
    expect(store.lastTable()).toEqual({});
    const long = registry.storeFor('tab-l');
    await expect(long.runTable({ filter: 'x'.repeat(FILTER_MAX_CHARS + 1) })).resolves.toEqual({ ok: false, error: `The filter is longer than ${FILTER_MAX_CHARS} characters.` });
    const off = registry.storeFor('tab-o');
    socket.connected = false;
    expect((await off.runTable({})).ok).toBe(false);
    socket.connected = true;
    registry.drop('tab-o');
    expect(await off.runTable({})).toEqual({ ok: false, error: 'This tab is closed.' });
    expect(socket.emitted.filter((e) => e.event === 'db:run')).toHaveLength(1);
    expect(FILTER_MAX_CHARS).toBe(4096);
  });

  it('an error refusal leaves running false', async () => {
    const store = registry.storeFor('tab-1');
    const p = store.run(['SELECT 1']);
    socket.last('db:run').ack!({ ok: false, error: 'A statement is already running in this console.' });
    await expect(p).resolves.toEqual({ ok: false, error: 'A statement is already running in this console.' });
    expect(store.getSnapshot().running).toBe(false);
  });

  it('refuses locally past the server limits, without emitting', async () => {
    const store = registry.storeFor('tab-1');
    await expect(store.run(Array(101).fill('SELECT 1'))).resolves.toEqual({ ok: false, error: 'A run can hold at most 100 statements.' });
    expect(socket.emitted).toHaveLength(0);
  });

  it('refuses while a run is in flight, and while disconnected', async () => {
    const store = registry.storeFor('tab-1');
    void store.run(['SELECT 1']);
    expect((await store.run(['SELECT 2'])).ok).toBe(false);
    expect(socket.emitted.filter((e) => e.event === 'db:run')).toHaveLength(1);

    const other = registry.storeFor('tab-2');
    socket.connected = false;
    expect((await other.run(['SELECT 1'])).ok).toBe(false);
    expect(socket.emitted.filter((e) => e.event === 'db:run')).toHaveLength(1);
  });

  it('notifies subscribers and stops after unsubscribe', () => {
    const store = registry.storeFor('tab-1');
    const fn = vi.fn();
    const off = store.subscribe(fn);
    void store.run(['SELECT 1']);
    expect(fn).toHaveBeenCalled();
    fn.mockClear();
    off();
    socket.fire('db:result', { runId: store.getSnapshot().runId, type: 'end', cancelled: false });
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('prod confirmation', () => {
  const writes = ['DELETE FROM t'];
  const script = ['SELECT 1', 'DELETE FROM t'];
  const text = 'SELECT 1;\nDELETE FROM t;';

  async function askConfirm() {
    const store = registry.storeFor('tab-1');
    store.setText(text);
    const p = store.run(script);
    const ack: DbRunAck = { ok: false, confirm: { target: 'Prod', statements: writes } };
    socket.last('db:run').ack!(ack);
    await expect(p).resolves.toEqual(ack);
    return store;
  }

  it('a confirm refusal leaves running false and holds the exact statements and text it asked about', async () => {
    const store = await askConfirm();
    expect(store.getSnapshot()).toMatchObject({
      running: false,
      pendingConfirm: { target: 'Prod', writes, statements: script, text },
    });
  });

  it('runConfirmed() resends exactly that script with confirmed: true', async () => {
    const store = await askConfirm();
    void store.runConfirmed();
    expect(socket.last('db:run').payload).toMatchObject({ statements: script, confirmed: true, tabId: 'tab-1' });
    expect(store.getSnapshot().pendingConfirm).toBeNull();
  });

  it('run(statements, true) only goes out for the statements that were confirmed', async () => {
    const store = await askConfirm();
    const n = socket.emitted.length;
    const r = await store.run(['SELECT 1', 'DROP TABLE t'], true);
    expect(r.ok).toBe(false);
    expect(socket.emitted).toHaveLength(n);
  });

  it('editing the text after the ack discards the pending confirmation: a confirmed resend is impossible', async () => {
    const store = await askConfirm();
    store.setText(`${text}\nDROP TABLE users;`);
    expect(store.getSnapshot().pendingConfirm).toBeNull();
    const n = socket.emitted.length;
    expect((await store.runConfirmed()).ok).toBe(false);
    expect((await store.run(script, true)).ok).toBe(false);
    expect(socket.emitted).toHaveLength(n);
    expect(socket.emitted.some((e) => e.payload.confirmed === true)).toBe(false);
  });

  it('an edit between the run and its ack never yields a pending confirmation', async () => {
    const store = registry.storeFor('tab-1');
    store.setText(text);
    const p = store.run(script);
    store.setText(`${text} -- edited`);
    socket.last('db:run').ack!({ ok: false, confirm: { target: 'Prod', statements: writes } });
    await p;
    expect(store.getSnapshot().pendingConfirm).toBeNull();
    expect((await store.runConfirmed()).ok).toBe(false);
  });

  it('a confirmed run without any prior ask is refused locally', async () => {
    const store = registry.storeFor('tab-1');
    expect((await store.run(script, true)).ok).toBe(false);
    expect(socket.emitted).toHaveLength(0);
  });

  it('dismissConfirm clears it', async () => {
    const store = await askConfirm();
    store.dismissConfirm();
    expect(store.getSnapshot().pendingConfirm).toBeNull();
  });
});

describe('fetchMore and cancel', () => {
  async function withPage(store = registry.storeFor('tab-1')) {
    const p = store.run(['SELECT a FROM t']);
    const { runId } = socket.last('db:run').payload as { runId: string };
    socket.last('db:run').ack!({ ok: true });
    await p;
    for (const e of [
      { runId, index: 0, type: 'columns', sql: 'SELECT a FROM t', columns: [col('a')] },
      { runId, index: 0, type: 'rows', offset: 0, rows: rowsOf(0, 500) },
      { runId, index: 0, type: 'done', rowCount: 500, hasMore: true, elapsedMs: 1 },
      { runId, type: 'end', cancelled: false },
    ]) socket.fire('db:result', e);
    return { store, runId };
  }

  it('fetchMore sets loadingMore until done and emits db:fetch-more', async () => {
    const { store, runId } = await withPage();
    const p = store.fetchMore(0);
    expect(socket.last('db:fetch-more').payload).toEqual({ tabId: 'tab-1', runId, index: 0 });
    expect(store.getSnapshot().results[0].loadingMore).toBe(true);
    socket.last('db:fetch-more').ack!({ ok: true } satisfies DbSimpleAck);
    await expect(p).resolves.toEqual({ ok: true });
    socket.fire('db:result', { runId, index: 0, type: 'rows', offset: 500, rows: rowsOf(500, 10) });
    expect(store.getSnapshot().results[0].loadingMore).toBe(true);
    socket.fire('db:result', { runId, index: 0, type: 'done', rowCount: 510, hasMore: false, elapsedMs: 1 });
    expect(store.getSnapshot().results[0]).toMatchObject({ loadingMore: false, hasMore: false, status: 'rows' });
    expect(store.getSnapshot().results[0].rows).toHaveLength(510);
  });

  it('a refused fetchMore clears loadingMore', async () => {
    const { store } = await withPage();
    const p = store.fetchMore(0);
    socket.last('db:fetch-more').ack!({ ok: false, error: 'This result is out of date. Run it again.' });
    await expect(p).resolves.toEqual({ ok: false, error: 'This result is out of date. Run it again.' });
    expect(store.getSnapshot().results[0].loadingMore).toBe(false);
  });

  it('fetchMore refuses locally when there is nothing more or a load is in flight', async () => {
    const { store } = await withPage();
    expect((await store.fetchMore(3)).ok).toBe(false);
    void store.fetchMore(0);
    const n = socket.emitted.length;
    expect((await store.fetchMore(0)).ok).toBe(false);
    expect(socket.emitted).toHaveLength(n);
  });

  it('run refuses during a Load more, keeping the loaded rows and the in-flight run', async () => {
    const { store, runId } = await withPage();
    void store.fetchMore(0);
    const n = socket.emitted.length;
    expect(await store.run(['SELECT 2'])).toEqual({ ok: false, error: 'A statement is already running in this console.' });
    expect(socket.emitted).toHaveLength(n);
    expect(store.getSnapshot().runId).toBe(runId);
    expect(store.getSnapshot().results[0].rows).toHaveLength(500);
  });

    it('cancel emits db:cancel only while something runs', async () => {
    const store = registry.storeFor('tab-1');
    store.cancel();
    expect(socket.emitted).toHaveLength(0);
    void store.run(['SELECT SLEEP(5)']);
    const { runId } = socket.last('db:run').payload as { runId: string };
    store.cancel();
    expect(socket.last('db:cancel').payload).toEqual({ tabId: 'tab-1', runId });
  });

  it('cancel also stops a Load more', async () => {
    const { store, runId } = await withPage();
    void store.fetchMore(0);
    store.cancel();
    expect(socket.last('db:cancel').payload).toEqual({ tabId: 'tab-1', runId });
  });
});

describe('DbRunRegistry', () => {
  it('keeps one store per tab and routes events to the store whose run they belong to', () => {
    const a = registry.storeFor('tab-a');
    const b = registry.storeFor('tab-b');
    expect(registry.storeFor('tab-a')).toBe(a);
    void a.run(['SELECT 1']);
    const ra = socket.last('db:run').payload.runId as string;
    void b.run(['SELECT 2']);
    const rb = socket.last('db:run').payload.runId as string;
    socket.fire('db:result', { runId: rb, index: 0, type: 'ok', affectedRows: 1, info: '', elapsedMs: 1 });
    expect(a.getSnapshot().results).toEqual([]);
    expect(b.getSnapshot().results).toHaveLength(1);
    socket.fire('db:result', { runId: ra, type: 'end', cancelled: true });
    expect(a.getSnapshot()).toMatchObject({ running: false, cancelled: true });
    expect(b.getSnapshot().running).toBe(true);
  });

  it('an `ok` statement (a write or DDL) of a store’s run is reported with its tab; rows and other runs are not', () => {
    const onWrite = vi.fn();
    const r = new DbRunRegistry(socket as never, 'win-1', onWrite);
    const a = r.storeFor('tab-a');
    void a.run(['SELECT 1; ALTER TABLE t ADD c INT']);
    const runId = socket.last('db:run').payload.runId as string;
    socket.fire('db:result', { runId, index: 0, type: 'columns', sql: 'SELECT 1', columns: [col('a')] });
    socket.fire('db:result', { runId, index: 0, type: 'done', rowCount: 0, hasMore: false, elapsedMs: 1 });
    socket.fire('db:result', { runId: 'other', index: 1, type: 'ok', affectedRows: 0, info: '', elapsedMs: 1 });
    expect(onWrite).not.toHaveBeenCalled();
    socket.fire('db:result', { runId, index: 1, type: 'ok', affectedRows: 0, info: '', elapsedMs: 1 });
    expect(onWrite).toHaveBeenCalledExactlyOnceWith('tab-a');
    r.dispose();
  });

  it('listens with a single db:result listener', () => {
    registry.storeFor('a');
    registry.storeFor('b');
    expect(socket.count('db:result')).toBe(1);
  });

  it('drop frees the store, cancels its run, and a late event for it is ignored', () => {
    const a = registry.storeFor('tab-a');
    void a.run(['SELECT SLEEP(9)']);
    const runId = socket.last('db:run').payload.runId as string;
    registry.drop('tab-a');
    expect(socket.last('db:cancel').payload).toEqual({ tabId: 'tab-a', runId });
    expect(a.getSnapshot()).toEqual(EMPTY_RUN);
    socket.fire('db:result', { runId, index: 0, type: 'error', message: 'late' });
    expect(a.getSnapshot()).toEqual(EMPTY_RUN);
    expect(registry.storeFor('tab-a')).not.toBe(a);
  });

  it('a dropped store resolves its pending ack and refuses new work', async () => {
    const a = registry.storeFor('tab-a');
    const p = a.run(['SELECT 1']);
    registry.drop('tab-a');
    expect((await p).ok).toBe(false);
    expect((await a.run(['SELECT 1'])).ok).toBe(false);
  });

  it('a lost connection settles running stores and pending acks', async () => {
    const a = registry.storeFor('tab-a');
    const p = a.run(['SELECT 1', 'SELECT 2']);
    const runId = socket.last('db:run').payload.runId as string;
    socket.fire('db:result', { runId, index: 0, type: 'columns', sql: 'SELECT 1', columns: [col('a')] });
    socket.fire('disconnect');
    await expect(p).resolves.toMatchObject({ ok: false });
    expect(a.getSnapshot().running).toBe(false);
    expect(a.getSnapshot().results[0]).toMatchObject({
      status: 'error',
      message: 'Connection lost. The statement may have run, so check before you run it again.',
    });
    // A late ack after the loss changes nothing.
    socket.last('db:run').ack!({ ok: true });
    expect(a.getSnapshot().running).toBe(false);
  });

  it('dispose removes the listeners and frees every store', () => {
    const a = registry.storeFor('tab-a');
    registry.dispose();
    expect(socket.count('db:result')).toBe(0);
    expect(socket.count('disconnect')).toBe(0);
    expect(a.getSnapshot()).toEqual(EMPTY_RUN);
  });
});

describe('DbRunRegistry edit stores', () => {
  it('editsFor keeps one store per (tab, runId, index)', () => {
    const a = registry.editsFor('tab-a', 'r1', 0);
    expect(registry.editsFor('tab-a', 'r1', 0)).toBe(a);
    expect(registry.editsFor('tab-a', 'r1', 1)).not.toBe(a);
    expect(registry.editsFor('tab-b', 'r1', 0)).not.toBe(a);
  });

  it('a new run of the tab drops the old run’s stores and their pending changes when it starts', () => {
    const old0 = registry.editsFor('tab-a', 'r1', 0);
    const old1 = registry.editsFor('tab-a', 'r1', 1);
    const other = registry.editsFor('tab-b', 'r1', 0);
    old0.update((p) => addRow(p, 'n1'));
    other.update((p) => addRow(p, 'n1'));
    const fn = vi.fn();
    registry.subscribePending(fn);
    void registry.storeFor('tab-a').run(['SELECT 1']);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(old0.getSnapshot().pending).toBe(NO_EDITS);
    expect(old1.getSnapshot().pending).toBe(NO_EDITS);
    // A dropped store's late edit counts nowhere.
    old0.update((p) => addRow(p, 'n2'));
    expect(registry.pendingTabs()).toEqual(new Set(['tab-b']));
    expect(other.getSnapshot().pending.added).toHaveLength(1);
    const runId = socket.last('db:run').payload.runId as string;
    const fresh = registry.editsFor('tab-a', runId, 0);
    expect(fresh).not.toBe(old0);
    expect(fresh.getSnapshot().pending).toBe(NO_EDITS);
  });

  it('a table run (runTable) drops the old run’s stores when it starts, like run', () => {
    const old = registry.editsFor('tab-a', 'r1', 0);
    old.update((p) => addRow(p, 'n1'));
    expect(registry.pendingTabs()).toEqual(new Set(['tab-a']));
    void registry.storeFor('tab-a').runTable({ filter: 'id > 1' });
    expect(old.getSnapshot().pending).toBe(NO_EDITS);
    expect(registry.pendingTabs().size).toBe(0);
  });

  it('editsFor (called in render) only looks up or creates: it never disposes or notifies', () => {
    const old0 = registry.editsFor('tab-a', 'r1', 0);
    old0.update((p) => addRow(p, 'n1'));
    const fn = vi.fn();
    registry.subscribePending(fn);
    const fresh = registry.editsFor('tab-a', 'r2', 0);
    expect(fresh).not.toBe(old0);
    expect(fn).not.toHaveBeenCalled();
    expect(old0.getSnapshot().pending.added).toHaveLength(1);
  });

  it('pendingTabs follows the stores becoming non-empty and empty; subscribePending fires on each change', () => {
    const fn = vi.fn();
    const off = registry.subscribePending(fn);
    const empty = registry.pendingTabs();
    expect(empty.size).toBe(0);
    const s0 = registry.editsFor('tab-a', 'r1', 0);
    const s1 = registry.editsFor('tab-a', 'r1', 1);
    expect(fn).not.toHaveBeenCalled();
    s0.update((p) => addRow(p, 'n1'));
    const one = registry.pendingTabs();
    expect(one).toEqual(new Set(['tab-a']));
    expect(fn).toHaveBeenCalledTimes(1);
    // Still pending: same snapshot, no notification.
    s1.update((p) => addRow(p, 'n1'));
    expect(registry.pendingTabs()).toBe(one);
    s0.setSubmitting(true);
    expect(fn).toHaveBeenCalledTimes(1);
    s0.reset();
    expect(registry.pendingTabs()).toBe(one);
    s1.update((p) => revertRows(p, [], ['n1']));
    expect(registry.pendingTabs().size).toBe(0);
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    s0.update((p) => addRow(p, 'n9'));
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('drop(tabId) drops its edit stores and clears it from pendingTabs', () => {
    const s = registry.editsFor('tab-a', 'r1', 0);
    s.update((p) => addRow(p, 'n1'));
    registry.editsFor('tab-b', 'r1', 0).update((p) => addRow(p, 'n1'));
    const fn = vi.fn();
    registry.subscribePending(fn);
    registry.drop('tab-a');
    expect(registry.pendingTabs()).toEqual(new Set(['tab-b']));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().pending).toBe(NO_EDITS);
    expect(registry.editsFor('tab-a', 'r1', 0)).not.toBe(s);
  });

  it('a store saved after its tab was dropped reports the write with the data source it was made for', () => {
    const onWrite = vi.fn();
    const r = new DbRunRegistry(socket as never, 'win-1', onWrite);
    const s = r.editsFor('tab-a', 'r1', 0, 'ds-1');
    s.update((p) => addRow(p, 'n1'));
    r.drop('tab-a');
    s.saved();
    expect(onWrite).toHaveBeenCalledExactlyOnceWith('tab-a', 'ds-1');
    r.dispose();
  });

  it('drop of a tab with edit stores but no run store still drops them', () => {
    const s = registry.editsFor('tab-x', 'r1', 0);
    s.update((p) => addRow(p, 'n1'));
    registry.drop('tab-x');
    expect(registry.pendingTabs().size).toBe(0);
    expect(s.getSnapshot().pending).toBe(NO_EDITS);
  });

  it('dispose drops every edit store and clears pendingTabs', () => {
    const s = registry.editsFor('tab-a', 'r1', 0);
    s.update((p) => addRow(p, 'n1'));
    const fn = vi.fn();
    registry.subscribePending(fn);
    registry.dispose();
    expect(registry.pendingTabs().size).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().pending).toBe(NO_EDITS);
  });

  it('a saved edit store reports a write for its tab (its source forgets its table details)', () => {
    const onWrite = vi.fn();
    const r = new DbRunRegistry(socket as never, 'win-1', onWrite);
    const s = r.editsFor('tab-a', 'r1', 0);
    s.update((p) => addRow(p, 'n1'));
    s.saved();
    expect(onWrite).toHaveBeenCalledExactlyOnceWith('tab-a', undefined);
    expect(r.pendingTabs().size).toBe(0);
    r.dispose();
  });
});
