import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbResultColumn, DbResultEvent, DbTab, DbTableDetail } from '@argus/shared';
import type { DbConnectOptions, DbRowSink, DbRunOutcome, DbSession, DbSessionInit } from './drivers/types.js';
import { ConsoleService, MESSAGES, tablePage, type DbResultSink } from './ConsoleService.js';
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
}

/** What a statement does, by its text. */
async function script(s: FakeSession, sql: string, params: unknown[], sink: DbRowSink, tableRows: number): Promise<DbRunOutcome> {
  const rows = (from: number, to: number): DbRunOutcome => {
    sink.columns([COL]);
    for (let i = from; i < to; i++) {
      if (!sink.row([i + 1])) {
        s.sawFalse = true;
        return { kind: 'rows', stopped: true, tx: null };
      }
    }
    return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
  };
  if (/SLEEP/.test(sql)) return new Promise<DbRunOutcome>(() => {});
  const use = /^\s*use\s+`?([^`\s]+)`?/i.exec(sql);
  if (use) {
    s.schema = use[1];
    return { kind: 'ok', affectedRows: 0, info: '', tx: { inTransaction: false, autocommit: true } };
  }
  if (sql === 'SELECT DATABASE()') {
    sink.columns([COL]);
    sink.row([s.schema]);
    return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
  }
  if (/^(UPDATE|INSERT|DELETE)/i.test(sql)) return { kind: 'ok', affectedRows: 3, info: 'Rows matched: 3', tx: { inTransaction: false, autocommit: true } };
  if (/FAIL/.test(sql)) throw Object.assign(new Error(`You have an error near '${PASSWORD}'`), { errno: 1064 });
  if (/T3024/.test(sql)) throw Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { errno: 3024 });
  if (/LOST/.test(sql)) {
    s.destroy();
    throw fatal('The connection to the server was lost.');
  }
  if (/WIDE/.test(sql)) {
    sink.columns(Array.from({ length: 20 }, () => COL));
    for (let i = 0; i < 30; i++) sink.row(Array.from({ length: 20 }, (_, c) => `${c}`.repeat(60000)));
    return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
  }
  if (/^SELECT \* FROM/.test(sql)) {
    assert.deepEqual(params, [], 'a table page has no parameters (G4)');
    const offset = Number(/ OFFSET (\d+)$/.exec(sql)?.[1]);
    return rows(offset, Math.min(offset + 501, tableRows));
  }
  if (/BIG/.test(sql)) return rows(0, 2000);
  return rows(0, 3);
}

function makeSession(threadId: number, canKill: boolean, tableRows: () => number): FakeSession {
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
    probeTx: async () => ({ inTransaction: false, autocommit: true }),
    run(sql, params, sink) {
      if (!open) return Promise.reject(fatal('The session is closed.'));
      s.runs.push({ sql, params });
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
      const s = makeSession(100 + sessions.length, canKill, () => tableRows);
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
  });
  return {
    svc, tabs, sources, owners, kills, killMayOpen, sessions, inits, opened, described,
    setTableRows: (n: number) => { tableRows = n; },
    setCanKill: (v: boolean) => { canKill = v; },
    gateNextOpen: (p: Promise<void>) => { gate = p; },
    setResolveThrows: (v: boolean) => { resolveThrows = v; },
  };
}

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
  assert.deepEqual(h.inits, [{ maxExecutionMs: 60000, readOnly: false }]);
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
  assert.deepEqual(h.inits, [{ maxExecutionMs: 60000, readOnly: true }]);
  // The console on the same source stays writable.
  const c = sink();
  await h.svc.run({ tabId: 'c1', windowId: 'w1', runId: 'r2', statements: ['SELECT n'] }, c);
  await until(ended(c));
  assert.deepEqual(h.inits[1], { maxExecutionMs: 60000, readOnly: false });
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
  assert.deepEqual(h.inits, [{ maxExecutionMs: 20, readOnly: false }]);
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
