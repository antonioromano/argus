import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbCell, DbCellRequest, DbCellValue, DbExportOptions, DbExportRequest, DbExportStatus, DbResultColumn, DbTableDetail } from '@argus/shared';
import type { DbConnectOptions, DbRowSink, DbRunOutcome, DbSession, DbSessionInit } from '../drivers/types.js';
import { ExportService, ExportError, validateExportRequest, type DbExportHost } from './ExportService.js';
import type { ExportValue, ExportWriter } from './writers.js';

const connect: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: 'hunter2-pw', tls: 'off', connectTimeoutMs: 1000 };
const options = (over: Partial<DbExportOptions> = {}): DbExportOptions => ({
  format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true, ...over,
});
const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VAR_STRING', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});
const until = async (pred: () => boolean, what = 'condition') => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > 2000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
};

interface FakeWriter extends ExportWriter {
  path: string;
  calls: string[];
  rows: ExportValue[][];
  columns: DbResultColumn[] | null;
}

interface SessionScript {
  columns?: DbResultColumn[];
  rows?: unknown[][];
  /** Never ends on its own: settles only when killed, closed or destroyed. */
  hang?: boolean;
}

function harness(o: {
  color?: 'prod' | 'none'; readOnly?: boolean;
  statement?: { dataSourceId: string; sql: string; params: unknown[]; schema?: string | null } | null;
  pick?: string | null; host?: boolean; script?: SessionScript;
  rowFails?: Error; timeoutMs?: number; cut?: number;
  fetchCell?: (id: string, req: DbCellRequest) => Promise<DbCellValue | null>;
  renameFails?: Error;
  fullValueBudget?: number;
} = {}) {
  const opened: DbSessionInit[] = [];
  const runs: Array<{ sql: string; params: unknown[] }> = [];
  const sessions: Array<{ closed: number; destroyed: number }> = [];
  const kills: Array<{ threadId: number; mayOpen: boolean }> = [];
  const writers: FakeWriter[] = [];
  const picks: Array<{ defaultName: string; extension: string }> = [];
  const windowIds: Array<string | undefined> = [];
  const revealed: string[] = [];
  const statementCalls: unknown[][] = [];
  const cells: DbCellRequest[] = [];
  const fetchMayOpen: boolean[] = [];
  const described: Array<[string, string]> = [];
  const renames: Array<[string, string]> = [];
  const script = o.script ?? { columns: [col('id', { numeric: true })], rows: [[1], [2], [3]] };

  const session = (): DbSession => {
    const mark = { closed: 0, destroyed: 0 };
    sessions.push(mark);
    let open = true;
    let abort: ((err: Error) => void) | null = null;
    const gone = () => { open = false; abort?.(Object.assign(new Error('The session was closed.'), { fatal: true })); };
    return {
      threadId: 77, canKill: true,
      serverVersion: () => '8.0',
      isOpen: () => open,
      probeTx: async () => ({ inTransaction: false, autocommit: true }),
      run: (sql: string, params: unknown[], sink: DbRowSink, kill: (t: number) => Promise<void>) => {
        runs.push({ sql, params });
        void kill;
        return new Promise<DbRunOutcome>((resolve, reject) => {
          abort = reject;
          void (async () => {
            sink.columns(script.columns ?? []);
            for (const r of script.rows ?? []) {
              if (!(await sink.row(r))) {
                resolve({ kind: 'rows', stopped: true, tx: null });
                return;
              }
            }
            if (!script.hang) resolve({ kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } });
          })().catch(reject);
        });
      },
      close: async () => { mark.closed++; gone(); },
      destroy: () => { mark.destroyed++; gone(); },
    };
  };
  const host: DbExportHost = {
    pickSavePath: async (p) => { picks.push({ defaultName: p.defaultName, extension: p.extension }); windowIds.push(p.windowId); return o.pick === undefined ? `/Users/me/Documents/${p.defaultName}` : o.pick; },
    reveal: (p) => { revealed.push(p); },
  };
  let lastSession: DbSession | null = null;
  const svc = new ExportService({
    driver: { openSession: async (_c, init) => { opened.push(init); lastSession = session(); return lastSession; } },
    resolve: (id) => (id === 'ds1' ? connect : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'Prod DB', color: o.color ?? 'none', readOnly: o.readOnly ?? false } : undefined),
    host: () => (o.host === false ? undefined : host),
    statementOf: (...args) => {
      statementCalls.push(args);
      return o.statement === undefined ? { dataSourceId: 'ds1', sql: 'SELECT id FROM s.t', params: [] } : o.statement;
    },
    describe: async (_id, schema, table) => { described.push([schema, table]); return { schema, name: table } as unknown as DbTableDetail; },
    fetchCell: async (id, req, _detail, mayOpen) => { cells.push(req); fetchMayOpen.push(mayOpen); return o.fetchCell ? o.fetchCell(id, req) : null; },
    rename: async (from, to) => { if (o.renameFails) throw o.renameFails; renames.push([from, to]); },
    kill: async (_id, threadId, mayOpen) => { kills.push({ threadId, mayOpen }); },
    openWriter: (path) => {
      const w: FakeWriter = {
        path, calls: [], rows: [], columns: null,
        begin: async (cols) => { w.calls.push('begin'); w.columns = cols; },
        row: async (cells) => {
          if (o.rowFails) throw o.rowFails;
          w.calls.push('row');
          w.rows.push(cells);
        },
        end: async () => { w.calls.push('end'); },
        abort: async () => { w.calls.push('abort'); },
        changedCells: () => o.cut ?? 0,
      };
      writers.push(w);
      return w;
    },
    timeoutMs: o.timeoutMs,
    fullValueBudget: o.fullValueBudget,
  });
  const finished = async (id: string): Promise<DbExportStatus> => {
    await until(() => svc.status(id)?.state !== 'running', 'the export to finish');
    return svc.status(id)!;
  };
  return { svc, opened, runs, sessions, kills, writers, picks, windowIds, revealed, statementCalls, cells, fetchMayOpen, described, renames, finished, lastSession: () => lastSession };
}

