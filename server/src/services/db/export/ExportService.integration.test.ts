import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadStream } from 'fs';
import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { createInterface } from 'readline';
import ExcelJS from 'exceljs';
import type { DbExportRequest, DbExportStatus, DbResultEvent, DbTab } from '@argus/shared';
import { mysqlDriver } from '../drivers/mysql.js';
import { createDbWiring } from '../dbWiring.js';
import type { DbTabStore } from '../../../persistence/DbTabStore.js';
import type { DbTxMarkerStore } from '../../../persistence/DbTxMarkerStore.js';
import type { DbConsoleStore } from '../../../persistence/DbConsoleStore.js';

/** Opt-in: a throwaway MySQL 8 server, e.g. mysql://root:<pw>@127.0.0.1:33306/db. */
const url = process.env.ARGUS_TEST_MYSQL_URL;

const ROWS = Number(process.env.ARGUS_IT_EXPORT_ROWS || 400000);
const csv = { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'NULL', dates: 'asIs', escapeFormulas: true } as const;

async function until(pred: () => boolean, ms: number): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function countLines(file: string): Promise<{ lines: number; first: string[] }> {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let lines = 0;
  const first: string[] = [];
  for await (const line of rl) {
    if (lines < 3) first.push(line);
    lines++;
  }
  return { lines, first };
}

