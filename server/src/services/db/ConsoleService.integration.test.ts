import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbResultEvent, DbTab } from '@argus/shared';
import { mysqlDriver } from './drivers/mysql.js';
import { describeTable } from './introspect.js';
import { ConsoleService, MESSAGES, type DbResultSink } from './ConsoleService.js';
import { EMIT_CAP_BYTES } from './limits.js';

/** Opt-in: a throwaway MySQL 8 server, e.g. mysql://root:<pw>@127.0.0.1:33306/db. */
const url = process.env.ARGUS_TEST_MYSQL_URL;

interface Rec extends DbResultSink { events: DbResultEvent[] }
const sink = (): Rec => {
  const events: DbResultEvent[] = [];
  return { events, emit(e) { events.push(e); } };
};

async function until(pred: () => boolean, ms: number): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const ended = (s: Rec) => () => s.events.some((e) => e.type === 'end');
const settledAt = (s: Rec, index: number) => () => s.events.some((e) => (e.type === 'done' || e.type === 'error') && e.index === index);
const values = (events: DbResultEvent[]) => events.flatMap((e) => (e.type === 'rows' ? e.rows.map((r) => r[0]) : []));

test('console integration: 501 cap + Load more, cancel, timeout, read-only, 1 MB emits', { skip: !url, timeout: 60000 }, async () => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_c_${process.pid}`;
  const side = await mysqlDriver.connect(opts); // setup, and the KILL side connection
  const meta = await mysqlDriver.openPool(opts); // table tabs' describe
  const tabs = new Map<string, DbTab>([
    ['c', { id: 'c', dataSourceId: 'rw', kind: 'console', title: 'c', createdAt: 0 }],
    ['ro', { id: 'ro', dataSourceId: 'ro', kind: 'console', title: 'ro', createdAt: 0 }],
    ['t', { id: 't', dataSourceId: 'rw', kind: 'table', title: 't', schema, table: 't', createdAt: 0 }],
    ['fast', { id: 'fast', dataSourceId: 'rw', kind: 'console', title: 'fast', createdAt: 0 }],
  ]);
  const sources = new Map([
    ['rw', { id: 'rw', name: 'RW', color: 'none' as const, readOnly: false }],
    ['ro', { id: 'ro', name: 'RO', color: 'none' as const, readOnly: true }],
  ]);
  const make = (timeoutMs?: number) => new ConsoleService({
    driver: mysqlDriver,
    resolve: (id) => (sources.has(id) ? { ...opts, database: schema } : null),
    dataSource: (id) => sources.get(id),
    tab: (id) => tabs.get(id),
    ownerOf: () => undefined,
    describe: (_ds, sch, table) => describeTable(meta, sch, table),
    kill: async (_ds, threadId) => { await side.query(`KILL QUERY ${Number(threadId)}`); },
    timeoutMs,
  });
  const svc = make();
  const short = make(1000);
  try {
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.t (n INT PRIMARY KEY)`);
    await side.query('SET SESSION cte_max_recursion_depth = 10000');
    await side.query(`INSERT INTO \`${schema}\`.t (n) WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000) SELECT n FROM c`);

    // 501 cap on a console statement, then Load more continues at offset 500 (row 501), no duplicates.
    const s = sink();
    assert.deepEqual(await svc.run({ tabId: 'c', windowId: 'w', runId: 'r1', statements: ['SELECT n FROM t ORDER BY n'] }, s), { ok: true });
    await until(ended(s), 10000);
    assert.deepEqual(values(s.events), Array.from({ length: 500 }, (_, i) => i + 1));
    const done = s.events.find((e) => e.type === 'done');
    assert.ok(done?.type === 'done' && done.hasMore && done.rowCount === 500, JSON.stringify(done));
    const more = sink();
    assert.deepEqual(await svc.fetchMore({ tabId: 'c', runId: 'r1', index: 0 }, more), { ok: true });
    await until(settledAt(more, 0), 10000);
    const firstRows = more.events.find((e) => e.type === 'rows');
    assert.ok(firstRows?.type === 'rows' && firstRows.offset === 500);
    assert.deepEqual(values(more.events), Array.from({ length: 500 }, (_, i) => i + 501));
    const done2 = more.events.find((e) => e.type === 'done');
    assert.ok(done2?.type === 'done' && done2.rowCount === 1000 && done2.hasMore);

    // A table tab pages with OFFSET the same way.
    const tt = sink();
    await svc.run({ tabId: 't', windowId: 'w', runId: 'r2' }, tt);
    await until(ended(tt), 10000);
    assert.deepEqual(values(tt.events).slice(0, 3), [1, 2, 3]);
    const tmore = sink();
    await svc.fetchMore({ tabId: 't', runId: 'r2', index: 0 }, tmore);
    await until(settledAt(tmore, 0), 10000);
    assert.equal(values(tmore.events)[0], 501);

    // Filter and server sort: the newline ends a trailing comment, Load more keeps both.
    const count = async () => ((await side.query(`SELECT COUNT(*) AS c FROM \`${schema}\`.t`)) as Array<{ c: number }>)[0].c;
    const tf = sink();
    assert.deepEqual(await svc.run({ tabId: 't', windowId: 'w', runId: 'rf', table: { filter: "n > 3990 OR n = '?' -- x", orderBy: { column: 'n', dir: 'desc' } } }, tf), { ok: true });
    await until(ended(tf), 10000);
    assert.deepEqual(values(tf.events).slice(0, 3), [5000, 4999, 4998]);
    const tfm = sink();
    await svc.fetchMore({ tabId: 't', runId: 'rf', index: 0 }, tfm);
    await until(settledAt(tfm, 0), 10000);
    assert.deepEqual(values(tfm.events).slice(0, 2), [4500, 4499]);
    // A write in the filter is refused; a second statement can't run (multipleStatements off).
    assert.deepEqual(
      await svc.run({ tabId: 't', windowId: 'w', runId: 'rd', table: { filter: '1); DELETE FROM t WHERE (1' } }, sink()),
      { ok: false, error: MESSAGES.filterWrite },
    );
    const two = sink();
    assert.deepEqual(await svc.run({ tabId: 't', windowId: 'w', runId: 'rs', table: { filter: '1); SELECT (1' } }, two), { ok: true });
    await until(ended(two), 10000);
    const syntax = two.events.find((e) => e.type === 'error');
    assert.ok(syntax?.type === 'error' && /syntax/i.test(syntax.message), JSON.stringify(two.events));
    assert.equal(await count(), 5000);

    // A set operation is marked not editable, in a console and in a filter that closes its own
    // parenthesis. MySQL 8.4 names no table for a UNION's columns; the mark doesn't rely on that.
    await side.query(`CREATE TABLE \`${schema}\`.other (n INT PRIMARY KEY)`);
    await side.query(`INSERT INTO \`${schema}\`.other VALUES (-1)`);
    const un = sink();
    await svc.run({ tabId: 'c', windowId: 'w', runId: 'ru', statements: ['SELECT n FROM t WHERE n = 1 UNION ALL SELECT n FROM other', "SELECT n FROM t WHERE 'union' <> '' AND n = 1"] }, un);
    await until(ended(un), 10000);
    const ucols = un.events.filter((e) => e.type === 'columns');
    assert.deepEqual(ucols.map((e) => e.type === 'columns' && e.notEditable), ['set-operation', undefined]);
    assert.deepEqual(values(un.events), [1, -1, 1]);
    const tu = sink();
    await svc.run({ tabId: 't', windowId: 'w', runId: 'rtu', table: { filter: 'n = 1) UNION ALL (SELECT n FROM other' } }, tu);
    await until(ended(tu), 10000);
    const tucols = tu.events.find((e) => e.type === 'columns');
    assert.ok(tucols?.type === 'columns' && tucols.notEditable === 'set-operation', JSON.stringify(tucols));
    assert.deepEqual(values(tu.events).sort(), [-1, 1]);
    const ti = sink();
    await svc.run({ tabId: 't', windowId: 'w', runId: 'rti', table: { filter: 'n IN (SELECT 1 UNION SELECT 2)' } }, ti);
    await until(ended(ti), 10000);
    const ticols = ti.events.find((e) => e.type === 'columns');
    assert.ok(ticols?.type === 'columns' && !('notEditable' in ticols) && ticols.columns[0].table === 't', JSON.stringify(ticols));

    // Cancel of SELECT SLEEP(30) lands fast; the session stays usable.
    const sl = sink();
    await svc.run({ tabId: 'c', windowId: 'w', runId: 'r3', statements: ['SELECT SLEEP(30)', 'SELECT 1'] }, sl);
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    await svc.cancel('c', 'r3');
    await until(ended(sl), 5000);
    assert.ok(Date.now() - t0 < 3000, `cancel took ${Date.now() - t0} ms`);
    assert.deepEqual(sl.events.filter((e) => e.type !== 'columns'), [
      { runId: 'r3', index: 0, type: 'error', message: MESSAGES.cancelled },
      { runId: 'r3', type: 'end', cancelled: true },
    ]);
    const after = sink();
    await svc.run({ tabId: 'c', windowId: 'w', runId: 'r4', statements: ['SELECT 2'] }, after);
    await until(ended(after), 5000);
    assert.deepEqual(values(after.events), ['2']);

    // The console timeout fires (1 s here) on a statement that would run for minutes.
    const slow = sink();
    const t1 = Date.now();
    await short.run({ tabId: 'fast', windowId: 'w', runId: 'r5', statements: ['SELECT COUNT(*) FROM t a, t b, t c WHERE a.n * b.n * c.n = -1'] }, slow);
    await until(ended(slow), 10000);
    assert.ok(Date.now() - t1 < 5000, `timeout took ${Date.now() - t1} ms`);
    assert.deepEqual(slow.events.filter((e) => e.type !== 'columns'), [
      { runId: 'r5', index: 0, type: 'error', message: 'Stopped after 1 s (console timeout).' },
      { runId: 'r5', type: 'end', cancelled: false },
    ]);

    // A read-only source refuses a write before anything runs.
    assert.deepEqual(
      await svc.run({ tabId: 'ro', windowId: 'w', runId: 'r6', statements: ['SELECT 1', 'DELETE FROM t'] }, sink()),
      { ok: false, error: MESSAGES.readOnly },
    );
    assert.equal(((await side.query(`SELECT COUNT(*) AS c FROM \`${schema}\`.t`)) as Array<{ c: number }>)[0].c, 5000);

    // Wide rows (twenty ~60 KB cells, CJK text included): no emit over 1 MB, every row arrives.
    const cols = Array.from({ length: 20 }, (_, i) => `c${i} LONGTEXT`).join(', ');
    await side.query(`CREATE TABLE \`${schema}\`.w (id INT PRIMARY KEY, ${cols})`);
    const vals = Array.from({ length: 20 }, (_, i) => (i % 2 ? "REPEAT('x', 60000)" : "REPEAT('漢', 20000)")).join(', ');
    await side.query(`INSERT INTO \`${schema}\`.w SELECT n, ${vals} FROM \`${schema}\`.t WHERE n <= 40`);
    const wide = sink();
    await svc.run({ tabId: 'c', windowId: 'w', runId: 'r7', statements: ['SELECT * FROM w ORDER BY id'] }, wide);
    await until(ended(wide), 20000);
    const emits = wide.events.filter((e) => e.type === 'rows');
    assert.ok(emits.length > 1);
    for (const e of emits) {
      const bytes = Buffer.byteLength(JSON.stringify(e));
      assert.ok(bytes <= EMIT_CAP_BYTES, `emit of ${bytes} bytes`);
    }
    assert.equal(values(wide.events).length, 40);
  } finally {
    await svc.closeAll();
    await short.closeAll();
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.close();
    await meta.close();
  }
});