const whole = (over: Partial<DbExportRequest> = {}): DbExportRequest => ({
  options: options(), scope: 'whole', name: 'result', source: { tabId: 'tab1', runId: 'run1', index: 0 }, ...over,
});
const rowsReq = (columns: DbResultColumn[], rows: DbCell[][], over: Partial<DbExportRequest> = {}): DbExportRequest => ({
  options: options(), scope: 'rows', name: 'users', columns, rows, ...over,
});
const started = (r: Awaited<ReturnType<ExportService['start']>>): DbExportStatus => {
  assert.ok(!('canceled' in r), 'the export started');
  return r as DbExportStatus;
};

test('dialog cancelled → { canceled: true } and nothing opened', async () => {
  const h = harness({ pick: null });
  assert.deepEqual(await h.svc.start('ds1', whole()), { canceled: true });
  assert.equal(h.writers.length, 0);
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.picks, [{ defaultName: 'result.csv', extension: 'csv' }]);
});

test('the suggested name is sanitized and gets the format extension', async () => {
  const h = harness({ pick: null });
  await h.svc.start('ds1', whole({ name: '../a/b:c\u0000.', options: options({ format: 'markdown' }) }));
  await h.svc.start('ds1', whole({ name: '   ', options: options({ format: 'xlsx' }) }));
  await h.svc.start('ds1', whole({ name: 'users', options: options({ format: 'jsonl' }) }));
  assert.deepEqual(h.picks.map((p) => p.defaultName), ['a-b-c.md', 'export.xlsx', 'users.jsonl']);
});

test('whole export opens READ ONLY', async () => {
  const h = harness({ readOnly: false });
  const s = started(await h.svc.start('ds1', whole()));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.deepEqual(h.opened, [{ maxExecutionMs: 600000, readOnly: true }]);
  assert.equal(h.sessions.length, 1);
  assert.ok(h.sessions[0].closed + h.sessions[0].destroyed > 0, 'the session is closed after');
});

