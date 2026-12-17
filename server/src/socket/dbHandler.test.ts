import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'socket.io';
import type {
  ClientToServerEvents, DbFetchMoreRequest, DbResultEvent, DbRunRequest, DbTxEndRequest, DbTxModeRequest, DbTxState, ServerToClientEvents,
} from '@argus/shared';
import { FILTER_MAX_CHARS, RUN_STATEMENTS_MAX_BYTES } from '../services/db/limits.js';
import { attachDbSocketHandlers, BETA_OFF, type DbSocketDeps } from './dbHandler.js';
import { RENDERER_ONLY } from '../middleware/dbRendererGate.js';
import type { DbResultSink } from '../services/db/ConsoleService.js';

type Handler = (...args: unknown[]) => unknown;

/** A socket that records listeners and what was emitted to it. */
/** `null`: no socket.data at all. 'local': the Argus window (on this Mac, renderer secret presented). */
function fakeSocket(given: Record<string, unknown> | null | 'local' = 'local') {
  const data = given === 'local' ? { exposedRequest: false, dbRenderer: true } : (given ?? undefined);
  const handlers = new Map<string, Handler[]>();
  const emitted: Array<[string, unknown]> = [];
  const socket = {
    id: `s${Math.random()}`,
    data,
    on(ev: string, fn: Handler) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); return socket; },
    listeners(ev: string) { return handlers.get(ev) ?? []; },
    emit(ev: string, payload: unknown) { emitted.push([ev, payload]); return true; },
  };
  const trigger = async (ev: string, ...args: unknown[]): Promise<void> => {
    for (const fn of handlers.get(ev) ?? []) await fn(...args);
  };
  return { socket: socket as unknown as Socket<ClientToServerEvents, ServerToClientEvents>, emitted, trigger, listeners: socket.listeners };
}

const TX_STATE: DbTxState = { open: false, since: null, manual: true, seq: 2 };

function fakeConsoles() {
  const txCalls = { mode: [] as DbTxModeRequest[], end: [] as DbTxEndRequest[] };
  const calls = { run: [] as Array<[DbRunRequest, DbResultSink]>, fetchMore: [] as Array<[DbFetchMoreRequest, DbResultSink]>, cancel: [] as Array<[string, string]>, dropSink: [] as DbResultSink[] };
  const consoles: DbSocketDeps['consoles'] = {
    run: async (req, sink) => { calls.run.push([req, sink]); return { ok: true }; },
    fetchMore: async (req, sink) => { calls.fetchMore.push([req, sink]); return { ok: true }; },
    cancel: async (tabId, runId) => { calls.cancel.push([tabId, runId]); },
    dropSink: (sink) => { calls.dropSink.push(sink); },
    setTxMode: async (req) => { txCalls.mode.push(req); return { ok: true, state: TX_STATE }; },
    endTx: async (req) => { txCalls.end.push(req); return { ok: true, state: TX_STATE }; },
  };
  return { consoles, calls, txCalls };
}

/** The handshake already ran the gate; the handlers read `socket.data.dbRenderer`. */
const rendererGate: DbSocketDeps['rendererGate'] = { allows: () => true };

const TAB = '0b7a4c1e-6d1f-4f3a-9a52-2f6c1c1d9e10';
const RUN = '5d2e9a8b-1c3f-4e6d-8a7b-9c0d1e2f3a4b';
const okRun = { tabId: TAB, windowId: 'w_1', runId: RUN, statements: ['SELECT 1'] };

async function ackOf(trigger: (ev: string, ...a: unknown[]) => Promise<void>, ev: string, payload: unknown): Promise<unknown> {
  let got: unknown = 'no ack';
  await trigger(ev, payload, (a: unknown) => { got = a; });
  return got;
}

test('db: a local socket gets db:run, db:fetch-more and db:cancel listeners', () => {
  const s = fakeSocket({ exposedRequest: false });
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles: fakeConsoles().consoles });
  for (const ev of ['db:run', 'db:fetch-more', 'db:cancel']) assert.equal(s.listeners(ev).length, 1, ev);
});

test('db: an exposed or unknown socket gets no db listeners (fail closed)', () => {
  for (const data of [{ exposedRequest: true }, {}, null]) {
    const s = fakeSocket(data);
    attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles: fakeConsoles().consoles });
    for (const ev of ['db:run', 'db:fetch-more', 'db:cancel', 'disconnect']) assert.equal(s.listeners(ev).length, 0, `${ev} ${JSON.stringify(data)}`);
  }
});

