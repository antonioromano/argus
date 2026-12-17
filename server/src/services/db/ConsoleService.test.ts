import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbResultColumn, DbResultEvent, DbTab, DbTableDetail, DbTxState } from '@argus/shared';
import type { DbConnectOptions, DbRowSink, DbRunOutcome, DbSession, DbSessionInit, DbTxFlags } from './drivers/types.js';
import { ConsoleService, GRID_SAVEPOINT, MESSAGES, tablePage, type DbResultSink } from './ConsoleService.js';
import { CHANGESET_MESSAGES } from './ChangesetService.js';
import type { PlannedChange } from './changeset.js';
import { EMIT_CAP_BYTES, MAX_STATEMENTS_PER_RUN } from './limits.js';

const PASSWORD = 'pw-secret-123';
const COL: DbResultColumn = { name: 'n', type: 'LONG', schema: '', table: '', tableAlias: '', orgName: 'n', primaryKey: false, numeric: true };

function fatal(message: string): Error {
  return Object.assign(new Error(message), { fatal: true });
}

interface FakeSession extends DbSession {
  runs: { sql: string; params: unknown[] }[];
  closed: number;
  destroyed: number;
  /** The sink returned false (the session would KILL the rest). */
  sawFalse: boolean;
  /** The session's current schema, as SELECT DATABASE() answers. */
  schema: string | null;
  /** A KILL QUERY landed: the running statement fails with 1317. */
  interrupt(): void;
  /** The transaction flags the server would report now (BEGIN, COMMIT, SET autocommit move them). */
  tx: DbTxFlags;
  probes: number;
  /** When set, probeTx rejects with it. */
  probeError: Error | null;
  /** The connection drops on its own: the driver calls onGone. */
  lose(): void;
  /** Statements matching it fail with a server error (its message holds the password). */
  failOn: RegExp | null;
  /** Statements matching it hang until killed, closed or destroyed. */
  hangOn: RegExp | null;
  /** Consulted first: a non-null answer is the statement's outcome. */
  onRun: ((sql: string) => Promise<DbRunOutcome> | null) | null;
}

/** What a statement does, by its text. */
async function script(s: FakeSession, sql: string, params: unknown[], sink: DbRowSink, tableRows: number): Promise<DbRunOutcome> {
  const tx = (): DbTxFlags => ({ ...s.tx });
  const rows = (from: number, to: number): DbRunOutcome => {
    sink.columns([COL]);
    for (let i = from; i < to; i++) {
      if (!sink.row([i + 1])) {
        s.sawFalse = true;
        return { kind: 'rows', stopped: true, tx: null };
      }
    }
    return { kind: 'rows', stopped: false, tx: tx() };
  };
  if (/SLEEP/.test(sql) || s.hangOn?.test(sql)) return new Promise<DbRunOutcome>(() => {});
  const own = s.onRun?.(sql);
  if (own) return own;
  if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO)\b/i.test(sql)) return { kind: 'ok', affectedRows: 0, info: '', tx: tx() };
  if (/^(BEGIN|START TRANSACTION)$/i.test(sql)) {
    s.tx.inTransaction = true;
    return { kind: 'ok', affectedRows: 0, info: '', tx: tx() };
  }
  if (/^(COMMIT|ROLLBACK)$/i.test(sql)) {
    s.tx.inTransaction = false;
    return { kind: 'ok', affectedRows: 0, info: '', tx: tx() };
  }
  const autocommit = /^SET autocommit = ([01])$/i.exec(sql);
  if (autocommit) {
    s.tx.autocommit = autocommit[1] === '1';
    // Turning autocommit on commits.
    if (s.tx.autocommit) s.tx.inTransaction = false;
    return { kind: 'ok', affectedRows: 0, info: '', tx: tx() };
  }
  // In Manual mode a write opens a transaction.
  if (/^(UPDATE|INSERT|DELETE)/i.test(sql) && !s.tx.autocommit) s.tx.inTransaction = true;
  const use = /^\s*use\s+`?([^`\s]+)`?/i.exec(sql);
  if (use) {
    s.schema = use[1];
    return { kind: 'ok', affectedRows: 0, info: '', tx: tx() };
  }
  if (sql === 'SELECT DATABASE()') {
    sink.columns([COL]);
    sink.row([s.schema]);
    return { kind: 'rows', stopped: false, tx: tx() };
  }
  if (/^(UPDATE|INSERT|DELETE)/i.test(sql)) return { kind: 'ok', affectedRows: 3, info: 'Rows matched: 3', tx: tx() };
  if (/FAIL/.test(sql)) throw Object.assign(new Error(`You have an error near '${PASSWORD}'`), { errno: 1064 });
  if (/T3024/.test(sql)) throw Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { errno: 3024 });
  if (/LOST/.test(sql)) {
    s.destroy();
    throw fatal('The connection to the server was lost.');
  }
  if (/WIDE/.test(sql)) {
    sink.columns(Array.from({ length: 20 }, () => COL));
    for (let i = 0; i < 30; i++) sink.row(Array.from({ length: 20 }, (_, c) => `${c}`.repeat(60000)));
    return { kind: 'rows', stopped: false, tx: tx() };
  }
  if (/^SELECT \* FROM/.test(sql)) {
    assert.deepEqual(params, [], 'a table page has no parameters (G4)');
    const offset = Number(/ OFFSET (\d+)$/.exec(sql)?.[1]);
    return rows(offset, Math.min(offset + 501, tableRows));
  }
  if (/BIG/.test(sql)) return rows(0, 2000);
  return rows(0, 3);
}

function makeSession(threadId: number, canKill: boolean, tableRows: () => number, init: DbSessionInit): FakeSession {
  let open = true;
  let abort: ((e: Error) => void) | null = null;
  let interrupt: (() => void) | null = null;
  const s: FakeSession = {
    threadId,
    canKill,
    runs: [],
    closed: 0,
    destroyed: 0,
    sawFalse: false,
    schema: null,
    serverVersion: () => '8.4.0',
    isOpen: () => open,
    tx: { inTransaction: false, autocommit: init.autocommit !== false },
    probes: 0,
    probeError: null,
    failOn: null,
    hangOn: null,
    onRun: null,
    probeTx: async () => {
      s.probes++;
      if (s.probeError) throw s.probeError;
      return { ...s.tx };
    },
    lose() { open = false; abort?.(fatal('The connection to the server was lost.')); init.onGone?.(); },
    run(sql, params, sink) {
      if (!open) return Promise.reject(fatal('The session is closed.'));
      s.runs.push({ sql, params });
      if (s.failOn?.test(sql)) return Promise.reject(Object.assign(new Error(`Lock wait near '${PASSWORD}'`), { errno: 1205 }));
      return new Promise<DbRunOutcome>((resolve, reject) => {
        abort = reject;
        interrupt = () => reject(Object.assign(new Error('Query execution was interrupted'), { errno: 1317 }));
        script(s, sql, params, sink, tableRows()).then(resolve, reject);
      }).finally(() => { abort = null; interrupt = null; });
    },
    interrupt() { interrupt?.(); },
    async close() { open = false; s.closed++; abort?.(fatal('The session was closed.')); },
    destroy() { open = false; s.destroyed++; abort?.(fatal('The session was closed.')); },
  };
  return s;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface Src { id: string; name: string; color: 'none' | 'test' | 'prod'; readOnly: boolean }

function setup(over: {
  timeoutMs?: number; idleMs?: number; killTimeoutMs?: number; canKill?: boolean; pk?: string[]; pkError?: Error;
  /** The table's columns (default: the PK, then `name`); `null`: the table isn't there. */
  columns?: string[] | null;
  /** When set, describe waits on it. */
  describeGate?: Promise<void>;
  kill?: (ds: string, tid: number, mayOpen: boolean) => Promise<void>;
  changesetTimeoutMs?: number;
} = {}) {
  const tabs = new Map<string, DbTab>([
    ['c1', { id: 'c1', dataSourceId: 'ds1', kind: 'console', title: 'Console 1', createdAt: 0 }],
    ['c2', { id: 'c2', dataSourceId: 'ds2', kind: 'console', title: 'Console 2', createdAt: 0 }],
    ['t1', { id: 't1', dataSourceId: 'ds1', kind: 'table', title: 't', schema: 'we`ird', table: 't', createdAt: 0 }],
    ['t2', { id: 't2', dataSourceId: 'ds1', kind: 'table', title: 'a?b', schema: 's', table: 'a?b', createdAt: 0 }],
  ]);
  const described: string[][] = [];
  const sources = new Map<string, Src>([
    ['ds1', { id: 'ds1', name: 'Dev', color: 'none', readOnly: false }],
    ['ds2', { id: 'ds2', name: 'Other', color: 'test', readOnly: false }],
  ]);
  const owners = new Map<string, string>();
  const kills: { ds: string; tid: number }[] = [];
  const killMayOpen: boolean[] = [];
  const sessions: FakeSession[] = [];
  const inits: DbSessionInit[] = [];
  const opened: DbConnectOptions[] = [];
  const txStates: { tabId: string; state: DbTxState }[] = [];
  const lost: [string, string][] = [];
  const lostOpts: { duringCommit?: boolean }[] = [];
  let tableRows = 1200;
  let canKill = over.canKill ?? true;
  let resolveThrows = false;
  /** When set, the next openSession waits on it (or fails with what it rejects with). */
  let gate: Promise<void> | null = null;
  const driver = {
    async openSession(o: DbConnectOptions, init: DbSessionInit): Promise<DbSession> {
      opened.push(o);
      inits.push(init);
      const g = gate;
      gate = null;
      if (g) await g;
      const s = makeSession(100 + sessions.length, canKill, () => tableRows, init);
      sessions.push(s);
      return s;
    },
  };
  const svc = new ConsoleService({
    driver,
    resolve: (id) => {
      if (resolveThrows) throw new Error(`keychain said no to ${PASSWORD}`);
      return sources.has(id) ? { host: `${id}.example`, port: 3306, user: 'u', password: PASSWORD, tls: 'verify', connectTimeoutMs: 1000 } : null;
    },
    dataSource: (id) => sources.get(id),
    tab: (id) => tabs.get(id),
    ownerOf: (id) => owners.get(id),
    describe: async (ds, schema, table): Promise<DbTableDetail | null> => {
      described.push([ds, schema, table]);
      if (over.describeGate) await over.describeGate;
      if (over.pkError) throw over.pkError;
      if (over.columns === null) return null;
      const pk = over.pk ?? ['id'];
      const names = over.columns ?? [...pk, 'name'];
      return {
        columns: names.map((name) => ({ name, type: 'int', nullable: false, primaryKey: pk.includes(name), defaultValue: null, generated: false, autoIncrement: false })),
        indexes: [], foreignKeys: [], engine: 'InnoDB',
      };
    },
    kill: over.kill ?? (async (ds, tid, mayOpen) => {
      kills.push({ ds, tid });
      killMayOpen.push(mayOpen);
      sessions.find((s) => s.threadId === tid)?.interrupt();
    }),
    timeoutMs: over.timeoutMs,
    idleMs: over.idleMs,
    killTimeoutMs: over.killTimeoutMs,
    changesetTimeoutMs: over.changesetTimeoutMs,
    onTxState: (tabId, state) => { txStates.push({ tabId, state }); },
    onTxLost: (tabId, ds, opts) => { lost.push([tabId, ds]); lostOpts.push(opts ?? {}); },
  });
  return {
    svc, tabs, sources, owners, kills, killMayOpen, sessions, inits, opened, described, txStates, lost, lostOpts,
    setTableRows: (n: number) => { tableRows = n; },
    setCanKill: (v: boolean) => { canKill = v; },
    gateNextOpen: (p: Promise<void>) => { gate = p; },
    setResolveThrows: (v: boolean) => { resolveThrows = v; },
  };
}