test('whole export adds no params', async () => {
  const sql = 'SELECT * FROM `s`.`a?b`';
  const h = harness({ statement: { dataSourceId: 'ds1', sql, params: [] } });
  const s = started(await h.svc.start('ds1', whole()));
  await h.finished(s.id);
  assert.deepEqual(h.runs, [{ sql, params: [] }]);
  assert.deepEqual(h.statementCalls, [['tab1', 'run1', 0]]);
});

test('a statementOf answer with params is out of date (409), before the dialog', async () => {
  const h = harness({ statement: { dataSourceId: 'ds1', sql: 'SELECT ?', params: [1] } });
  await assert.rejects(h.svc.start('ds1', whole()), (e: ExportError) => e.status === 409 && e.message === 'This result is out of date. Run it again.');
  assert.equal(h.picks.length, 0);
  assert.equal(h.opened.length, 0);
});

test('whole: a result that is gone, of another data source, or not a read is out of date', async () => {
  for (const statement of [
    null,
    { dataSourceId: 'ds2', sql: 'SELECT 1', params: [] },
    { dataSourceId: 'ds1', sql: 'DELETE FROM t', params: [] },
  ]) {
    const h = harness({ statement });
    await assert.rejects(h.svc.start('ds1', whole()), (e: ExportError) => e.status === 409 && e.message === 'This result is out of date. Run it again.');
    assert.equal(h.picks.length, 0);
  }
});

test('whole on a prod source needs confirmed (409 confirm); rows scope does not', async () => {
  const h = harness({ color: 'prod' });
  await assert.rejects(h.svc.start('ds1', whole()), (e: ExportError) => e.status === 409 && e.confirm && e.message === 'Confirm the export first.');
  assert.equal(h.picks.length, 0);
  started(await h.svc.start('ds1', whole({ confirmed: true })));
  started(await h.svc.start('ds1', rowsReq([col('a')], [['x']])));
});

test('no host → 501; unknown data source → 404', async () => {
  await assert.rejects(harness({ host: false }).svc.start('ds1', whole()), (e: ExportError) => e.status === 501 && e.message === 'Export needs the Argus app.');
  await assert.rejects(harness().svc.start('nope', whole()), (e: ExportError) => e.status === 404);
});

test('status counts rows and carries only the base name, never a path', async () => {
  const h = harness({ script: { columns: [col('n')], rows: [[1], [2], [3], [4]] } });
  const s = started(await h.svc.start('ds1', whole()));
  assert.equal(s.state, 'running');
  assert.equal(s.fileName, 'result.csv');
  const done = await h.finished(s.id);
  assert.equal(done.rows, 4);
  assert.deepEqual(h.writers[0].calls, ['begin', 'row', 'row', 'row', 'row', 'end']);
  assert.match(h.writers[0].path, /^\/Users\/me\/Documents\/\.result\.csv\.argus-export-[0-9a-f]{16}$/);
  assert.deepEqual(h.renames, [[h.writers[0].path, '/Users/me/Documents/result.csv']]);
  for (const st of [s, done]) assert.ok(!JSON.stringify(st).includes('/Users'), JSON.stringify(st));
  assert.deepEqual(Object.keys(done).sort(), ['fileName', 'id', 'rows', 'state']);
});

test('whole: driver values become export values (binary stays a Buffer)', async () => {
  const bin = Buffer.from([0xca, 0xfe]);
  const h = harness({ script: { columns: [col('a'), col('b'), col('c'), col('d')], rows: [[bin, '12.50', 7, null]] } });
  const s = started(await h.svc.start('ds1', whole()));
  await h.finished(s.id);
  assert.deepEqual(h.writers[0].rows, [[bin, '12.50', 7, null]]);
  assert.ok(Buffer.isBuffer(h.writers[0].rows[0][0]));
});