test('db: beta off refuses every event and never calls the service', async () => {
  const s = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => false, consoles });
  assert.equal(BETA_OFF, 'Databases are a beta feature that is switched off.');
  assert.deepEqual(await ackOf(s.trigger, 'db:run', okRun), { ok: false, error: BETA_OFF });
  assert.deepEqual(await ackOf(s.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 0 }), { ok: false, error: BETA_OFF });
  await s.trigger('db:cancel', { tabId: TAB, runId: RUN });
  assert.deepEqual(calls, { run: [], fetchMore: [], cancel: [], dropSink: [] });
});

test('db: a valid run reaches the service with a clean request and acks its answer', async () => {
  const s = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...okRun, confirmed: true, extra: 'x' }), { ok: true });
  assert.deepEqual(calls.run[0][0], { ...okRun, confirmed: true });
  // Table tabs send no statements; confirmed is only ever literally true.
  await ackOf(s.trigger, 'db:run', { tabId: TAB, windowId: 'w_1', runId: RUN });
  assert.deepEqual(calls.run[1][0], { tabId: TAB, windowId: 'w_1', runId: RUN, statements: undefined, confirmed: false });
  assert.deepEqual(await ackOf(s.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 2 }), { ok: true });
  assert.deepEqual(calls.fetchMore[0][0], { tabId: TAB, runId: RUN, index: 2 });
  await s.trigger('db:cancel', { tabId: TAB, runId: RUN });
  assert.deepEqual(calls.cancel, [[TAB, RUN]]);
});

test('db: malformed payloads never throw and never call the service', async () => {
  const s = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const badRuns: unknown[] = [
    null, undefined, 'str', 42, [], {},
    { ...okRun, tabId: 7 }, { ...okRun, tabId: '../x' }, { ...okRun, tabId: 'a'.repeat(65) },
    { ...okRun, windowId: null }, { ...okRun, windowId: 'w 1' }, { ...okRun, runId: {} },
    { ...okRun, statements: 'SELECT 1' }, { ...okRun, statements: [1] }, { ...okRun, statements: ['SELECT 1', null] },
    { ...okRun, statements: Array(101).fill('SELECT 1') }, { ...okRun, statements: ['x'.repeat(RUN_STATEMENTS_MAX_BYTES)] },
    { ...okRun, confirmed: 'yes' },
  ];
  for (const p of badRuns) {
    const ack = await ackOf(s.trigger, 'db:run', p) as { ok: boolean; error?: string };
    assert.equal(ack.ok, false, JSON.stringify(p)?.slice(0, 80));
    assert.equal(typeof ack.error, 'string');
  }
  const badMore: unknown[] = [null, {}, { tabId: TAB, runId: RUN }, { tabId: TAB, runId: RUN, index: -1 }, { tabId: TAB, runId: RUN, index: 1.5 }, { tabId: TAB, runId: RUN, index: '0' }, { tabId: 1, runId: RUN, index: 0 }, { tabId: TAB, runId: RUN, index: 100 }];
  for (const p of badMore) assert.equal((await ackOf(s.trigger, 'db:fetch-more', p) as { ok: boolean }).ok, false, JSON.stringify(p));
  for (const p of [null, 'x', {}, { tabId: TAB }, { tabId: TAB, runId: 5 }]) await s.trigger('db:cancel', p);
  // A missing or non-function ack is replaced by a no-op: no throw, and still no service call for a bad payload.
  await s.trigger('db:run', { ...okRun, tabId: 7 });
  await s.trigger('db:run', { ...okRun, tabId: 7 }, 'not a function');
  await s.trigger('db:fetch-more', null);
  assert.deepEqual(calls, { run: [], fetchMore: [], cancel: [], dropSink: [] });
  // A valid run with no ack still runs.
  await s.trigger('db:run', okRun);
  assert.equal(calls.run.length, 1);
});