/** A session's init without its onGone callback. */
const initOf = ({ onGone: _onGone, ...rest }: DbSessionInit) => rest;

interface Rec extends DbResultSink { events: DbResultEvent[] }
function sink(): Rec {
  const events: DbResultEvent[] = [];
  return { events, emit(e) { events.push(e); } };
}

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
}
const ended = (s: Rec) => () => s.events.some((e) => e.type === 'end');
const doneAt = (s: Rec, n: number) => () => s.events.filter((e) => e.type === 'done' || e.type === 'error').length >= n;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rowsOf(events: DbResultEvent[]): { offset: number; values: unknown[] }[] {
  const out: { offset: number; values: unknown[] }[] = [];
  for (const e of events) if (e.type === 'rows') out.push({ offset: e.offset, values: e.rows.map((r) => r[0]) });
  return out;
}

test('event order for a read then a write: columns, rows, done, ok, end; elapsedMs present', async () => {
  const h = setup();
  const s = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n', 'UPDATE t SET a = 1'] }, s), { ok: true });
  await until(ended(s));
  assert.deepEqual(s.events.map((e) => e.type), ['columns', 'rows', 'done', 'ok', 'end']);
  const [cols, rows, done, ok, end] = s.events;
  assert.equal(cols.type === 'columns' && cols.sql, 'SELECT n');
  assert.deepEqual(rows.type === 'rows' && rows.rows, [[1], [2], [3]]);
  assert.ok(done.type === 'done' && typeof done.elapsedMs === 'number' && done.rowCount === 3 && done.hasMore === false);
  assert.ok(ok.type === 'ok' && ok.affectedRows === 3 && typeof ok.elapsedMs === 'number' && ok.index === 1);
  assert.deepEqual(end, { runId: 'r1', type: 'end', cancelled: false });
  assert.deepEqual(h.inits.map(initOf), [{ maxExecutionMs: 60000, readOnly: false, autocommit: true }]);
  assert.equal(typeof h.inits[0].onGone, 'function');
});

test('stops at 501: 500 rows sent, hasMore, the session saw the sink refuse', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG'] }, s);
  await until(ended(s));
  const values = rowsOf(s.events).flatMap((r) => r.values);
  assert.equal(values.length, 500);
  assert.deepEqual(values.slice(0, 2), [1, 2]);
  assert.equal(values[499], 500);
  const done = s.events.find((e) => e.type === 'done');
  assert.ok(done?.type === 'done' && done.hasMore === true && done.rowCount === 500);
  assert.equal(h.sessions[0].sawFalse, true);
});

test('fetchMore skips loaded rows: offset 500, rows 501–1000, cumulative done, no columns or end', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG'] }, s);
  await until(ended(s));
  const more = sink();
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, more), { ok: true });
  await until(doneAt(more, 1));
  assert.deepEqual([...new Set(more.events.map((e) => e.type))], ['rows', 'done']);
  const chunks = rowsOf(more.events);
  assert.equal(chunks[0].offset, 500);
  const values = chunks.flatMap((c) => c.values);
  assert.equal(values.length, 500);
  assert.equal(values[0], 501);
  assert.equal(values[499], 1000);
  const done = more.events.find((e) => e.type === 'done');
  assert.ok(done?.type === 'done' && done.rowCount === 1000 && done.hasMore === true);
  assert.equal(h.sessions[0].runs[1].sql, 'SELECT BIG');
  assert.equal(h.sessions.length, 1);

  // A third page continues from 1000.
  const third = sink();
  await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, third);
  await until(doneAt(third, 1));
  assert.equal(rowsOf(third.events)[0].offset, 1000);
  assert.equal(rowsOf(third.events)[0].values[0], 1001);

  // A new run discards the old paging state.
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });
  // r2's only result has no more rows; an index past the run is out of date too.
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r2', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r2', index: 5 }, sink()), { ok: false, error: MESSAGES.outOfDate });
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'nope', runId: 'r2', index: 0 }, sink()), { ok: false, error: MESSAGES.tabNotFound });
});

test('fetchMore and statementOf never re-run a write, even one that returned rows (F6)', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['CALL BIG()'], confirmed: true }, s);
  await until(ended(s));
  assert.ok(s.events.some((e) => e.type === 'done' && e.hasMore));
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });
  assert.equal(h.svc.statementOf('c1', 'r1', 0), null);
  assert.equal(h.sessions[0].runs.length, 1);
});

test('fetchMore refuses while the tab is busy', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', 'SELECT SLEEP(5)'] }, s);
  await until(() => h.sessions[0]?.runs.length === 2);
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.busy });
  await h.svc.cancel('c1', 'r1');
  await until(ended(s));
});

test('table tab SQL: quoted names, PK order, LIMIT 501 OFFSET 0 inlined, then OFFSET 500 on fetchMore', async () => {
  const h = setup();
  const s = sink();
  assert.deepEqual(await h.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r1' }, s), { ok: true });
  await until(ended(s));
  // No `?` next to quoted names: mysql2 substitutes `?` client-side (G4).
  assert.equal(h.sessions[0].runs[0].sql, 'SELECT * FROM `we``ird`.`t` ORDER BY `id` LIMIT 501 OFFSET 0');
  assert.deepEqual(h.sessions[0].runs[0].params, []);
  const cols = s.events.find((e) => e.type === 'columns');
  assert.equal(cols?.type === 'columns' && cols.sql, 'SELECT * FROM `we``ird`.`t` ORDER BY `id`');
  const done = s.events.find((e) => e.type === 'done');
  assert.ok(done?.type === 'done' && done.hasMore && done.rowCount === 500);
  // LIMIT bounds a table page: the 501st row is dropped, not killed (a proxy session would be destroyed).
  assert.equal(h.sessions[0].sawFalse, false);

  const more = sink();
  await h.svc.fetchMore({ tabId: 't1', runId: 'r1', index: 0 }, more);
  await until(doneAt(more, 1));
  assert.equal(h.sessions[0].runs[1].sql, 'SELECT * FROM `we``ird`.`t` ORDER BY `id` LIMIT 501 OFFSET 500');
  assert.deepEqual(h.sessions[0].runs[1].params, []);
  assert.equal(rowsOf(more.events)[0].offset, 500);
  assert.equal(rowsOf(more.events)[0].values[0], 501);
  const done2 = more.events.find((e) => e.type === 'done');
  assert.ok(done2?.type === 'done' && done2.rowCount === 1000 && done2.hasMore === true);

  // Export gets the unpaged form (F15).
  assert.deepEqual(h.svc.statementOf('t1', 'r1', 0), { dataSourceId: 'ds1', sql: 'SELECT * FROM `we``ird`.`t` ORDER BY `id`', params: [] });
});

test('table tab without a primary key has no ORDER BY', async () => {
  const h = setup({ pk: [] });
  const s = sink();
  await h.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r1' }, s);
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, 'SELECT * FROM `we``ird`.`t` LIMIT 501 OFFSET 0');
});

const tq = (table: { filter?: string; orderBy?: { column: string; dir: 'asc' | 'desc' } }, runId = 'r1', tabId = 't1') =>
  ({ tabId, windowId: 'w1', runId, table });
const T1 = 'SELECT * FROM `we``ird`.`t`';

test('table filter: WHERE (\\n…\\n) before the PK order, inlined LIMIT / OFFSET, no params', async () => {
  const h = setup();
  const s = sink();
  assert.deepEqual(await h.svc.run(tq({ filter: 'id > 1' }), s), { ok: true });
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, `${T1} WHERE (\nid > 1\n) ORDER BY \`id\` LIMIT 501 OFFSET 0`);
  assert.deepEqual(h.sessions[0].runs[0].params, []);
  const cols = s.events.find((e) => e.type === 'columns');
  assert.equal(cols?.type === 'columns' && cols.sql, `${T1} WHERE (\nid > 1\n) ORDER BY \`id\``);
});

test('a ? in the filter keeps paging: no params, OFFSET 500 inlined on Load more', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({ filter: "name = '?'" }), s);
  await until(ended(s));
  const more = sink();
  assert.deepEqual(await h.svc.fetchMore({ tabId: 't1', runId: 'r1', index: 0 }, more), { ok: true });
  await until(doneAt(more, 1));
  assert.deepEqual(h.sessions[0].runs.map((r) => r.params), [[], []]);
  assert.equal(h.sessions[0].runs[1].sql, `${T1} WHERE (\nname = '?'\n) ORDER BY \`id\` LIMIT 501 OFFSET 500`);
  assert.equal(rowsOf(more.events)[0].values[0], 501);
});

test('a table named a?b pages the same way', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({}, 'r1', 't2'), s);
  await until(ended(s));
  await h.svc.fetchMore({ tabId: 't2', runId: 'r1', index: 0 }, sink());
  await until(() => h.sessions[0].runs.length === 2 && !h.svc['active'].has('t2'));
  assert.deepEqual(h.sessions[0].runs, [
    { sql: 'SELECT * FROM `s`.`a?b` ORDER BY `id` LIMIT 501 OFFSET 0', params: [] },
    { sql: 'SELECT * FROM `s`.`a?b` ORDER BY `id` LIMIT 501 OFFSET 500', params: [] },
  ]);
});

test('a bad Load more offset never reaches the SQL', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({}), s);
  await until(ended(s));
  // Corrupt the recorded row count: the page is refused before anything runs.
  for (const bad of [-1, 2.5, Number.NaN]) {
    (h.svc['last'].get('t1')!.results.get(0) as { rowCount: number }).rowCount = bad;
    const more = sink();
    assert.deepEqual(await h.svc.fetchMore({ tabId: 't1', runId: 'r1', index: 0 }, more), { ok: true });
    await until(doneAt(more, 1));
    assert.ok(more.events.some((e) => e.type === 'error'));
  }
  assert.equal(h.sessions[0].runs.length, 1);
});