test('cancel kills and removes the file', async () => {
  const h = harness({ script: { columns: [col('n')], rows: [[1]], hang: true } });
  const s = started(await h.svc.start('ds1', whole()));
  await until(() => h.writers[0]?.rows.length === 1, 'a row');
  assert.equal(await h.svc.cancel(s.id), true);
  const done = await h.finished(s.id);
  assert.equal(done.state, 'cancelled');
  assert.equal(done.error, undefined);
  assert.deepEqual(h.kills, [{ threadId: 77, mayOpen: true }]);
  assert.ok(h.writers[0].calls.includes('abort'));
  assert.ok(!h.writers[0].calls.includes('end'));
  assert.ok(h.sessions[0].closed + h.sessions[0].destroyed > 0);
  assert.equal(await h.svc.cancel('unknown'), false);
});

test('write failure removes the partial file', async () => {
  const disk = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const h = harness({ rowFails: disk });
  const s = started(await h.svc.start('ds1', whole()));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'error');
  assert.equal(done.error, 'ENOSPC: no space left on device, write');
  assert.ok(h.writers[0].calls.includes('abort'));
  assert.ok(h.sessions[0].closed + h.sessions[0].destroyed > 0);
});

test('an export over its timeout is stopped with a kill and removed', async () => {
  const h = harness({ timeoutMs: 20, script: { columns: [col('n')], rows: [], hang: true } });
  const s = started(await h.svc.start('ds1', whole()));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'error');
  assert.equal(done.error, 'Stopped after 0.02 s (export timeout).');
  assert.equal(h.kills.length, 1);
  assert.ok(h.writers[0].calls.includes('abort'));
});

test('the default timeout reads as 10 min', async () => {
  const { exportTimeoutMessage, EXPORT_TIMEOUT_MS } = await import('./ExportService.js');
  assert.equal(EXPORT_TIMEOUT_MS, 600000);
  assert.equal(exportTimeoutMessage(EXPORT_TIMEOUT_MS), 'Stopped after 10 min (export timeout).');
});

test('closeAll cancels running exports without opening a pool for the kill', async () => {
  const h = harness({ script: { columns: [col('n')], rows: [[1]], hang: true } });
  const a = started(await h.svc.start('ds1', whole()));
  const b = started(await h.svc.start('ds1', rowsReq([col('a')], [['x']])));
  await until(() => h.writers[0]?.rows.length === 1, 'a row');
  await h.svc.closeAll();
  assert.equal(h.svc.status(a.id)?.state, 'cancelled');
  assert.ok(['done', 'cancelled'].includes(h.svc.status(b.id)!.state));
  assert.deepEqual(h.kills, [{ threadId: 77, mayOpen: false }]);
  assert.ok(h.writers[0].calls.includes('abort'));
  assert.ok(h.sessions[0].closed + h.sessions[0].destroyed > 0);
});

test('closeForDataSource stops only that data source\'s exports', async () => {
  const h = harness({ script: { columns: [col('n')], rows: [[1]], hang: true } });
  const a = started(await h.svc.start('ds1', whole()));
  await until(() => h.writers[0]?.rows.length === 1, 'a row');
  await h.svc.closeForDataSource('other');
  assert.equal(h.svc.status(a.id)?.state, 'running');
  await h.svc.closeForDataSource('ds1');
  const done = h.svc.status(a.id)!;
  assert.equal(done.state, 'error', 'a disconnect, edit or delete tells the user (the tracker shows errors)');
  assert.equal(done.error, 'Export stopped: the connection was closed.');
  assert.ok(h.writers[0].calls.includes('abort'));
  assert.deepEqual(h.kills, [{ threadId: 77, mayOpen: false }], 'the kill never opens a pool');
});