test('export integration: whole result streams with bounded memory, XLSX cut, rows by PK, cancel, close', { skip: !url, timeout: 300000 }, async () => {
  const u = new URL(url!);
  const schema = `argus_it_x_${process.pid}`;
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000, database: schema,
  };
  const dir = await mkdtemp(path.join(tmpdir(), 'argus-export-it-'));
  const side = await mysqlDriver.connect({ ...opts, database: undefined });
  let saved: DbTab[] = [];
  let poolsOpened = 0;
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    driver: { ...mysqlDriver, openPool: (o) => { poolsOpened++; return mysqlDriver.openPool(o); } },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'IT', color: 'none', readOnly: true } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    exportHost: () => ({ pickSavePath: async (o) => path.join(dir, o.defaultName), reveal: () => {} }),
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });

  /** Runs a tab (table tab, or console statements) and waits for its end. */
  const run = async (tab: DbTab, runId: string, statements?: string[]) => {
    const events: DbResultEvent[] = [];
    const ack = await w.consoles.run({ tabId: tab.id, windowId: 'w1', runId, statements }, { emit: (e) => events.push(e) });
    assert.deepEqual(ack, { ok: true });
    await until(() => events.some((e) => e.type === 'end'), 30000);
    assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events.find((e) => e.type === 'error')));
    return events;
  };
  const exportOf = async (req: DbExportRequest): Promise<DbExportStatus> => {
    const r = await w.exports.start('ds1', req);
    assert.ok(!('canceled' in r));
    return r;
  };
  const finished = async (id: string, ms = 120000): Promise<DbExportStatus> => {
    await until(() => w.exports.status(id)?.state !== 'running', ms);
    return w.exports.status(id)!;
  };
  const exists = (f: string) => access(f).then(() => true, () => false);

  try {
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.big (n INT PRIMARY KEY, s VARCHAR(200), b VARBINARY(8), d DATETIME, x DECIMAL(20,2))`);
    await side.query('SET SESSION cte_max_recursion_depth = 1000000');
    await side.query(`INSERT INTO \`${schema}\`.big
      WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${ROWS})
      SELECT n, CONCAT(REPEAT('v', 150), ',"', n), UNHEX('CAFE'), '2026-12-14 10:11:12', n / 4 FROM seq`);
    await side.query(`CREATE TABLE \`${schema}\`.wide (id INT PRIMARY KEY, txt LONGTEXT)`);
    await side.query(`INSERT INTO \`${schema}\`.wide VALUES (1, REPEAT('w', 40000)), (2, REPEAT('z', 70000)), (3, 'short')`);

    // ---- whole result of a table tab: every row, bounded memory ----
    const opened = await w.tabs.open({ dataSourceId: 'ds1', kind: 'table', schema, table: 'big' }, true);
    assert.ok(opened.ok);
    await run(opened.tab, 'r1');
    // Live memory: with --expose-gc, each sample collects first, so garbage between GCs doesn't count.
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const base = process.memoryUsage();
    let peakHeap = base.heapUsed;
    let peakRss = base.rss;
    let samples = 0;
    const sampler = setInterval(() => {
      gc?.();
      const m = process.memoryUsage();
      samples++;
      peakHeap = Math.max(peakHeap, m.heapUsed);
      peakRss = Math.max(peakRss, m.rss);
    }, 50);
    const t0 = Date.now();
    const big = await exportOf({ options: csv, scope: 'whole', name: 'big', source: { tabId: opened.tab.id, runId: 'r1', index: 0 } });
    const bigDone = await finished(big.id);
    clearInterval(sampler);
    const ms = Date.now() - t0;
    assert.equal(bigDone.state, 'done', bigDone.error);
    assert.equal(bigDone.rows, ROWS);
    const file = path.join(dir, 'big.csv');
    const size = (await stat(file)).size;
    const { lines, first } = await countLines(file);
    assert.equal(lines, ROWS + 1);
    assert.equal(first[0], 'n,s,b,d,x');
    assert.equal(first[1], `1,"${'v'.repeat(150)},""1",0xcafe,2026-12-14 10:11:12,0.25`);
    const heapGrowth = peakHeap - base.heapUsed;
    const rssGrowth = peakRss - base.rss;
    console.log(`[it] whole export: ${ROWS} rows, ${(size / 1048576).toFixed(1)} MB in ${ms} ms; live heap +${(heapGrowth / 1048576).toFixed(1)} MB (${samples} samples${gc ? ', after gc' : ', no --expose-gc'}), rss +${(rssGrowth / 1048576).toFixed(1)} MB`);
    // The file is ~78 MB: live memory must not grow with it (rows stream through, the disk paces the socket).
    if (gc) assert.ok(heapGrowth < 32 * 1048576, `live heap grew ${heapGrowth} bytes`);
    assert.ok(size > ROWS * 150, `file is ${size} bytes`);

    // ---- XLSX: a value over Excel's limit is cut and counted ----
    const con = await w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
    assert.ok(con.ok);
    await run(con.tab, 'r2', [`SELECT id, txt FROM \`${schema}\`.wide ORDER BY id`]);
    const x = await exportOf({ options: { ...csv, format: 'xlsx' }, scope: 'whole', name: 'wide', source: { tabId: con.tab.id, runId: 'r2', index: 0 } });
    const xDone = await finished(x.id);
    assert.equal(xDone.state, 'done', xDone.error);
    assert.equal(xDone.changedCells, 2);
    assert.equal(xDone.warning, "2 values were changed to fit Excel. Export as CSV for full values.");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.join(dir, 'wide.xlsx'));
    assert.equal(String(wb.worksheets[0]!.getRow(2).getCell(2).value).length, 32767);
    assert.equal(wb.worksheets[0]!.getRow(4).getCell(2).value, 'short');

    // ---- the console session changed since the result: refused ----
    await run(con.tab, 'r3', [`SELECT id FROM \`${schema}\`.wide`, `USE \`${schema}\``]);
    await assert.rejects(
      w.exports.start('ds1', { options: csv, scope: 'whole', name: 'x', source: { tabId: con.tab.id, runId: 'r3', index: 0 } }),
      { message: 'This result is out of date. Run it again.' },
    );

    // ---- a console USE before the read: the export re-runs in that schema, not the default ----
    const other = `${schema}_o`;
    await side.query(`CREATE DATABASE \`${other}\``);
    await side.query(`CREATE TABLE \`${other}\`.t (v INT PRIMARY KEY)`);
    await side.query(`INSERT INTO \`${other}\`.t VALUES (7), (8)`);
    await run(con.tab, 'r3b', [`USE \`${other}\``, 'SELECT v FROM t ORDER BY v']);
    const used = await exportOf({ options: csv, scope: 'whole', name: 'used', source: { tabId: con.tab.id, runId: 'r3b', index: 1 } });
    const usedDone = await finished(used.id);
    assert.equal(usedDone.state, 'done', usedDone.error);
    assert.equal(await readFile(path.join(dir, 'used.csv'), 'utf8'), 'v\n7\n8\n');

    // ---- rows scope: a truncated preview completed by primary key ----
    const cols = [
      { name: 'id', type: 'LONG', schema, table: 'wide', tableAlias: 'wide', orgName: 'id', primaryKey: true, numeric: true },
      { name: 'txt', type: 'BLOB', schema, table: 'wide', tableAlias: 'wide', orgName: 'txt', primaryKey: false, numeric: false },
    ];
    const r = await exportOf({
      options: { ...csv, format: 'jsonl', headers: false }, scope: 'rows', name: 'sel', columns: cols,
      rows: [[2, { kind: 'text', preview: 'zzz', bytes: 70000, truncated: true }]],
    });
    const rDone = await finished(r.id);
    assert.equal(rDone.state, 'done', rDone.error);
    assert.equal(rDone.truncatedCells, undefined);
    assert.equal(await readFile(path.join(dir, 'sel.jsonl'), 'utf8'), JSON.stringify([2, 'z'.repeat(70000)]) + '\n');

    // ---- a selection without its key column (`cols`): still completed by key, as SQL too ----
    const p = await exportOf({
      options: { ...csv, format: 'sql' }, scope: 'rows', name: 'proj', columns: cols, cols: [1],
      rows: [[2, { kind: 'text', preview: 'zzz', bytes: 70000, truncated: true }]],
    });
    const pDone = await finished(p.id);
    assert.equal(pDone.state, 'done', pDone.error);
    const projSql = await readFile(path.join(dir, 'proj.sql'), 'utf8');
    assert.ok(projSql.includes(`'${'z'.repeat(70000)}'`), 'the full value, not the preview');
    assert.ok(!/`id`/.test(projSql), 'only the projected column is written');

    // ---- cancel: KILL QUERY lands, the temp file is removed, the file it would replace survives ----
    await writeFile(path.join(dir, 'slow.csv'), 'ORIGINAL');
    await run(con.tab, 'r4', [`SELECT n, SLEEP(0.002) FROM \`${schema}\`.big`]);
    const slow = await exportOf({ options: csv, scope: 'whole', name: 'slow', source: { tabId: con.tab.id, runId: 'r4', index: 0 } });
    await until(() => (w.exports.status(slow.id)?.rows ?? 0) > 10, 10000);
    assert.equal(await w.exports.cancel(slow.id), true);
    const slowDone = await finished(slow.id, 10000);
    assert.equal(slowDone.state, 'cancelled');
    assert.equal(await readFile(path.join(dir, 'slow.csv'), 'utf8'), 'ORIGINAL');
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes('argus-export')), []);

    // ---- a stopped rows export fetches no more truncated cells: no pool reopened after a close ----
    const many = await exportOf({
      options: { ...csv, format: 'jsonl', headers: false }, scope: 'rows', name: 'many', columns: cols,
      rows: Array.from({ length: 400 }, () => [2, { kind: 'text', preview: 'zzz', bytes: 70000, truncated: true }]),
    });
    await until(() => (w.exports.status(many.id)?.rows ?? 0) >= 1, 10000);
    const poolsAtStop = poolsOpened;
    await w.closeAll();
    const manyDone = await finished(many.id, 10000);
    assert.equal(manyDone.state, 'cancelled');
    assert.ok(manyDone.rows < 400, `stopped early (${manyDone.rows} rows)`);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(poolsOpened, poolsAtStop, 'no pool reopened by a stopped rows export');
    assert.equal(await exists(path.join(dir, 'many.jsonl')), false);

    // ---- closeAll (quit) mid-export: stopped, file removed, no pool reopened ----
    await run(con.tab, 'r5', [`SELECT n, SLEEP(0.002) FROM \`${schema}\`.big`]);
    const quit = await exportOf({ options: csv, scope: 'whole', name: 'quit', source: { tabId: con.tab.id, runId: 'r5', index: 0 } });
    await until(() => (w.exports.status(quit.id)?.rows ?? 0) > 10, 10000);
    const poolsBefore = poolsOpened;
    await w.closeAll();
    assert.equal(w.exports.status(quit.id)?.state, 'cancelled');
    assert.equal(await exists(path.join(dir, 'quit.csv')), false);
    assert.equal(poolsOpened, poolsBefore, 'no pool reopened on the close path');
    // The destroyed session's statement dies with its socket (no pool was open for a KILL).
    const running = async () => Number(((await side.query(
      "SELECT COUNT(*) AS c FROM information_schema.PROCESSLIST WHERE INFO LIKE '%SLEEP(0.002)%' AND INFO NOT LIKE '%PROCESSLIST%'",
    )) as Array<{ c: unknown }>)[0].c);
    const tGone = Date.now();
    for (let i = 0; i < 300 && (await running()) > 0; i++) await new Promise((res) => setTimeout(res, 100));
    console.log(`[it] the closed export's statement left the server after ${Date.now() - tGone} ms`);
    assert.equal(await running(), 0, 'the export statement is gone from the server');
  } finally {
    await w.closeAll();
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.query(`DROP DATABASE IF EXISTS \`${schema}_o\``).catch(() => {});
    await side.close();
    await rm(dir, { recursive: true, force: true });
  }
});