test('orderBy: the column and direction, then the PK as tiebreak', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({ orderBy: { column: 'name', dir: 'desc' } }), s);
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, `${T1} ORDER BY \`name\` DESC, \`id\` LIMIT 501 OFFSET 0`);
});

test('orderBy on part of a composite PK: the tiebreak skips the sort column', async () => {
  const h = setup({ pk: ['a', 'b'] });
  const s = sink();
  await h.svc.run(tq({ orderBy: { column: 'b', dir: 'asc' } }), s);
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, `${T1} ORDER BY \`b\` ASC, \`a\` LIMIT 501 OFFSET 0`);
  // No PK: just the column.
  const n = setup({ pk: [], columns: ['x'] });
  const s2 = sink();
  await n.svc.run(tq({ orderBy: { column: 'x', dir: 'asc' } }), s2);
  await until(ended(s2));
  assert.equal(n.sessions[0].runs[0].sql, `${T1} ORDER BY \`x\` ASC LIMIT 501 OFFSET 0`);
});

test('a filter that writes, locks or runs a second statement is refused before a session opens', async () => {
  const h = setup();
  for (const filter of ["1 INTO OUTFILE '/tmp/x'", '1 FOR UPDATE', '1 LOCK IN SHARE MODE', '1) FOR SHARE; SELECT (1', '1); DELETE FROM t WHERE (1', '1 /*! INTO OUTFILE */']) {
    assert.deepEqual(await h.svc.run(tq({ filter }), sink()), { ok: false, error: MESSAGES.filterWrite }, filter);
  }
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.described, [], 'refused before the table is even described');
  assert.equal(MESSAGES.filterWrite, 'The filter can only read data.');
});

test('an unknown sort column and a missing table are refused', async () => {
  const h = setup();
  assert.deepEqual(await h.svc.run(tq({ orderBy: { column: 'nope', dir: 'asc' } }), sink()), { ok: false, error: 'Can’t sort by nope: it isn’t a column of this table.' });
  const gone = setup({ columns: null });
  assert.deepEqual(await gone.svc.run(tq({}), sink()), { ok: false, error: MESSAGES.tableNotFound });
  assert.equal(MESSAGES.tableNotFound, 'Table not found.');
  assert.equal(h.opened.length + gone.opened.length, 0);
  // Refused runs leave the tab free.
  assert.deepEqual(await h.svc.run(tq({}, 'r2'), sink()), { ok: true });
});

test('Load more keeps the filter and the order; statementOf returns the filtered, ordered base', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({ filter: 'id > 1', orderBy: { column: 'name', dir: 'asc' } }), s);
  await until(ended(s));
  const more = sink();
  await h.svc.fetchMore({ tabId: 't1', runId: 'r1', index: 0 }, more);
  await until(doneAt(more, 1));
  const base = `${T1} WHERE (\nid > 1\n) ORDER BY \`name\` ASC, \`id\``;
  assert.equal(h.sessions[0].runs[1].sql, `${base} LIMIT 501 OFFSET 500`);
  assert.deepEqual(h.svc.statementOf('t1', 'r1', 0), { dataSourceId: 'ds1', sql: base, params: [] });
});

test('a filter ending in a -- comment still pages: the newline ends it', async () => {
  const h = setup();
  const s = sink();
  assert.deepEqual(await h.svc.run(tq({ filter: 'id > 1 -- x' }), s), { ok: true });
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, `${T1} WHERE (\nid > 1 -- x\n) ORDER BY \`id\` LIMIT 501 OFFSET 0`);
});

test('a whitespace-only filter is no filter', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({ filter: '  \n ' }), s);
  await until(ended(s));
  assert.equal(h.sessions[0].runs[0].sql, `${T1} ORDER BY \`id\` LIMIT 501 OFFSET 0`);
});

test('a table tab runs its filter on a READ ONLY session, even on a writable source', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run(tq({ filter: 'id > 1' }), s);
  await until(ended(s));
  assert.deepEqual(h.inits.map(initOf), [{ maxExecutionMs: 60000, readOnly: true }]);
  // The console on the same source stays writable.
  const c = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, c);
  await until(ended(c));
  assert.deepEqual(initOf(h.inits[1]), { maxExecutionMs: 60000, readOnly: false, autocommit: true });
});

test('a table run waiting on describe holds the tab: a second run is busy; a close stops it', async () => {
  const gate = deferred<void>();
  const h = setup({ describeGate: gate.promise });
  const s = sink();
  const first = h.svc.run(tq({}), s);
  assert.deepEqual(await h.svc.run(tq({}, 'r2'), sink()), { ok: false, error: MESSAGES.busy });
  const closing = h.svc.closeTab('t1');
  gate.resolve();
  await closing;
  assert.deepEqual(await first, { ok: true });
  await until(ended(s));
  assert.ok(s.events.some((e) => e.type === 'error' && e.message === MESSAGES.cancelled));
  assert.equal(h.opened.length, 0, 'a closed tab opens no session');
});

test('refusals: unknown tab, statement counts, read-only write, prod confirm, other owner', async () => {
  const h = setup();
  const run = (statements: string[] | undefined, extra: Record<string, unknown> = {}) =>
    h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r', statements, ...extra }, sink());
  assert.deepEqual(await h.svc.run({ tabId: 'nope', windowId: 'w1', runId: 'r', statements: ['SELECT 1'] }, sink()), { ok: false, error: 'Tab not found.' });
  assert.deepEqual(await run([]), { ok: false, error: MESSAGES.nothingToRun });
  assert.deepEqual(await run(undefined), { ok: false, error: MESSAGES.nothingToRun });
  assert.deepEqual(await run(['SELECT 1', '  ']), { ok: false, error: MESSAGES.nothingToRun });
  assert.deepEqual(await run(Array.from({ length: MAX_STATEMENTS_PER_RUN + 1 }, () => 'SELECT 1')), { ok: false, error: MESSAGES.tooMany });

  h.sources.get('ds1')!.readOnly = true;
  assert.deepEqual(await run(['SELECT 1', 'UPDATE t SET a = 1']), { ok: false, error: 'This data source is read-only, so only statements that read data can run.' });
  // Even `confirmed` does not get a write past read-only.
  assert.deepEqual(await run(['DELETE FROM t'], { confirmed: true }), { ok: false, error: 'This data source is read-only, so only statements that read data can run.' });
  assert.equal(h.opened.length, 0, 'no session opened');

  h.sources.get('ds1')!.readOnly = false;
  h.sources.get('ds1')!.color = 'prod';
  assert.deepEqual(await run(['SELECT 1', 'UPDATE t SET a = 1', 'DELETE FROM t']), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1', 'DELETE FROM t'] },
  });
  assert.equal(h.opened.length, 0);
  // Reads alone need no confirmation on prod.
  const reads = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r0', statements: ['SELECT 1'] }, reads), { ok: true });
  await until(ended(reads));
  const s = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['UPDATE t SET a = 1'], confirmed: true }, s), { ok: true });
  await until(ended(s));
  assert.ok(s.events.some((e) => e.type === 'ok'));

  h.owners.set('c1', 'w2');
  assert.deepEqual(await run(['SELECT 1']), { ok: false, error: 'This console is open in another window.' });
  const mine = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w2', runId: 'r2', statements: ['SELECT 1'] }, mine), { ok: true });
  await until(ended(mine));
});

test('busy: a second run on the same tab is refused; another tab is not', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)'] }, s);
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT 1'] }, sink()), { ok: false, error: 'A statement is already running in this console.' });
  const other = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c2', windowId: 'w1', runId: 'r3', statements: ['SELECT 1'] }, other), { ok: true });
  await until(ended(other));
  await until(() => h.sessions.some((x) => x.runs.some((r) => /SLEEP/.test(r.sql))));
  await h.svc.cancel('c1', 'r1');
  await until(ended(s));
});

test('cancel kills the running statement: Cancelled., end cancelled, rest not run, session reused', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)', 'SELECT n'] }, s);
  await until(() => h.sessions[0]?.runs.length === 1);
  await h.svc.cancel('c1', 'other-run'); // wrong run id: nothing happens
  assert.equal(h.kills.length, 0);
  await h.svc.cancel('c1', 'r1');
  await until(ended(s));
  assert.deepEqual(h.kills, [{ ds: 'ds1', tid: 100 }]);
  assert.deepEqual(s.events, [
    { runId: 'r1', index: 0, type: 'error', message: 'Cancelled.' },
    { runId: 'r1', type: 'end', cancelled: true },
  ]);
  assert.equal(h.sessions[0].runs.length, 1);

  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 1);
  assert.equal(h.sessions[0].runs.length, 2);
});

test('cancel on a session that cannot be killed by id (RDS Proxy) destroys it; the next run reopens', async () => {
  const h = setup({ canKill: false });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)'] }, s);
  await until(() => h.sessions[0]?.runs.length === 1);
  await h.svc.cancel('c1', 'r1');
  await until(ended(s));
  assert.equal(h.kills.length, 0);
  assert.ok(h.sessions[0].destroyed >= 1);
  assert.deepEqual(s.events.map((e) => e.type === 'error' ? e.message : e.type), ['Cancelled.', 'end']);
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 2);
});

test('a failed or stalled kill destroys the session and is bounded (F10)', async () => {
  for (const kill of [async () => { throw new Error('pool down'); }, () => new Promise<void>(() => {})]) {
    const h = setup({ kill, killTimeoutMs: 30 });
    const s = sink();
    await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)'] }, s);
    await until(() => h.sessions[0]?.runs.length === 1);
    const t0 = Date.now();
    await h.svc.cancel('c1', 'r1');
    await until(ended(s));
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(h.sessions[0].destroyed >= 1);
    const s2 = sink();
    await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
    await until(ended(s2));
    assert.equal(h.sessions.length, 2, 'a fresh session for the next run');
  }
});

test('timeout stops the statement: kill, configured seconds in the message, end not cancelled', async () => {
  const h = setup({ timeoutMs: 20 });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)', 'SELECT n'] }, s);
  await until(ended(s));
  assert.equal(h.kills.length, 1);
  assert.deepEqual(s.events, [
    { runId: 'r1', index: 0, type: 'error', message: 'Stopped after 0.02 s (console timeout).' },
    { runId: 'r1', type: 'end', cancelled: false },
  ]);
  assert.deepEqual(h.inits.map(initOf), [{ maxExecutionMs: 20, readOnly: false, autocommit: true }]);
});