test('rows scope fills a truncated cell by PK and counts an unfetchable one', async () => {
  const columns = [col('id', { primaryKey: true, numeric: true }), col('body'), col('expr', { table: '', tableAlias: '', orgName: '' })];
  const long = (preview: string): DbCell => ({ kind: 'text', preview, bytes: 70000, truncated: true });
  const h = harness({
    fetchCell: async (_id, req) => (req.key.id === 1 ? { kind: 'text', value: 'FULL ONE', bytes: 8 } : null),
  });
  const s = started(await h.svc.start('ds1', rowsReq(columns, [
    [1, long('pre1'), 'a'],
    [2, long('pre2'), long('pre3')],
  ])));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.equal(done.rows, 2);
  assert.equal(done.truncatedCells, 2, 'row 2 body (lookup failed) and the expression column (no table)');
  assert.deepEqual(h.writers[0].rows, [[1, 'FULL ONE', 'a'], [2, 'pre2', 'pre3']]);
  assert.deepEqual(h.cells, [
    { schema: 's', table: 't', column: 'body', key: { id: 1 } },
    { schema: 's', table: 't', column: 'body', key: { id: 2 } },
  ]);
  assert.equal(h.opened.length, 0, 'rows scope opens no session');
});

test('rows scope: binary cells become Buffers, fetched binary from hex', async () => {
  const columns = [col('id', { primaryKey: true }), col('blob'), col('small')];
  const h = harness({ fetchCell: async () => ({ kind: 'binary', value: 'cafebabe', bytes: 4 }) });
  const s = started(await h.svc.start('ds1', rowsReq(columns, [
    ['k', { kind: 'binary', preview: '0xcafe', bytes: 4, truncated: true }, { kind: 'binary', preview: '0x0102', bytes: 2, truncated: false }],
  ])));
  await h.finished(s.id);
  const [row] = h.writers[0].rows;
  assert.deepEqual(row, ['k', Buffer.from('cafebabe', 'hex'), Buffer.from([1, 2])]);
});

test('rows scope: a fetch that throws counts as unfetchable', async () => {
  const h = harness({ fetchCell: async () => { throw new Error('pool down'); } });
  const s = started(await h.svc.start('ds1', rowsReq([col('id', { primaryKey: true }), col('b')], [[1, { kind: 'text', preview: 'p', bytes: 9e4, truncated: true }]])));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.equal(done.truncatedCells, 1);
});

test('rows scope as SQL refuses a value it could not read in full and removes the file', async () => {
  const h = harness();
  const s = started(await h.svc.start('ds1', rowsReq([col('b')], [[{ kind: 'text', preview: 'p', bytes: 9e4, truncated: true }]], { options: options({ format: 'sql' }) })));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'error');
  assert.match(done.error!, /couldn't be read in full/);
  assert.ok(h.writers[0].calls.includes('abort'));
});

test('XLSX cut values finish the export with a warning count', async () => {
  const h = harness({ cut: 3 });
  const s = started(await h.svc.start('ds1', whole({ options: options({ format: 'xlsx' }) })));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.equal(done.changedCells, 3);
  assert.equal(done.warning, "3 values were changed to fit Excel. Export as CSV for full values.");
  const one = harness({ cut: 1 });
  const s1 = started(await one.svc.start('ds1', whole({ options: options({ format: 'xlsx' }) })));
  assert.equal((await one.finished(s1.id)).warning, "1 value was changed to fit Excel. Export as CSV for full values.");
});

test('reveal goes by export id, only for a finished export', async () => {
  const h = harness();
  const s = started(await h.svc.start('ds1', whole()));
  await h.finished(s.id);
  assert.equal(h.svc.reveal(s.id), true);
  assert.deepEqual(h.revealed, ['/Users/me/Documents/result.csv']);
  assert.equal(h.svc.reveal('nope'), false);
});

test('a database error is redacted', async () => {
  const h = harness();
  (h.svc as unknown as { deps: { driver: { openSession: unknown } } }).deps.driver.openSession = async () => {
    throw Object.assign(new Error("Access denied for 'u' using password hunter2-pw"), { code: 'ER_ACCESS_DENIED_ERROR' });
  };
  const s = started(await h.svc.start('ds1', whole()));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'error');
  assert.ok(!done.error!.includes('hunter2-pw'), done.error);
  assert.ok(h.writers[0].calls.includes('abort'));
});