test('db: a table query reaches the service clean; a bad one is refused', async () => {
  const s = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const tableRun = { tabId: TAB, windowId: 'w_1', runId: RUN };
  const sent = async (table: unknown) => {
    assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...tableRun, table }), { ok: true }, JSON.stringify(table));
    return calls.run.at(-1)![0].table;
  };
  assert.deepEqual(await sent({ filter: 'id > 1', orderBy: { column: 'name', dir: 'desc' }, extra: 1 }), { filter: 'id > 1', orderBy: { column: 'name', dir: 'desc' } });
  assert.deepEqual(await sent({ orderBy: { column: 'a', dir: 'asc', x: 2 } }), { orderBy: { column: 'a', dir: 'asc' } });
  assert.deepEqual(await sent({ filter: 'x'.repeat(FILTER_MAX_CHARS) }), { filter: 'x'.repeat(FILTER_MAX_CHARS) });
  // Whitespace only is no filter.
  assert.deepEqual(await sent({ filter: '  \n\t' }), {});
  assert.deepEqual(await sent({}), {});
  // Absent: no table key at all.
  await ackOf(s.trigger, 'db:run', tableRun);
  assert.equal('table' in calls.run.at(-1)![0], false);

  const before = calls.run.length;
  const bad: unknown[] = [
    'id > 1', 7, [], null,
    { filter: 7 }, { filter: 'x'.repeat(FILTER_MAX_CHARS + 1) },
    { orderBy: 'name' }, { orderBy: null }, { orderBy: { column: 'name' } }, { orderBy: { column: 'name', dir: 'up' } },
    { orderBy: { column: 'name', dir: 'DESC' } }, { orderBy: { column: '', dir: 'asc' } }, { orderBy: { column: 'c'.repeat(65), dir: 'asc' } },
    { orderBy: { column: 5, dir: 'asc' } },
  ];
  for (const table of bad) {
    const ack = await ackOf(s.trigger, 'db:run', { ...tableRun, table }) as { ok: boolean; error?: string };
    assert.deepEqual(ack, { ok: false, error: 'Couldn’t read the request. Reload the window and try again.' }, JSON.stringify(table)?.slice(0, 80));
  }
  assert.equal(calls.run.length, before);
});

test('db: a service that throws acks an error instead of killing the socket', async () => {
  const s = fakeSocket();
  const { consoles } = fakeConsoles();
  consoles.run = async () => { throw new Error('boom password=hunter2'); };
  consoles.fetchMore = async () => { throw new Error('boom'); };
  consoles.cancel = async () => { throw new Error('boom'); };
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const ack = await ackOf(s.trigger, 'db:run', okRun) as { ok: boolean; error: string };
  assert.equal(ack.ok, false);
  assert.doesNotMatch(ack.error, /hunter2|boom/);
  assert.equal((await ackOf(s.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 0 }) as { ok: boolean }).ok, false);
  await s.trigger('db:cancel', { tabId: TAB, runId: RUN });
});

test('db: db:result events reach only the issuing socket', async () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(a.socket, { rendererGate, isEnabled: () => true, consoles });
  attachDbSocketHandlers(b.socket, { rendererGate, isEnabled: () => true, consoles });
  await ackOf(a.trigger, 'db:run', okRun);
  const e: DbResultEvent = { runId: RUN, type: 'end', cancelled: false };
  calls.run[0][1].emit(e);
  assert.deepEqual(a.emitted, [['db:result', e]]);
  assert.deepEqual(b.emitted, []);
});

test("db: disconnect drops the socket's runs", async () => {
  const a = fakeSocket();
  const b = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(a.socket, { rendererGate, isEnabled: () => true, consoles });
  attachDbSocketHandlers(b.socket, { rendererGate, isEnabled: () => false, consoles });
  await ackOf(a.trigger, 'db:run', okRun);
  await ackOf(a.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 0 });
  await a.trigger('disconnect');
  assert.equal(calls.dropSink.length, 1);
  // One sink per socket: the run's and the fetch's are the same object, and it is the one dropped.
  assert.equal(calls.dropSink[0], calls.run[0][1]);
  assert.equal(calls.dropSink[0], calls.fetchMore[0][1]);
  // Even with the beta off, a disconnect still drops (so statements stop).
  await b.trigger('disconnect');
  assert.equal(calls.dropSink.length, 2);
  assert.notEqual(calls.dropSink[1], calls.dropSink[0]);
});