test('server timeout 3024 reads as the console timeout (F11)', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT T3024'] }, s);
  await until(ended(s));
  assert.deepEqual(s.events, [
    { runId: 'r1', index: 0, type: 'error', message: 'Stopped after 60 s (console timeout).' },
    { runId: 'r1', type: 'end', cancelled: false },
  ]);
});

test('dropSink cancels its runs and emits nothing more to it', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n', 'SELECT SLEEP(5)', 'SELECT n'] }, s);
  await until(() => h.sessions[0]?.runs.length === 2);
  const seen = s.events.length;
  h.svc.dropSink(s);
  await until(() => h.kills.length === 1);
  // The run winds down; then the tab is free again.
  const s2 = sink();
  const t0 = Date.now();
  let ack = await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  while (!ack.ok && Date.now() - t0 < 2000) {
    await pause(2);
    ack = await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  }
  assert.deepEqual(ack, { ok: true });
  await until(ended(s2));
  assert.equal(s.events.length, seen, 'nothing emitted after the drop');
  assert.equal(h.sessions[0].runs.length, 3, 'third statement not run; next run reused the session');
});

test('a server error mid-script stops it; its message is redacted', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n', 'SELECT FAIL', 'SELECT n'] }, s);
  await until(ended(s));
  assert.deepEqual(s.events.map((e) => e.type), ['columns', 'rows', 'done', 'error', 'end']);
  const err = s.events[3];
  assert.ok(err.type === 'error' && err.index === 1);
  assert.ok(err.type === 'error' && !err.message.includes(PASSWORD) && err.message.includes('***'));
  assert.equal(h.sessions[0].runs.length, 2);
});

test('a session-open failure: error at index 0 without the password, then end', async () => {
  const h = setup();
  const d = deferred<void>();
  d.promise.catch(() => {});
  h.gateNextOpen(d.promise);
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, s);
  d.reject(new Error(`Access denied for user 'u' (using password: ${PASSWORD})`));
  await until(ended(s));
  assert.equal(s.events.length, 2);
  const [err, end] = s.events;
  assert.ok(err.type === 'error' && err.index === 0 && !err.message.includes(PASSWORD) && err.message.startsWith('Access denied'));
  assert.deepEqual(end, { runId: 'r1', type: 'end', cancelled: false });

  // Unknown data source and an unreadable Keychain are reported the same way.
  h.sources.delete('ds2');
  assert.deepEqual(await h.svc.run({ tabId: 'c2', windowId: 'w1', runId: 'r2', statements: ['SELECT 1'] }, sink()), { ok: false, error: MESSAGES.dataSourceNotFound });
});

test('a fatal run drops the session; the next run opens a fresh one', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT LOST', 'SELECT n'] }, s);
  await until(ended(s));
  assert.deepEqual(s.events.map((e) => e.type), ['error', 'end']);
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 2);
  assert.equal(h.sessions[1].runs.length, 1);
});

test('a session that cannot be killed by id is reopened after the 501 stop destroys it mid-script', async () => {
  const h = setup({ canKill: false });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n', 'SELECT n'] }, s);
  await until(ended(s));
  h.sessions[0].destroy(); // what the driver does on a proxy stop
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 2);
  assert.deepEqual(s2.events.map((e) => e.type), ['columns', 'rows', 'done', 'end']);
});

test('I1: a read past 500 rows on a session that cannot be killed (RDS Proxy) drains: the open transaction survives', async () => {
  const h = setup({ canKill: false });
  await runOn(h, ['BEGIN']);
  const s = await runOn(h, ['SELECT BIG']);
  assert.equal(h.sessions[0].sawFalse, false, 'never refused a row (the proxy session would be destroyed)');
  assert.equal(rowsOf(s.events).flatMap((r) => r.values).length, 500);
  const done = s.events.find((e) => e.type === 'done');
  assert.ok(done?.type === 'done' && done.hasMore === true && done.rowCount === 500);
  assert.equal(h.sessions[0].destroyed, 0);
  assert.deepEqual(h.lost, []);
  assert.equal(h.svc.txState('c1').open, true);
  // Load more drains the same way.
  const runId = s.events[0].runId;
  const more = sink();
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId, index: 0 }, more), { ok: true });
  await until(doneAt(more, 1));
  const moreDone = more.events.find((e) => e.type === 'done');
  assert.ok(moreDone?.type === 'done' && moreDone.rowCount === 1000 && moreDone.hasMore === true);
  assert.equal(h.sessions[0].sawFalse, false);
  assert.deepEqual(h.lost, []);
  assert.equal(h.sessions.length, 1);
});

test('I1: without a transaction, a session that cannot be killed drains too (no reopen)', async () => {
  const h = setup({ canKill: false });
  await runOn(h, ['SELECT BIG']);
  assert.equal(h.sessions[0].sawFalse, false);
  assert.equal(h.sessions[0].destroyed, 0);
});

test('I1: a killable session with an open transaction drains past 500 rows too; without one it stops', async () => {
  const h = setup({ canKill: true });
  await runOn(h, ['BEGIN']);
  const s = await runOn(h, ['SELECT BIG']);
  assert.equal(h.sessions[0].sawFalse, false);
  const done = s.events.find((e) => e.type === 'done');
  assert.ok(done?.type === 'done' && done.hasMore === true && done.rowCount === 500);
  assert.deepEqual(h.lost, []);
  assert.equal(h.svc.txState('c1').open, true);
  await runOn(h, ['COMMIT']);
  await runOn(h, ['SELECT BIG']);
  assert.equal(h.sessions[0].sawFalse, true, 'no transaction: stopped at 501 as before');
});

test('a source switched to read-only gets a new READ ONLY session', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, s);
  await until(ended(s));
  h.sources.get('ds1')!.readOnly = true;
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 2);
  assert.equal(h.sessions[0].closed, 1);
  assert.deepEqual(h.inits.map((i) => i.readOnly), [false, true]);
});

test('closeForDataSource closes only that source\'s sessions', async () => {
  const h = setup();
  const a = sink();
  const b = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, a);
  await h.svc.run({ tabId: 'c2', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, b);
  await until(() => ended(a)() && ended(b)());
  const byDs = (ds: string) => h.sessions[h.opened.findIndex((o) => o.host === `${ds}.example`)];
  await h.svc.closeForDataSource('ds1');
  assert.equal(byDs('ds1').closed, 1);
  assert.equal(byDs('ds2').closed, 0);
});

test('closeForDataSource cancels a running statement there', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)'] }, s);
  await until(() => h.sessions[0]?.runs.length === 1);
  await h.svc.closeForDataSource('ds1');
  await until(ended(s));
  assert.equal(h.sessions[0].closed, 1);
  assert.ok(s.events.some((e) => e.type === 'end'));
});

test('closeTab closes the session and forgets paging', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG'] }, s);
  await until(ended(s));
  await h.svc.closeTab('c1');
  assert.equal(h.sessions[0].closed, 1);
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });
  assert.equal(h.svc.statementOf('c1', 'r1', 0), null);
});

test('a session that arrives after closeTab is closed, never cached (F8)', async () => {
  const h = setup();
  const d = deferred<void>();
  h.gateNextOpen(d.promise);
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, s);
  await until(() => h.opened.length === 1);
  await h.svc.closeTab('c1');
  d.resolve();
  await until(ended(s));
  assert.equal(h.sessions[0].closed, 1);
  assert.equal(h.sessions[0].runs.length, 0);
  assert.deepEqual(s.events.map((e) => e.type), ['error', 'end']);
  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, s2);
  await until(ended(s2));
  assert.equal(h.sessions.length, 2);
});

test('closeAll closes every session, including ones still opening', async () => {
  const h = setup();
  const a = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, a);
  await until(ended(a));
  const d = deferred<void>();
  h.gateNextOpen(d.promise);
  const b = sink();
  await h.svc.run({ tabId: 'c2', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, b);
  await until(() => h.opened.length === 2);
  await h.svc.closeAll();
  d.resolve();
  await until(ended(b));
  assert.deepEqual(h.sessions.map((x) => x.closed), [1, 1]);
});

test('idle close after idleMs, never while a run is active', async () => {
  const h = setup({ idleMs: 30 });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, s);
  await until(ended(s));
  await until(() => h.sessions[0].closed === 1, 1000);

  const s2 = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT SLEEP(5)'] }, s2);
  await until(() => h.sessions[1]?.runs.length === 1);
  await pause(90);
  assert.equal(h.sessions[1].closed, 0, 'not closed while running');
  await h.svc.cancel('c1', 'r2');
  await until(ended(s2));
  await until(() => h.sessions[1].closed === 1, 1000);
});

test('statementOf: a finished read of the last run; null otherwise', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n', 'SELECT m'] }, s);
  await until(ended(s));
  assert.deepEqual(h.svc.statementOf('c1', 'r1', 0), { dataSourceId: 'ds1', sql: 'SELECT n', params: [], schema: null });
  assert.deepEqual(h.svc.statementOf('c1', 'r1', 1), { dataSourceId: 'ds1', sql: 'SELECT m', params: [], schema: null });
  assert.equal(h.svc.statementOf('c1', 'r1', 2), null);
  assert.equal(h.svc.statementOf('c1', 'old', 0), null);
  assert.equal(h.svc.statementOf('nope', 'r1', 0), null);
});

test('no emit goes over 1 MB, even for rows of twenty 60 KB cells', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT WIDE'] }, s);
  await until(ended(s));
  const rows = s.events.filter((e) => e.type === 'rows');
  assert.ok(rows.length > 1);
  for (const e of rows) assert.ok(Buffer.byteLength(JSON.stringify(e)) <= EMIT_CAP_BYTES, `emit of ${Buffer.byteLength(JSON.stringify(e))} bytes`);
  assert.equal(rows.reduce((n, e) => n + (e.type === 'rows' ? e.rows.length : 0), 0), 30);
});