test('validateExportRequest: shapes, options and the CSV delimiter', () => {
  const ok = validateExportRequest(rowsReq([col('a')], [['x'], [null], [1]]));
  assert.ok(typeof ok !== 'string');
  for (const escapeFormulas of [true, false]) {
    const req = validateExportRequest(whole({ options: options({ escapeFormulas }) }));
    assert.ok(typeof req !== 'string' && req.options.escapeFormulas === escapeFormulas);
  }
  for (const bad of [
    null, 'x', {},
    { ...whole(), scope: 'everything' },
    { ...whole(), source: undefined },
    { ...whole(), source: { tabId: 'bad id!', runId: 'r', index: 0 } },
    { ...whole(), options: { ...options(), format: 'pdf' } },
    { ...whole(), options: { ...options(), headers: 'yes' } },
    { ...whole(), options: { ...options(), escapeFormulas: undefined } },
    { ...whole(), options: { ...options(), escapeFormulas: 'on' } },
    { ...whole(), name: 7 },
    rowsReq([col('a')], [['x', 'y']]),
    rowsReq([col('a')], [[{ kind: 'text' }]] as unknown as DbCell[][]),
    rowsReq([col('a')], [[{ kind: 'binary', preview: 'zz', bytes: 1, truncated: false }]]),
    rowsReq([], []),
    { ...rowsReq([col('a')], [['x']]), rows: 'x' },
  ]) {
    assert.equal(typeof validateExportRequest(bad), 'string', JSON.stringify(bad));
  }
  for (const [delimiter, quote] of [['', '"'], [',,', '"'], ['\n', '"'], [',', '\r'], [',', ','], ['\r', ';']]) {
    assert.equal(
      validateExportRequest(whole({ options: options({ delimiter, quote }) })),
      'The delimiter and the quote must each be one character, not a line break, and different from each other.',
    );
  }
});

// ---- fix round: temp file, stopped exports, schema, window, strict body ----

test('the file is written to a temp file beside the target and renamed over it only on success', async () => {
  const h = harness({ rowFails: new Error('ENOSPC: no space left on device') });
  const s = started(await h.svc.start('ds1', whole()));
  await h.finished(s.id);
  assert.match(h.writers[0].path, /\/\.result\.csv\.argus-export-/);
  assert.ok(h.writers[0].calls.includes('abort'), 'only the temp file is removed');
  assert.deepEqual(h.renames, [], 'the original file is never touched');

  const c = harness({ script: { columns: [col('n')], rows: [[1]], hang: true } });
  const cs = started(await c.svc.start('ds1', whole()));
  await until(() => c.writers[0]?.rows.length === 1, 'a row');
  await c.svc.cancel(cs.id);
  await c.finished(cs.id);
  assert.deepEqual(c.renames, []);
});

test('a failed rename is an error and removes the temp file', async () => {
  const h = harness({ renameFails: Object.assign(new Error("EACCES: permission denied, rename -> '/Users/me/Documents/result.csv'"), { code: 'EACCES' }) });
  const s = started(await h.svc.start('ds1', whole()));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'error');
  assert.ok(!done.error!.includes('/Users'), done.error);
  assert.ok(h.writers[0].calls.includes('abort'));
});

test('a stopped rows export fetches no more truncated cells (never reopens a pool)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const columns = [col('id', { primaryKey: true }), col('a'), col('b'), col('c')];
  const long = (p: string): DbCell => ({ kind: 'text', preview: p, bytes: 9e4, truncated: true });
  const h = harness({ fetchCell: async () => { await gate; return { kind: 'text', value: 'FULL', bytes: 4 }; } });
  const s = started(await h.svc.start('ds1', rowsReq(columns, [[1, long('pa'), long('pb'), long('pc')], [2, long('qa'), 'x', 'y']])));
  await until(() => h.cells.length === 1, 'the first fetch');
  const closing = h.svc.closeAll();
  release();
  await closing;
  assert.equal(h.svc.status(s.id)?.state, 'cancelled');
  assert.equal(h.cells.length, 1, 'no fetch after the stop');
  assert.deepEqual(h.fetchMayOpen, [true]);
});