test('db: run size is capped in JSON bytes, under the socket buffer, with fixed copy', async () => {
  const s = fakeSocket();
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const tooLong = 'This script is too long to run in one go. Split it into smaller runs.';
  // 200 000 control characters: few chars, but each is 6 bytes once JSON-encoded (\u0001).
  assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...okRun, statements: ['\u0001'.repeat(200000)] }), { ok: false, error: tooLong });
  assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...okRun, statements: ['€'.repeat(RUN_STATEMENTS_MAX_BYTES / 3)] }), { ok: false, error: tooLong });
  // Exactly at the cap (JSON `["…"]` adds 4 bytes) still runs.
  await ackOf(s.trigger, 'db:run', { ...okRun, statements: ['x'.repeat(RUN_STATEMENTS_MAX_BYTES - 4)] });
  assert.equal(calls.run.length, 1);
  assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...okRun, tabId: 7 }), { ok: false, error: 'Couldn’t read the request. Reload the window and try again.' });
  // socket.io drops a message over maxHttpBufferSize (default 1e6 bytes) with the whole socket.
  assert.ok(RUN_STATEMENTS_MAX_BYTES + 128 * 1024 <= 1e6);
});

test('db events refuse a socket without the renderer secret', async () => {
  for (const data of [{ exposedRequest: false }, { exposedRequest: false, dbRenderer: false }, { exposedRequest: false, dbRenderer: 'true' }]) {
    const s = fakeSocket(data);
    const { consoles, calls } = fakeConsoles();
    attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
    assert.deepEqual(await ackOf(s.trigger, 'db:run', { ...okRun, confirmed: true }), { ok: false, error: RENDERER_ONLY }, JSON.stringify(data));
    assert.deepEqual(await ackOf(s.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 0 }), { ok: false, error: RENDERER_ONLY });
    await s.trigger('db:cancel', { tabId: TAB, runId: RUN });
    await s.trigger('disconnect');
    assert.deepEqual(calls, { run: [], fetchMore: [], cancel: [], dropSink: [] }, JSON.stringify(data));
    assert.deepEqual(s.emitted, []);
  }
});

test('db: a handler re-checks the renderer flag on every event', async () => {
  const s = fakeSocket({ exposedRequest: false, dbRenderer: true });
  const { consoles, calls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  (s.socket.data as { dbRenderer: boolean }).dbRenderer = false;
  assert.deepEqual(await ackOf(s.trigger, 'db:run', okRun), { ok: false, error: RENDERER_ONLY });
  assert.deepEqual(await ackOf(s.trigger, 'db:fetch-more', { tabId: TAB, runId: RUN, index: 0 }), { ok: false, error: RENDERER_ONLY });
  await s.trigger('db:cancel', { tabId: TAB, runId: RUN });
  assert.deepEqual(calls.run, []);
  assert.deepEqual(calls.fetchMore, []);
  assert.deepEqual(calls.cancel, []);
});

// ---- transactions: db:tx-mode / db:tx-end ----

const INVALID = 'Couldn’t read the request. Reload the window and try again.';
const okMode = { tabId: TAB, windowId: 'w_1', manual: true };
const okEnd = { tabId: TAB, windowId: 'w_1', action: 'commit' };

test('db: a local renderer socket gets db:tx-mode and db:tx-end listeners; an exposed one none', () => {
  const s = fakeSocket();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles: fakeConsoles().consoles });
  for (const ev of ['db:tx-mode', 'db:tx-end']) assert.equal(s.listeners(ev).length, 1, ev);
  const x = fakeSocket({ exposedRequest: true });
  attachDbSocketHandlers(x.socket, { rendererGate, isEnabled: () => true, consoles: fakeConsoles().consoles });
  for (const ev of ['db:tx-mode', 'db:tx-end']) assert.equal(x.listeners(ev).length, 0, ev);
});