test('a table lookup failure refuses the run with the password redacted', async () => {
  const h = setup({ pkError: new Error(`Access denied (password ${PASSWORD})`) });
  const s = sink();
  const ack = await h.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r1' }, s);
  assert.ok(!ack.ok && 'error' in ack && !ack.error.includes(PASSWORD) && ack.error.includes('***'), JSON.stringify(ack));
  await pause(5);
  assert.deepEqual(s.events, []);
  assert.equal(h.opened.length, 0);
  // Refused, so not busy: the next run goes ahead.
  const ok = setup();
  assert.deepEqual(await ok.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r2' }, sink()), { ok: true });
});

test('an unreadable Keychain: the fixed Keychain message at index 0, then end', async () => {
  const h = setup();
  h.setResolveThrows(true);
  const s = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n'] }, s), { ok: true });
  await until(ended(s));
  assert.deepEqual(s.events, [
    { runId: 'r1', index: 0, type: 'error', message: MESSAGES.secretUnavailable },
    { runId: 'r1', type: 'end', cancelled: false },
  ]);
  assert.equal(h.opened.length, 0);
  // A table lookup failure while the Keychain is unreadable still leaks nothing.
  const t = setup({ pkError: new Error('pool down') });
  t.setResolveThrows(true);
  assert.deepEqual(await t.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r2' }, sink()), { ok: false, error: 'pool down' });
});

test('a close path kills without opening the metadata pool; a user cancel may open it', async () => {
  const h = setup();
  const a = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)'] }, a);
  await until(() => h.sessions[0]?.runs.length === 1);
  await h.svc.cancel('c1', 'r1');
  await until(ended(a));
  const b = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT SLEEP(5)'] }, b);
  await until(() => h.sessions[0]?.runs.length === 2);
  await h.svc.closeForDataSource('ds1');
  await until(ended(b));
  assert.deepEqual(h.killMayOpen, [true, false]);
});

test('a close path whose kill finds no open pool destroys the session and still stops the run', async () => {
  const h = setup({ kill: async (_ds, _tid, mayOpen) => { if (!mayOpen) throw new Error('no pool'); } });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(5)', 'SELECT n'] }, s);
  await until(() => h.sessions[0]?.runs.length === 1);
  await h.svc.closeAll();
  await until(ended(s));
  assert.ok(h.sessions[0].destroyed >= 1);
  assert.ok(s.events.some((e) => e.type === 'error' && e.message === MESSAGES.cancelled));
  assert.equal(h.sessions[0].runs.length, 1, 'the rest of the script does not run');
});

test('tablePage inlines only safe, non-negative integer offsets', () => {
  assert.equal(tablePage('SELECT * FROM `a?`', 500), 'SELECT * FROM `a?` LIMIT 501 OFFSET 500');
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => tablePage('SELECT 1', bad));
});

test('Load more is out of date once the session was reopened or changed by USE / SET', async () => {
  // Idle close: the next session starts in the default schema again.
  const h = setup({ idleMs: 20 });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG'] }, s);
  await until(ended(s));
  await until(() => h.sessions[0].closed === 1);
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });

  // A lost session, reopened by nothing yet.
  const lost = setup();
  const l = sink();
  await lost.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', 'SELECT LOST'] }, l);
  await until(ended(l));
  assert.deepEqual(await lost.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate });

  for (const later of ['USE other', '/* go */ use other', 'SET @x = 1', 'SET NAMES latin1']) {
    const u = setup();
    const e = sink();
    await u.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', later] }, e);
    await until(ended(e));
    assert.deepEqual(await u.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, sink()), { ok: false, error: MESSAGES.outOfDate }, later);
  }
});

test('statementOf (whole export) is null once the console session was reopened or changed by USE / SET', async () => {
  const h = setup({ idleMs: 20 });
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG'] }, s);
  await until(ended(s));
  assert.deepEqual(h.svc.statementOf('c1', 'r1', 0), { dataSourceId: 'ds1', sql: 'SELECT BIG', params: [], schema: null });
  await until(() => h.sessions[0].closed === 1);
  assert.equal(h.svc.statementOf('c1', 'r1', 0), null, 'idle close');

  const lost = setup();
  const l = sink();
  await lost.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', 'SELECT LOST'] }, l);
  await until(ended(l));
  assert.equal(lost.svc.statementOf('c1', 'r1', 0), null, 'lost session');

  for (const later of ['USE other', 'SET @x = 1', 'UPDATE t SET a = 1']) {
    const u = setup();
    const e = sink();
    await u.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', later] }, e);
    await until(ended(e));
    assert.equal(u.svc.statementOf('c1', 'r1', 0), null, later);
  }

  // A table tab's SELECT names its schema: still served after an idle close.
  const t = setup({ idleMs: 20 });
  const ts = sink();
  await t.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r1' }, ts);
  await until(ended(ts));
  await until(() => t.sessions[0].closed === 1);
  assert.ok(t.svc.statementOf('t1', 'r1', 0));
});

test('statementOf carries the schema a console result was produced in (USE before it)', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT a', 'USE other', 'SELECT n'] }, s);
  await until(ended(s));
  assert.equal(h.svc.statementOf('c1', 'r1', 0), null, 'the session changed since (USE)');
  assert.deepEqual(h.svc.statementOf('c1', 'r1', 2), { dataSourceId: 'ds1', sql: 'SELECT n', params: [], schema: 'other' });
  // Asked once, right after the USE; reads never ask.
  assert.deepEqual(h.sessions[0].runs.map((r) => r.sql), ['SELECT a', 'USE other', 'SELECT DATABASE()', 'SELECT n']);
});

test('Load more still serves a read followed by other reads, and a table tab after an idle close', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT BIG', 'SELECT n'] }, s);
  await until(ended(s));
  const more = sink();
  assert.deepEqual(await h.svc.fetchMore({ tabId: 'c1', runId: 'r1', index: 0 }, more), { ok: true });
  await until(doneAt(more, 1));

  // A table tab's SELECT names its schema: a new session serves the next page just as well.
  const t = setup({ idleMs: 20 });
  const ts = sink();
  await t.svc.run({ tabId: 't1', windowId: 'w1', runId: 'r1' }, ts);
  await until(ended(ts));
  await until(() => t.sessions[0].closed === 1);
  const tmore = sink();
  assert.deepEqual(await t.svc.fetchMore({ tabId: 't1', runId: 'r1', index: 0 }, tmore), { ok: true });
  await until(doneAt(tmore, 1));
  assert.equal(rowsOf(tmore.events)[0].values[0], 501);
});

test('a describe that fails after a cancel refuses with the cancel message, not the describe error', async () => {
  const gate = deferred<void>();
  const h = setup({ describeGate: gate.promise, pkError: new Error('pool down') });
  const first = h.svc.run(tq({}), sink());
  await until(() => h.described.length === 1);
  await h.svc.cancel('t1', 'r1');
  gate.resolve();
  assert.deepEqual(await first, { ok: false, error: MESSAGES.cancelled });
  // Refused, so not busy.
  assert.deepEqual(await h.svc.run(tq({}, 'r2'), sink()), { ok: false, error: 'pool down' });
});

test('a set operation marks its result not editable: console statements and table-tab filters', async () => {
  const h = setup();
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r1', statements: ['SELECT n FROM a UNION ALL SELECT n FROM b', 'SELECT n', "SELECT 'union'"] }, s);
  await until(ended(s));
  const cols = s.events.filter((e) => e.type === 'columns');
  assert.deepEqual(cols.map((e) => e.type === 'columns' && e.notEditable), ['set-operation', undefined, undefined]);

  const t = sink();
  await h.svc.run(tq({ filter: '1) UNION ALL (SELECT * FROM other' }, 'r2'), t);
  await until(ended(t));
  const tc = t.events.find((e) => e.type === 'columns');
  assert.equal(tc?.type === 'columns' && tc.notEditable, 'set-operation');

  // A set operation in a subquery only filters the table's rows.
  const u = sink();
  await h.svc.run(tq({ filter: 'id IN (SELECT id FROM a UNION SELECT id FROM b)' }, 'r3'), u);
  await until(ended(u));
  const uc = u.events.find((e) => e.type === 'columns');
  assert.ok(uc?.type === 'columns' && !('notEditable' in uc));
});

test('prod: BEGIN, ROLLBACK and savepoints run without asking; COMMIT and writes still ask', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  const ok = sink();
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r0', statements: ['BEGIN', 'ROLLBACK'] }, ok), { ok: true });
  await until(ended(ok));
  const run = (statements: string[]) => h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r', statements }, sink());
  // Only the statements that need asking are listed.
  assert.deepEqual(await run(['BEGIN', 'UPDATE t SET a = 1']), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1'] },
  });
  assert.deepEqual(await run(['COMMIT']), { ok: false, confirm: { target: 'Dev', statements: ['COMMIT'] } });
  assert.deepEqual(await run(['BEGIN WORK']), { ok: false, confirm: { target: 'Dev', statements: ['BEGIN WORK'] } });

  // Transaction control is still a write for the read-only refusal.
  h.sources.get('ds1')!.readOnly = true;
  assert.deepEqual(await run(['BEGIN']), { ok: false, error: MESSAGES.readOnly });
});

// ---- transactions (console tabs) ----

const runOn = async (h: ReturnType<typeof setup>, statements: string[], extra: { tabId?: string; confirmed?: boolean } = {}) => {
  const s = sink();
  const ack = await h.svc.run({ tabId: extra.tabId ?? 'c1', windowId: 'w1', runId: `r${Math.random()}`, statements, confirmed: extra.confirmed }, s);
  assert.deepEqual(ack, { ok: true });
  await until(ended(s));
  return s;
};

test('BEGIN opens the state with since = the run start; COMMIT closes it; seq grows each time', async () => {
  const h = setup();
  const seq0 = h.svc.txState('c1').seq;
  assert.deepEqual(h.svc.txState('c1'), { open: false, since: null, manual: false, seq: seq0 });
  const before = Date.now();
  await runOn(h, ['BEGIN']);
  const after = Date.now();
  const open = h.svc.txState('c1');
  assert.equal(open.open, true);
  assert.ok(open.since !== null && open.since >= before && open.since <= after);
  assert.deepEqual(h.txStates, [{ tabId: 'c1', state: open }]);
  await runOn(h, ['SELECT n']);
  assert.equal(h.txStates.length, 1, 'no change, no event');
  await runOn(h, ['COMMIT'], {});
  const closed = h.svc.txState('c1');
  assert.deepEqual({ ...closed, seq: 0 }, { open: false, since: null, manual: false, seq: 0 });
  assert.ok(closed.seq > open.seq && open.seq > seq0);
  assert.deepEqual(h.txStates.map((e) => e.state.seq), [open.seq, closed.seq]);
  assert.equal(h.sessions[0].probes, 0, 'statements that report flags need no probe');
});

test('a rejected or stopped statement probes once and uses its flags; a lost session is not probed', async () => {
  const h = setup();
  await runOn(h, ['SELECT n']);
  h.sessions[0].tx.inTransaction = true; // what the failing statement left behind
  await runOn(h, ['SELECT FAIL']);
  assert.equal(h.sessions[0].probes, 1);
  assert.equal(h.svc.txState('c1').open, true);

  h.sessions[0].tx.inTransaction = false;
  await runOn(h, ['SELECT n']); // flags reported: closed, no probe
  assert.equal(h.sessions[0].probes, 1);
  assert.equal(h.svc.txState('c1').open, false);

  h.sessions[0].tx.inTransaction = true; // what the stopped statement left behind
  await runOn(h, ['SELECT BIG']); // stopped at 501 (no transaction open yet): no flags arrive
  assert.equal(h.sessions[0].probes, 2);
  assert.equal(h.svc.txState('c1').open, true);

  await runOn(h, ['SELECT LOST']);
  assert.equal(h.sessions[0].probes, 2, 'a gone session is not probed');
});