test('whole export re-runs in the schema the result was produced in', async () => {
  const h = harness({ statement: { dataSourceId: 'ds1', sql: 'SELECT * FROM t', params: [], schema: 'other`db' } });
  const s = started(await h.svc.start('ds1', whole()));
  assert.equal((await h.finished(s.id)).state, 'done');
  assert.deepEqual(h.runs, [{ sql: 'USE `other``db`', params: [] }, { sql: 'SELECT * FROM t', params: [] }]);
  for (const schema of [null, undefined]) {
    const n = harness({ statement: { dataSourceId: 'ds1', sql: 'SELECT 1', params: [], schema } });
    await n.finished(started(await n.svc.start('ds1', whole())).id);
    assert.deepEqual(n.runs, [{ sql: 'SELECT 1', params: [] }]);
  }
});

test('the requesting window id reaches the host; never a path', async () => {
  const h = harness({ pick: null });
  await h.svc.start('ds1', whole({ windowId: 'win_2' }));
  await h.svc.start('ds1', whole());
  assert.deepEqual(h.windowIds, ['win_2', undefined]);
  assert.equal(typeof validateExportRequest(whole({ windowId: 'bad id/..' })), 'string');
});

test('validateExportRequest rejects unknown keys at every level', () => {
  const extra = { surprise: 1 };
  for (const bad of [
    { ...whole(), ...extra },
    { ...whole(), path: '/etc/passwd' },
    { ...whole(), options: { ...options(), ...extra } },
    { ...whole(), source: { tabId: 'tab1', runId: 'run1', index: 0, ...extra } },
    { ...rowsReq([col('a')], [['x']]), columns: [{ ...col('a'), ...extra }] },
    rowsReq([col('a')], [[{ kind: 'text', preview: 'p', bytes: 1, truncated: false, ...extra } as DbCell]]),
  ]) {
    assert.equal(validateExportRequest(bad), 'Invalid export request.', JSON.stringify(bad));
  }
});

// ---- final fix round: projection, describe cache, full-value budget ----

const long = (preview: string, bytes = 9e4): DbCell => ({ kind: 'text', preview, bytes, truncated: true });

test('rows scope with `cols`: values are completed by a key outside the projection; only the projection is written', async () => {
  const columns = [col('id', { primaryKey: true, numeric: true }), col('body'), col('title')];
  const h = harness({ fetchCell: async (_id, req) => ({ kind: 'text', value: `FULL ${req.key.id}`, bytes: 6 }) });
  const s = started(await h.svc.start('ds1', rowsReq(columns, [[1, long('p1'), 'A'], [2, long('p2'), 'B']], { cols: [1] })));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.equal(done.truncatedCells, undefined);
  assert.deepEqual(h.writers[0].columns, [columns[1]]);
  assert.deepEqual(h.writers[0].rows, [['FULL 1'], ['FULL 2']]);
  assert.deepEqual(h.cells.map((c) => c.key), [{ id: 1 }, { id: 2 }]);

  // As SQL too: the same selection is no longer refused as partial.
  const q = harness({ fetchCell: async () => ({ kind: 'text', value: 'FULL', bytes: 4 }) });
  const qs = started(await q.svc.start('ds1', rowsReq(columns, [[1, long('p1'), 'A']], { cols: [2, 1], options: options({ format: 'sql' }) })));
  assert.equal((await q.finished(qs.id)).state, 'done');
  assert.deepEqual(q.writers[0].columns, [columns[2], columns[1]]);
  assert.deepEqual(q.writers[0].rows, [['A', 'FULL']]);
});