test('db: a valid db:tx-mode / db:tx-end reaches the service with a fresh object and acks its answer', async () => {
  const s = fakeSocket();
  const { consoles, txCalls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const mode = { ...okMode, extra: 'x' };
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', mode), { ok: true, state: TX_STATE });
  assert.deepEqual(txCalls.mode, [{ tabId: TAB, windowId: 'w_1', manual: true }]);
  assert.notEqual(txCalls.mode[0], mode);
  await ackOf(s.trigger, 'db:tx-mode', { ...okMode, manual: false });
  assert.equal(txCalls.mode[1].manual, false);

  const end = { ...okEnd, confirmed: true, extra: 1 };
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', end), { ok: true, state: TX_STATE });
  assert.deepEqual(txCalls.end[0], { tabId: TAB, windowId: 'w_1', action: 'commit', confirmed: true });
  assert.notEqual(txCalls.end[0], end);
  await ackOf(s.trigger, 'db:tx-end', { ...okEnd, action: 'rollback' });
  assert.deepEqual(txCalls.end[1], { tabId: TAB, windowId: 'w_1', action: 'rollback', confirmed: false });
  // since: passed through when given (a finite number or null), absent when not.
  assert.equal('since' in txCalls.end[1], false);
  await ackOf(s.trigger, 'db:tx-end', { ...okEnd, since: 1234 });
  assert.equal(txCalls.end.at(-1)!.since, 1234);
  await ackOf(s.trigger, 'db:tx-end', { ...okEnd, since: null });
  assert.equal(txCalls.end.at(-1)!.since, null);
  // Only a literal true confirms.
  for (const confirmed of ['yes', 'true', 1, {}]) {
    await ackOf(s.trigger, 'db:tx-end', { ...okEnd, confirmed });
    assert.equal(txCalls.end.at(-1)!.confirmed, false, JSON.stringify(confirmed));
  }
});

test('db: malformed db:tx-mode / db:tx-end payloads are refused and never reach the service', async () => {
  const s = fakeSocket();
  const { consoles, txCalls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const badModes: unknown[] = [
    null, 'x', [], {}, { ...okMode, tabId: 7 }, { ...okMode, tabId: '../x' }, { ...okMode, windowId: 'w 1' },
    { ...okMode, windowId: undefined }, { ...okMode, manual: 'true' }, { ...okMode, manual: 1 }, { tabId: TAB, windowId: 'w_1' },
  ];
  for (const p of badModes) assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', p), { ok: false, error: INVALID }, JSON.stringify(p));
  const badEnds: unknown[] = [
    null, {}, { ...okEnd, tabId: 'a'.repeat(65) }, { ...okEnd, windowId: 5 },
    { ...okEnd, action: 'COMMIT' }, { ...okEnd, action: 'Rollback' }, { ...okEnd, action: 'end' }, { ...okEnd, action: '' },
    { ...okEnd, action: undefined }, { ...okEnd, action: ['commit'] }, { tabId: TAB, windowId: 'w_1' },
    { ...okEnd, since: '1000' }, { ...okEnd, since: Number.NaN }, { ...okEnd, since: Infinity }, { ...okEnd, since: {} }, { ...okEnd, since: false },
  ];
  for (const p of badEnds) assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', p), { ok: false, error: INVALID }, JSON.stringify(p));
  // No ack at all: no throw, still no call.
  await s.trigger('db:tx-end', { ...okEnd, action: 'end' });
  await s.trigger('db:tx-mode', null, 'not a function');
  assert.deepEqual(txCalls, { mode: [], end: [] });
});

test('db: beta off refuses db:tx-mode / db:tx-end with BETA_OFF and never calls the service', async () => {
  const s = fakeSocket();
  const { consoles, txCalls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => false, consoles });
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', okMode), { ok: false, error: BETA_OFF });
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', okEnd), { ok: false, error: BETA_OFF });
  assert.deepEqual(txCalls, { mode: [], end: [] });
});

test('db: db:tx-mode / db:tx-end refuse a socket without the renderer secret', async () => {
  for (const data of [{ exposedRequest: false }, { exposedRequest: false, dbRenderer: 'true' }]) {
    const s = fakeSocket(data);
    const { consoles, txCalls } = fakeConsoles();
    attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
    assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', okMode), { ok: false, error: RENDERER_ONLY }, JSON.stringify(data));
    assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', { ...okEnd, confirmed: true }), { ok: false, error: RENDERER_ONLY });
    assert.deepEqual(txCalls, { mode: [], end: [] });
  }
  // The flag is re-checked on every event, too.
  const s = fakeSocket();
  const { consoles, txCalls } = fakeConsoles();
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  (s.socket.data as { dbRenderer: boolean }).dbRenderer = false;
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', okMode), { ok: false, error: RENDERER_ONLY });
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', okEnd), { ok: false, error: RENDERER_ONLY });
  assert.deepEqual(txCalls, { mode: [], end: [] });
});

test('db: a db:tx-mode / db:tx-end that throws acks the fixed copy, never the error text', async () => {
  const s = fakeSocket();
  const { consoles } = fakeConsoles();
  consoles.setTxMode = async () => { throw new Error('boom password=hunter2'); };
  consoles.endTx = async () => { throw new Error('boom password=hunter2'); };
  attachDbSocketHandlers(s.socket, { rendererGate, isEnabled: () => true, consoles });
  const failed = { ok: false, error: 'Couldn’t update the transaction. Try again.' };
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-mode', okMode), failed);
  assert.deepEqual(await ackOf(s.trigger, 'db:tx-end', okEnd), failed);
});