test('typed SET autocommit flips the reported mode', async () => {
  const h = setup();
  await runOn(h, ['SET autocommit = 0']);
  assert.equal(h.svc.txState('c1').manual, true);
  assert.equal(h.txStates.at(-1)?.state.manual, true);
  await runOn(h, ['SET autocommit = 1']);
  assert.equal(h.svc.txState('c1').manual, false);
});

test('idle close waits while a transaction is open and resumes once it closes', async () => {
  const h = setup({ idleMs: 10 });
  await runOn(h, ['BEGIN']);
  await pause(40);
  assert.equal(h.sessions[0].closed, 0, 'not closed while open');
  await runOn(h, ['COMMIT']);
  await until(() => h.sessions[0].closed === 1, 1000);
  assert.deepEqual(h.lost, []);
});

test('lost: a cancel that destroys the session (no kill by id) while open reports it and closes the state', async () => {
  const h = setup({ canKill: false });
  await runOn(h, ['BEGIN']);
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'rs', statements: ['SELECT SLEEP(5)'] }, s);
  await until(() => h.sessions[0].runs.length === 2);
  await h.svc.cancel('c1', 'rs');
  await until(ended(s));
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.equal(h.svc.txState('c1').open, false);
  assert.equal(h.txStates.at(-1)?.state.open, false);
});

test('lost: a driver-internal destroy (no onGone) during a statement is caught after the run', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  await runOn(h, ['SELECT LOST']);
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.equal(h.svc.txState('c1').open, false);
});

test('lost: a probe that fails destroys the session and reports the open transaction', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].probeError = new Error('Server did not answer in time');
  await runOn(h, ['SELECT FAIL']);
  assert.ok(h.sessions[0].destroyed >= 1);
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  await runOn(h, ['SELECT n']);
  assert.equal(h.sessions.length, 2, 'the next run opens a fresh session');
});

test('lost: onGone, closeTab and closeForDataSource while open report it; nothing without a transaction', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].lose();
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.equal(h.svc.txState('c1').open, false);

  await runOn(h, ['BEGIN']);
  await h.svc.closeTab('c1');
  assert.deepEqual(h.lost, [['c1', 'ds1'], ['c1', 'ds1']]);

  await runOn(h, ['BEGIN'], { tabId: 'c2' });
  await h.svc.closeForDataSource('ds2');
  assert.deepEqual(h.lost.at(-1), ['c2', 'ds2']);

  const n = h.lost.length;
  const events = h.txStates.length;
  await runOn(h, ['SELECT n']);
  await h.svc.closeTab('c1');
  await runOn(h, ['SELECT n'], { tabId: 'c2' });
  h.sessions.at(-1)!.lose();
  assert.equal(h.lost.length, n);
  assert.equal(h.txStates.length, events);
});

test('closeAll({ quiet: true }) closes an open transaction without reporting it lost', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  await h.svc.closeAll({ quiet: true });
  assert.deepEqual(h.lost, []);
  assert.equal(h.svc.txState('c1').open, false);
  assert.equal(h.txStates.at(-1)?.state.open, false);
  await runOn(h, ['BEGIN']);
  await h.svc.closeAll();
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
});

test('mode: Manual without a session is recorded; the next session opens with autocommit off', async () => {
  const h = setup();
  const seq0 = h.svc.txState('c1').seq;
  const ack = await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true });
  assert.ok(ack.ok && ack.state.seq > seq0);
  const state = { open: false, since: null, manual: true, seq: ack.state.seq };
  assert.deepEqual(ack, { ok: true, state });
  assert.deepEqual(h.txStates, [{ tabId: 'c1', state }]);
  assert.equal(h.opened.length, 0, 'no session opened for it');
  await runOn(h, ['UPDATE t SET a = 1']);
  assert.equal(h.inits[0].autocommit, false);
  assert.equal(h.svc.txState('c1').open, true, 'a write in Manual opens a transaction');
});

test('mode: Manual on an open session runs SET autocommit = 0 there; Manual survives an idle close', async () => {
  const h = setup({ idleMs: 20 });
  await runOn(h, ['SELECT n']);
  const ack = await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true });
  assert.ok(ack.ok && ack.state.manual);
  assert.equal(h.sessions[0].runs.at(-1)?.sql, 'SET autocommit = 0');
  await until(() => h.sessions[0].closed === 1, 1000);
  await runOn(h, ['SELECT n']);
  assert.deepEqual(h.inits.map((i) => i.autocommit), [true, false]);
  assert.equal(h.svc.txState('c1').manual, true);
  // A typed SET autocommit = 0 survives an idle close too (F7).
  const g = setup({ idleMs: 20 });
  await runOn(g, ['SET autocommit = 0']);
  await until(() => g.sessions[0].closed === 1, 1000);
  await runOn(g, ['SELECT n']);
  assert.equal(g.inits[1].autocommit, false);
});

test('mode: refusals: Manual → Auto while open, read-only, busy, other window, unknown or table tab', async () => {
  const h = setup();
  await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true });
  await runOn(h, ['UPDATE t SET a = 1']);
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: false }), { ok: false, error: MESSAGES.txOpen });
  assert.equal(h.svc.txState('c1').manual, true);

  h.sources.get('ds2')!.readOnly = true;
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'c2', windowId: 'w1', manual: true }), { ok: false, error: MESSAGES.txReadOnly });

  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'rs', statements: ['SELECT SLEEP(5)'] }, s);
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: false }), { ok: false, error: MESSAGES.busy });
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback' }), { ok: false, error: MESSAGES.busy });
  await until(() => h.sessions[0].runs.length === 2);
  await h.svc.cancel('c1', 'rs');
  await until(ended(s));

  h.owners.set('c1', 'w2');
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: false }), { ok: false, error: MESSAGES.otherWindow });
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback' }), { ok: false, error: MESSAGES.otherWindow });
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'nope', windowId: 'w1', manual: true }), { ok: false, error: MESSAGES.tabNotFound });
  assert.deepEqual(await h.svc.setTxMode({ tabId: 't1', windowId: 'w1', manual: true }), { ok: false, error: MESSAGES.tabNotFound });
  assert.deepEqual(await h.svc.endTx({ tabId: 't1', windowId: 'w1', action: 'commit' }), { ok: false, error: MESSAGES.tabNotFound });
});

test('endTx: Commit on prod asks first, then runs COMMIT; Roll back runs at once; nothing open → no statement', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' }), { ok: true, state: h.svc.txState('c1') });
  await runOn(h, ['BEGIN']);
  const runs = () => h.sessions[0].runs.map((r) => r.sql);
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' }), { ok: false, confirm: { target: 'Dev' } });
  assert.deepEqual(runs(), ['BEGIN']);
  const ack = await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit', confirmed: true });
  assert.ok(ack.ok && !ack.state.open);
  assert.deepEqual(runs(), ['BEGIN', 'COMMIT']);

  await runOn(h, ['BEGIN']);
  const rb = await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback' });
  assert.ok(rb.ok && !rb.state.open);
  assert.deepEqual(runs(), ['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK']);

  // Nothing open: ok, and no statement runs.
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback' }), { ok: true, state: h.svc.txState('c1') });
  assert.equal(runs().length, 4);
  assert.deepEqual(h.lost, []);
});

test('endTx with since: only the transaction answered about ends; a mismatch runs nothing', async () => {
  const h = setup();
  const runs = () => h.sessions[0].runs.map((r) => r.sql);
  await runOn(h, ['BEGIN']);
  const since = h.svc.txState('c1').since;
  assert.equal(typeof since, 'number');
  // Another transaction's since, or null: nothing runs, the transaction stays.
  for (const other of [since! - 1, null]) {
    assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit', since: other }), { ok: false, error: MESSAGES.txChanged });
    assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback', since: other }), { ok: false, error: MESSAGES.txChanged });
  }
  assert.deepEqual(runs(), ['BEGIN']);
  assert.equal(h.svc.txState('c1').open, true);
  // The matching one commits.
  const ack = await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit', since });
  assert.ok(ack.ok && !ack.state.open);
  assert.deepEqual(runs(), ['BEGIN', 'COMMIT']);
  // Nothing open any more: an answer about it is a mismatch too; without since, ok as before.
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback', since }), { ok: false, error: MESSAGES.txChanged });
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'rollback' }), { ok: true, state: h.svc.txState('c1') });
  assert.deepEqual(runs(), ['BEGIN', 'COMMIT']);
});

test('endTx with since on prod: a mismatch answers the error, not the question', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  await runOn(h, ['BEGIN'], { confirmed: true });
  const since = h.svc.txState('c1').since!;
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit', since: since + 1 }), { ok: false, error: MESSAGES.txChanged });
  assert.deepEqual(await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit', since }), { ok: false, confirm: { target: 'Dev' } });
});

test('endTx: a server error answers its redacted text; the session stays', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].failOn = /^COMMIT$/;
  const ack = await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' });
  assert.ok(!ack.ok && 'error' in ack && /Lock wait/.test(ack.error) && !ack.error.includes(PASSWORD), JSON.stringify(ack));
  assert.equal(h.sessions[0].probes, 1, 'the failure is followed by a probe');
  assert.equal(h.svc.txState('c1').open, true);
  // The tab is free again.
  h.sessions[0].failOn = null;
  assert.ok((await h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' })).ok);
});

test('transactions() and openTransactions() list console tabs only', async () => {
  const h = setup();
  const t = sink();
  await h.svc.run({ tabId: 't1', windowId: 'w1', runId: 'rt' }, t);
  await until(ended(t));
  await runOn(h, ['BEGIN']);
  await h.svc.setTxMode({ tabId: 'c2', windowId: 'w1', manual: true });
  const all = h.svc.transactions();
  assert.deepEqual(Object.keys(all).sort(), ['c1', 'c2']);
  assert.equal(all.c1.open, true);
  assert.deepEqual(all.c2, { open: false, since: null, manual: true, seq: h.txStates.at(-1)!.state.seq });
  assert.deepEqual(h.svc.openTransactions(), [{ tabId: 'c1', dataSourceId: 'ds1', since: all.c1.since }]);
});