test('validateExportRequest: `cols` is a non-empty list of unique column indexes, rows scope only', () => {
  const columns = [col('id'), col('a')];
  const ok = validateExportRequest(rowsReq(columns, [['1', 'x']], { cols: [1, 0] }));
  assert.ok(typeof ok !== 'string' && JSON.stringify(ok.cols) === '[1,0]');
  for (const cols of [[], [2], [-1], [0, 0], [0.5], ['0'], 'x', null, Array.from({ length: 3 }, () => 0)]) {
    assert.equal(validateExportRequest({ ...rowsReq(columns, [['1', 'x']]), cols }), 'Invalid export request.', JSON.stringify(cols));
  }
  assert.equal(validateExportRequest({ ...whole(), cols: [0] }), 'Invalid export request.');
});

test('rows scope describes each table once per export', async () => {
  const columns = [
    col('id', { primaryKey: true }), col('a'), col('b'),
    col('oid', { table: 'o', tableAlias: 'o', primaryKey: true }), col('c', { table: 'o', tableAlias: 'o' }),
  ];
  const h = harness({ fetchCell: async () => ({ kind: 'text', value: 'F', bytes: 1 }) });
  const s = started(await h.svc.start('ds1', rowsReq(columns, [
    [1, long('a'), long('b'), 9, long('c')],
    [2, long('a'), long('b'), 8, long('c')],
  ])));
  await h.finished(s.id);
  assert.equal(h.cells.length, 6);
  assert.deepEqual(h.described, [['s', 't'], ['s', 'o']]);
  // A second export describes again (the cache lives with the job).
  const s2 = started(await h.svc.start('ds1', rowsReq(columns.slice(0, 2), [[1, long('a')]])));
  await h.finished(s2.id);
  assert.deepEqual(h.described, [['s', 't'], ['s', 'o'], ['s', 't']]);
});

test('rows scope stops fetching full values past the budget: previews are written and counted, SQL is refused', async () => {
  const columns = [col('id', { primaryKey: true }), col('body')];
  const rows: DbCell[][] = [[1, long('p1')], [2, long('p2')], [3, long('p3')]];
  const h = harness({ fullValueBudget: 10, fetchCell: async (_id, req) => ({ kind: 'text', value: 'FULL', bytes: 6 + Number(req.key.id) }) });
  const s = started(await h.svc.start('ds1', rowsReq(columns, rows)));
  const done = await h.finished(s.id);
  assert.equal(done.state, 'done');
  assert.deepEqual(h.writers[0].rows, [[1, 'FULL'], [2, 'p2'], [3, 'p3']]);
  assert.equal(done.truncatedCells, 2);
  assert.equal(h.cells.length, 2, 'no fetch once the budget is spent');
  assert.match(done.warning!, /Full values stop after 256 MB per export/);

  const q = harness({ fullValueBudget: 10, fetchCell: async () => ({ kind: 'text', value: 'FULL', bytes: 8 }) });
  const qs = started(await q.svc.start('ds1', rowsReq(columns, rows, { options: options({ format: 'sql' }) })));
  const qd = await q.finished(qs.id);
  assert.equal(qd.state, 'error');
  assert.match(qd.error!, /couldn't be read in full/);
});

test('the full-value budget is 256 MiB and lives in limits.ts', async () => {
  const { FULL_VALUE_EXPORT_BUDGET_BYTES } = await import('../limits.js');
  assert.equal(FULL_VALUE_EXPORT_BUDGET_BYTES, 256 * 1024 * 1024);
});

test('closeAll (quit, beta off) still ends an export as cancelled, with no error', async () => {
  const h = harness({ script: { columns: [col('n')], rows: [[1]], hang: true } });
  const a = started(await h.svc.start('ds1', whole()));
  await until(() => h.writers[0]?.rows.length === 1, 'a row');
  await h.svc.closeAll();
  assert.equal(h.svc.status(a.id)?.state, 'cancelled');
  assert.equal(h.svc.status(a.id)?.error, undefined);
});