test('prod: BEGIN / START TRANSACTION ask like COMMIT while a transaction is open (an implicit commit)', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  const ask = (statements: string[]) => h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r', statements }, sink());
  // No transaction open: they run without asking.
  await runOn(h, ['BEGIN']);
  assert.equal(h.svc.txState('c1').open, true);
  assert.deepEqual(await ask(['BEGIN']), { ok: false, confirm: { target: 'Dev', statements: ['BEGIN'], commitsOpenTx: true } });
  assert.deepEqual(await ask(['START TRANSACTION']), { ok: false, confirm: { target: 'Dev', statements: ['START TRANSACTION'], commitsOpenTx: true } });
  // Rolling back and savepoints commit nothing: still no question.
  await runOn(h, ['SAVEPOINT a', 'ROLLBACK TO a', 'RELEASE SAVEPOINT a', 'ROLLBACK']);
  assert.equal(h.svc.txState('c1').open, false);
  await runOn(h, ['START TRANSACTION']);
  await runOn(h, ['ROLLBACK']);
  // A write earlier in the same run may have opened one.
  assert.deepEqual(await ask(['BEGIN', 'UPDATE t SET a = 1', 'BEGIN']), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1', 'BEGIN'], commitsOpenTx: true },
  });
});

test('mode: a console on a source made read-only reopens with autocommit on, and reports Auto', async () => {
  const h = setup();
  await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true });
  h.sources.get('ds1')!.readOnly = true;
  await runOn(h, ['SELECT n']);
  assert.deepEqual(h.inits.map((i) => [i.readOnly, i.autocommit]), [[true, true]]);
  assert.equal(h.svc.txState('c1').manual, false);
});

test('txState and transactions() report Auto for a read-only source, even with Manual recorded', async () => {
  const h = setup();
  await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true });
  assert.equal(h.svc.txState('c1').manual, true);
  h.sources.get('ds1')!.readOnly = true;
  assert.equal(h.svc.txState('c1').manual, false);
  assert.equal(h.svc.transactions().c1.manual, false);
  h.sources.get('ds1')!.readOnly = false;
  assert.equal(h.svc.txState('c1').manual, true, 'the recorded mode comes back with a writable source');
});

test('lost: closeTab while a Commit is running reports the loss exactly once', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].hangOn = /^COMMIT$/;
  const commit = h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' });
  await until(() => h.sessions[0].runs.at(-1)?.sql === 'COMMIT');
  await h.svc.closeTab('c1');
  const ack = await commit;
  assert.equal(ack.ok, false);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.deepEqual(h.lostOpts, [{ duringCommit: true }], 'the Commit may have applied: the loss is uncertain');
  assert.equal(h.svc.txState('c1').open, false);
});

test('idle close: a timer armed before a transaction opened keeps the session (its own txOpen re-check)', async () => {
  const h = setup({ idleMs: 20 });
  await runOn(h, ['SELECT n']); // arms the idle timer, no transaction
  // The transaction state turns open without a re-arm: the timer must re-check when it fires.
  const entry = (h.svc as unknown as { sessions: Map<string, { txOpen: boolean; idle: unknown }> }).sessions.get('c1')!;
  assert.ok(entry.idle, 'the idle timer is armed');
  entry.txOpen = true;
  await pause(60);
  assert.equal(h.sessions[0].closed, 0, 'not closed while open');
  assert.deepEqual(h.lost, []);
  entry.txOpen = false;
  await h.svc.closeAll({ quiet: true });
});

test('seq: starts at the service start clock and grows past it, so a restarted server outranks the old one', async () => {
  const before = Date.now();
  const h = setup();
  const base = h.svc.txState('c1').seq;
  assert.ok(base >= before && base <= Date.now());
  for (let i = 0; i < 5; i++) await runOn(h, [i % 2 ? 'COMMIT' : 'BEGIN']);
  const seqs = h.txStates.map((e) => e.state.seq);
  assert.ok(seqs.every((v, i) => v > (i ? seqs[i - 1] : base)), 'strictly growing');
  await pause(5);
  // A restart: the new service's states, unchanged ones included, outrank the old service's last.
  const restarted = setup();
  assert.ok(restarted.svc.txState('c1').seq > seqs.at(-1)!);
});

test('transactions() keeps a tab whose state changed after its session went, with the closed state', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const open = h.svc.txState('c1');
  h.sessions[0].lose();
  assert.equal(h.txStates.at(-1)?.state.open, false);
  const all = h.svc.transactions();
  assert.equal(all.c1.open, false);
  assert.ok(all.c1.seq > open.seq);
  assert.deepEqual(all.c1, h.txStates.at(-1)?.state);
});

// ---- grid Submit into an open transaction ----

const upd = (change: number, id: number): PlannedChange => ({ change, op: 'update', sql: 'UPDATE `s`.`t` SET `name` = ? WHERE `id` = ?', params: ['a', String(id)] });
const ins = (change: number): PlannedChange => ({ change, op: 'insert', sql: 'INSERT INTO `s`.`t` (`name`) VALUES (?)', params: ['b'] });
const gridPlan = (statements: PlannedChange[]) => ({
  statements,
  counts: { updates: statements.filter((s) => s.op === 'update').length, inserts: statements.filter((s) => s.op === 'insert').length, deletes: 0 },
});
const oneRow = (s: FakeSession) => (sql: string) => (/^(UPDATE|INSERT|DELETE)/.test(sql) ? Promise.resolve<DbRunOutcome>({ kind: 'ok', affectedRows: 1, info: '', tx: { ...s.tx } }) : null);

test('grid into tx: SAVEPOINT, the statements, RELEASE on the console session; applied in the transaction', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].onRun = oneRow(h.sessions[0]);
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(1, 2), ins(0)]));
  assert.deepEqual(r, { kind: 'applied', updated: 1, inserted: 1, deleted: 0, inTransaction: true });
  assert.deepEqual(h.sessions[0].runs.map((x) => x.sql), [
    'BEGIN', `SAVEPOINT ${GRID_SAVEPOINT}`, upd(1, 2).sql, ins(0).sql, `RELEASE SAVEPOINT ${GRID_SAVEPOINT}`,
  ]);
  assert.deepEqual(h.sessions[0].runs[2].params, ['a', '2']);
  assert.equal(h.sessions.length, 1, 'no new session');
  assert.equal(h.svc.txState('c1').open, true);
  // The tab is free again.
  await runOn(h, ['ROLLBACK']);
  assert.deepEqual(h.lost, []);
});

test('grid into tx: null without an open transaction there (the Submit then fails, running nothing)', async () => {
  const h = setup();
  assert.equal(await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)])), null, 'no session');
  await runOn(h, ['SELECT n']);
  assert.equal(await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)])), null, 'no transaction');
  await runOn(h, ['BEGIN']);
  assert.equal(await h.svc.applyInTransaction('c1', 'ds2', gridPlan([upd(0, 1)])), null, 'another data source');
  assert.equal(await h.svc.applyInTransaction('t1', 'ds1', gridPlan([upd(0, 1)])), null, 'a table tab');
  assert.equal(await h.svc.applyInTransaction('nope', 'ds1', gridPlan([upd(0, 1)])), null, 'no such tab');
  assert.equal(h.sessions[0].runs.length, 2, 'nothing ran');
});

test('grid into tx: a dead session (connection lost with the transaction open) is null and runs nothing', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  assert.equal(h.svc.txState('c1').open, true);
  s.lose();
  const before = s.runs.length;
  assert.equal(await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)])), null);
  assert.equal(s.runs.length, before, 'nothing ran on the dead session');
  assert.equal(h.sessions.length, 1, 'no session opened for it');
});

test('grid into tx: a 0-row update rolls back to the savepoint; the transaction stays open', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = (sql) => (/^UPDATE/.test(sql) && /"3"/.test(JSON.stringify(s.runs.at(-1)?.params))
    ? Promise.resolve<DbRunOutcome>({ kind: 'ok', affectedRows: 0, info: '', tx: { ...s.tx } })
    : oneRow(s)(sql));
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1), upd(1, 3), upd(2, 5)]));
  assert.deepEqual(r, { kind: 'failed', change: 1, error: CHANGESET_MESSAGES.changed });
  assert.deepEqual(s.runs.map((x) => x.sql).slice(-2), [upd(1, 3).sql, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`]);
  assert.equal(s.runs.filter((x) => x.sql.startsWith('UPDATE')).length, 2, 'no third statement');
  assert.equal(h.svc.txState('c1').open, true);
  assert.deepEqual(h.lost, []);
});

test('grid into tx: a server-side rollback during the submit is reported', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = (sql) => {
    if (/^UPDATE/.test(sql)) {
      s.tx.inTransaction = false; // a deadlock: MySQL rolled the whole transaction back
      return Promise.reject(Object.assign(new Error(`Deadlock found near '${PASSWORD}'`), { errno: 1213 }));
    }
    if (/^ROLLBACK TO/.test(sql)) return Promise.reject(Object.assign(new Error('SAVEPOINT argus_grid_submit does not exist'), { errno: 1305 }));
    return oneRow(s)(sql);
  };
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([ins(0), upd(1, 2)]));
  assert.ok(r?.kind === 'failed', JSON.stringify(r));
  assert.equal(r.change, 1);
  assert.ok(r.error.endsWith(' The server rolled back the open transaction.'), r.error);
  assert.ok(r.error.includes('Deadlock') && !r.error.includes(PASSWORD));
  assert.equal(h.svc.txState('c1').open, false);
  assert.equal(h.txStates.at(-1)?.state.open, false);
  assert.equal(s.destroyed, 0, 'the session stays');
});

test('grid into tx: a busy tab answers the busy failure', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'rs', statements: ['SELECT SLEEP(5)'] }, s);
  assert.deepEqual(await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)])), { kind: 'failed', change: null, error: MESSAGES.busy });
  await h.svc.cancel('c1', 'rs');
  await until(ended(s));
});

test('grid into tx: the timeout KILLs, rolls back to the savepoint and answers timeout; the transaction stays', async () => {
  const h = setup({ changesetTimeoutMs: 30 });
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = oneRow(s);
  s.hangOn = /^INSERT/;
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1), ins(1)]));
  assert.deepEqual(r, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.timeout });
  assert.equal(h.kills.length, 1);
  assert.equal(s.runs.at(-1)?.sql, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`);
  assert.equal(h.svc.txState('c1').open, true);
  assert.deepEqual(h.lost, []);
  s.hangOn = null;
  await runOn(h, ['ROLLBACK']);
});

test('grid into tx: a timeout that destroys the session answers closed and reports the loss', async () => {
  const h = setup({ changesetTimeoutMs: 30, canKill: false });
  await runOn(h, ['BEGIN']);
  h.sessions[0].hangOn = /^UPDATE/;
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)]));
  assert.deepEqual(r, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.closed });
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.equal(h.svc.txState('c1').open, false);
});

test('grid into tx: closing the tab mid-submit answers closed and reports the loss once', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].hangOn = /^UPDATE/;
  const pending = h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1)]));
  await until(() => h.sessions[0].runs.at(-1)?.sql.startsWith('UPDATE') === true);
  await h.svc.closeTab('c1');
  assert.deepEqual(await pending, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.closed });
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
});

test('grid into tx: a deadline whose KILL misses (the statement finished) runs nothing more and rolls back', async () => {
  const kills: number[] = [];
  // The KILL lands on nothing: the statement it aimed at has already returned.
  const h = setup({ changesetTimeoutMs: 20, kill: async (_ds, tid) => { kills.push(tid); } });
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = (sql) => (/^UPDATE/.test(sql) && s.runs.filter((x) => x.sql.startsWith('UPDATE')).length === 1
    ? new Promise<DbRunOutcome>((r) => setTimeout(() => r({ kind: 'ok', affectedRows: 1, info: '', tx: { ...s.tx } }), 60))
    : oneRow(s)(sql));
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1), upd(1, 2)]));
  assert.deepEqual(r, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.timeout });
  assert.equal(kills.length, 1);
  assert.deepEqual(s.runs.map((x) => x.sql), ['BEGIN', `SAVEPOINT ${GRID_SAVEPOINT}`, upd(0, 1).sql, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`]);
  assert.equal(h.svc.txState('c1').open, true);
  assert.deepEqual(h.lost, []);
});

test('grid into tx: a transaction that ends under a statement stops the Submit before any further DML', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = (sql) => {
    if (/^UPDATE/.test(sql)) {
      s.tx.inTransaction = false; // the server ended the transaction, yet the statement reported a row
      return Promise.resolve<DbRunOutcome>({ kind: 'ok', affectedRows: 1, info: '', tx: { ...s.tx } });
    }
    if (/^ROLLBACK TO/.test(sql)) return Promise.reject(Object.assign(new Error('SAVEPOINT argus_grid_submit does not exist'), { errno: 1305 }));
    return oneRow(s)(sql);
  };
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(0, 1), ins(1)]));
  assert.deepEqual(r, { kind: 'failed', change: 0, error: CHANGESET_MESSAGES.txRolledBack });
  assert.deepEqual(s.runs.map((x) => x.sql), ['BEGIN', `SAVEPOINT ${GRID_SAVEPOINT}`, upd(0, 1).sql, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`]);
  assert.equal(h.svc.txState('c1').open, false);
});

// ---- final fix wave: I2, Minor 1, Minor 2 ----

/** The session rolls the transaction back under a failing statement (deadlock 1213). */
const deadlockOn = (h: ReturnType<typeof setup>, re: RegExp) => {
  const s = h.sessions[0];
  s.onRun = (sql) => {
    if (!re.test(sql)) return null;
    s.tx.inTransaction = false;
    return Promise.reject(Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { errno: 1213 }));
  };
};

test('I2: a statement whose failure rolled the transaction back says so in its error', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  deadlockOn(h, /^UPDATE/);
  const s = await runOn(h, ['UPDATE t SET a = 1']);
  const err = s.events.find((e) => e.type === 'error');
  assert.ok(err?.type === 'error');
  assert.match(err.message, /^Deadlock found/);
  assert.ok(err.message.endsWith(` ${CHANGESET_MESSAGES.txRolledBack}`), err.message);
  assert.equal(h.svc.txState('c1').open, false);
  assert.deepEqual(h.lost, [], 'the session stays: not a lost connection');
});

test('I2: a failure that leaves the transaction open, or with none open, adds nothing', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = await runOn(h, ['SELECT FAIL']);
  const err = s.events.find((e) => e.type === 'error');
  assert.ok(err?.type === 'error' && !err.message.includes(CHANGESET_MESSAGES.txRolledBack));
  await runOn(h, ['ROLLBACK']);
  const s2 = await runOn(h, ['SELECT FAIL']);
  const err2 = s2.events.find((e) => e.type === 'error');
  assert.ok(err2?.type === 'error' && !err2.message.includes(CHANGESET_MESSAGES.txRolledBack));
});

test('Minor 1: BEGIN while open, COMMIT AND CHAIN and ROLLBACK AND CHAIN restart since and bump seq', async () => {
  const h = setup();
  const s0 = h.sessions;
  await runOn(h, ['BEGIN']);
  const first = h.svc.txState('c1');
  assert.equal(first.open, true);
  const chainOn = (sql: RegExp) => {
    s0[0].onRun = (q) => (sql.test(q) ? Promise.resolve({ kind: 'ok', affectedRows: 0, info: '', tx: { ...s0[0].tx } }) : null);
  };
  for (const stmt of ['BEGIN', 'COMMIT AND CHAIN', 'ROLLBACK WORK AND CHAIN']) {
    const prev = h.svc.txState('c1');
    await pause(3);
    if (stmt !== 'BEGIN') chainOn(/AND CHAIN/);
    await runOn(h, [stmt]);
    const next = h.svc.txState('c1');
    assert.equal(next.open, true, stmt);
    assert.ok(next.since !== null && prev.since !== null && next.since > prev.since, `${stmt}: since moves`);
    assert.ok(next.seq > prev.seq, `${stmt}: seq grows`);
    assert.deepEqual(h.txStates.at(-1)?.state, next, `${stmt}: the change is reported`);
  }
  // A plain statement inside the transaction leaves since alone.
  const before = h.svc.txState('c1');
  await runOn(h, ['SELECT n']);
  assert.deepEqual(h.svc.txState('c1'), before);
});

test('Minor 2: a lost connection during a typed or button COMMIT reports an uncertain loss', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  h.sessions[0].hangOn = /^COMMIT$/;
  const s = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'rc', statements: ['COMMIT'] }, s);
  await until(() => h.sessions[0].runs.at(-1)?.sql === 'COMMIT');
  h.sessions[0].lose();
  await until(ended(s));
  assert.deepEqual(h.lostOpts, [{ duringCommit: true }]);

  await runOn(h, ['BEGIN']);
  h.sessions[1].hangOn = /^COMMIT$/;
  const ack = h.svc.endTx({ tabId: 'c1', windowId: 'w1', action: 'commit' });
  await until(() => h.sessions[1].runs.at(-1)?.sql === 'COMMIT');
  h.sessions[1].lose();
  assert.equal((await ack).ok, false);
  assert.deepEqual(h.lostOpts, [{ duringCommit: true }, { duringCommit: true }]);

  // Not during a Commit: the plain loss.
  await runOn(h, ['BEGIN']);
  h.sessions[2].lose();
  assert.deepEqual(h.lostOpts.at(-1), {});
});

test('I4: prod asks with commitsOpenTx when a run commits the open (or run-opened) transaction implicitly', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  const ask = (statements: string[]) => h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r', statements }, sink());
  // Nothing open: DDL asks without the flag.
  assert.deepEqual(await ask(['CREATE TABLE x (a int)']), { ok: false, confirm: { target: 'Dev', statements: ['CREATE TABLE x (a int)'] } });
  // A BEGIN earlier in the run opens one that the DDL then commits.
  assert.deepEqual(await ask(['BEGIN', 'UPDATE t SET a = 1', 'DROP TABLE x']), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1', 'DROP TABLE x'], commitsOpenTx: true },
  });
  // Auto mode: an earlier write autocommits, so there is nothing open to commit.
  assert.deepEqual(await ask(['UPDATE t SET a = 1', 'DROP TABLE x']), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1', 'DROP TABLE x'] },
  });
  await runOn(h, ['BEGIN']);
  for (const sql of ['COMMIT', 'ALTER TABLE t ADD b int', 'SET autocommit = 1', 'LOCK TABLES t WRITE', 'TRUNCATE t']) {
    assert.deepEqual(await ask([sql]), { ok: false, confirm: { target: 'Dev', statements: [sql], commitsOpenTx: true } }, sql);
  }
  // A plain write in the open transaction commits nothing.
  assert.deepEqual(await ask(['UPDATE t SET a = 1']), { ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1'] } });
});

test('I4: Manual mode: a write earlier in the run may open the transaction the DDL commits', async () => {
  const h = setup();
  h.sources.get('ds1')!.color = 'prod';
  assert.deepEqual(await h.svc.setTxMode({ tabId: 'c1', windowId: 'w1', manual: true }), { ok: true, state: h.svc.txState('c1') });
  assert.deepEqual(await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r', statements: ['UPDATE t SET a = 1', 'DROP TABLE x'] }, sink()), {
    ok: false, confirm: { target: 'Dev', statements: ['UPDATE t SET a = 1', 'DROP TABLE x'], commitsOpenTx: true },
  });
});

// ---- T8-M4: the Submit's rows never stay in the transaction ----

test('grid into tx: a failed RELEASE SAVEPOINT rolls back to the savepoint; the rows leave the transaction', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = oneRow(s);
  s.failOn = /^RELEASE SAVEPOINT/;
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(1, 2)]));
  assert.ok(r?.kind === 'failed' && r.change === null && !r.error.includes(PASSWORD), JSON.stringify(r));
  assert.deepEqual(s.runs.map((x) => x.sql).slice(-2), [`RELEASE SAVEPOINT ${GRID_SAVEPOINT}`, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`]);
  assert.equal(h.svc.txState('c1').open, true, 'the user’s own work stays');
  assert.deepEqual(h.lost, []);
});

test('grid into tx: a failed RELEASE whose ROLLBACK TO also fails drops the session (the rows go with it)', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = oneRow(s);
  s.failOn = /^(RELEASE SAVEPOINT|ROLLBACK TO)/;
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(1, 2)]));
  assert.deepEqual(r, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.closed });
  assert.ok(s.destroyed >= 1, 'the session is dropped');
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  assert.equal(h.svc.txState('c1').open, false);
});

test('grid into tx: a ROLLBACK TO that fails with anything but 1305 drops the session', async () => {
  const h = setup();
  await runOn(h, ['BEGIN']);
  const s = h.sessions[0];
  s.onRun = (sql) => (/^UPDATE/.test(sql)
    ? Promise.resolve<DbRunOutcome>({ kind: 'ok', affectedRows: 0, info: '', tx: { ...s.tx } })
    : oneRow(s)(sql));
  s.failOn = /^ROLLBACK TO/; // errno 1205, not ER_SP_DOES_NOT_EXIST
  const r = await h.svc.applyInTransaction('c1', 'ds1', gridPlan([upd(1, 2)]));
  assert.deepEqual(r, { kind: 'failed', change: null, error: CHANGESET_MESSAGES.closed });
  assert.equal(s.runs.at(-1)?.sql, `ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`);
  assert.ok(s.destroyed >= 1);
  assert.deepEqual(h.lost, [['c1', 'ds1']]);
  // The next run opens a fresh session: nothing of the Submit is left anywhere.
  await runOn(h, ['SELECT n']);
  assert.equal(h.sessions.length, 2);
});
