import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mysqlDriver } from './mysql.js';
import { testConnection } from '../testConnection.js';

const url = process.env.ARGUS_TEST_MYSQL_URL;

test('mysql integration: login and SELECT 1', { skip: !url }, async () => {
  const u = new URL(url!);
  const r = await testConnection(
    {
      id: 'i', name: 'i', engine: 'mysql', host: u.hostname, port: Number(u.port || 3306),
      user: decodeURIComponent(u.username), database: u.pathname.slice(1) || undefined,
      color: 'blue' as never, readOnly: true,
    },
    { password: decodeURIComponent(u.password) || null },
    mysqlDriver,
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.serverVersion);
});

test('mysql integration: introspection lists schemas, tables, views and table detail', { skip: !url }, async () => {
  const { listSchemas, listObjects, describeTable } = await import('../introspect.js');
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_${process.pid}`;
  const conn = await mysqlDriver.connect(opts);
  const pool = await mysqlDriver.openPool(opts);
  try {
    await conn.query(`CREATE DATABASE \`${schema}\``);
    await conn.query(`CREATE TABLE \`${schema}\`.parent (id INT PRIMARY KEY, k INT, UNIQUE KEY uq_k (k))`);
    await conn.query(`CREATE TABLE \`${schema}\`.child (id INT PRIMARY KEY, pid INT NOT NULL, CONSTRAINT fk_pid FOREIGN KEY (pid) REFERENCES parent (id))`);
    await conn.query(`CREATE VIEW \`${schema}\`.v AS SELECT id FROM \`${schema}\`.parent`);
    await conn.query(`CREATE TABLE \`${schema}\`.extras (
      id INT AUTO_INCREMENT PRIMARY KEY, a INT, v INT AS (a + 1) VIRTUAL, s INT AS (a * 2) STORED,
      at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await conn.query(`CREATE TABLE \`${schema}\`.my (id INT PRIMARY KEY) ENGINE=MyISAM`);

    const schemas = await listSchemas(pool, 0);
    assert.ok(schemas.items.some(s => s.name === schema && !s.system));
    assert.ok(schemas.items.some(s => s.name === 'information_schema' && s.system));
    assert.deepEqual((await listObjects(pool, schema, 'table', 0)).items.map(o => o.name), ['child', 'extras', 'my', 'parent']);
    assert.deepEqual((await listObjects(pool, schema, 'view', 0)).items, [{ name: 'v', kind: 'view' }]);

    const parent = await describeTable(pool, schema, 'parent');
    assert.ok(parent);
    assert.equal(parent.columns[0].primaryKey, true);
    assert.ok(parent.indexes.some(i => i.name === 'uq_k' && i.unique && i.columns[0] === 'k'));
    const child = await describeTable(pool, schema, 'child');
    assert.deepEqual(child?.foreignKeys, [{ name: 'fk_pid', columns: ['pid'], refSchema: schema, refTable: 'parent', refColumns: ['id'] }]);
    assert.equal(await describeTable(pool, schema, 'missing'), null);

    // Real COLUMNS.EXTRA strings: an expression default (DEFAULT_GENERATED …) is not a generated column.
    const extras = await describeTable(pool, schema, 'extras');
    assert.deepEqual(extras?.columns.map(c => [c.name, c.generated, c.autoIncrement]), [
      ['id', false, true], ['a', false, false], ['v', true, false], ['s', true, false], ['at', false, false],
    ]);
    assert.equal(extras?.engine, 'InnoDB');
    assert.equal((await describeTable(pool, schema, 'my'))?.engine, 'MyISAM');
  } finally {
    await conn.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await pool.close();
    await conn.close();
  }
});

test('mysql integration: console session stops at 501, kills a running statement, read-only refuses DDL, literal values', { skip: !url }, async () => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_s_${process.pid}`;
  const side = await mysqlDriver.connect(opts); // setup, and the KILL side connection
  const kill = async (id: number) => { await side.query(`KILL QUERY ${Number(id)}`); };
  const running = async (id: number) =>
    ((await side.query(`SELECT COUNT(*) AS c FROM information_schema.processlist WHERE id = ${Number(id)} AND command = 'Query'`)) as Array<{ c: number }>)[0].c;
  const sink = (rows: unknown[][], stopAt = Infinity) => ({ columns() {}, row(v: unknown[]) { rows.push(v); return rows.length < stopAt; } });
  const sessions: Array<{ close(): Promise<void> }> = [];
  try {
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.t (n INT PRIMARY KEY)`);
    await side.query('SET SESSION cte_max_recursion_depth = 10000');
    await side.query(`INSERT INTO \`${schema}\`.t (n) WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000) SELECT n FROM c`);

    // Stop at 501 of a 25 000 000-row cross join: only a kill (not reading or buffering the rest) ends it fast.
    const s = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    sessions.push(s);
    assert.equal(s.canKill, true); // a direct server: CONNECTION_ID() is the handshake id
    const rows: unknown[][] = [];
    let t0 = Date.now();
    const out = await s.run(`SELECT a.n, b.n FROM \`${schema}\`.t a, \`${schema}\`.t b`, [], sink(rows, 501), kill);
    assert.deepEqual(out, { kind: 'rows', stopped: true });
    assert.equal(rows.length, 501);
    assert.ok(Date.now() - t0 < 3000, `stop took ${Date.now() - t0} ms`);
    assert.equal(await running(s.threadId), 0, 'no statement left running on the session');
    assert.equal(s.isOpen(), true);
    const one: unknown[][] = [];
    assert.deepEqual(await s.run('SELECT 1', [], sink(one), kill), { kind: 'rows', stopped: false });
    assert.deepEqual(one, [['1']]);

    // A KILL QUERY from the side connection ends SELECT SLEEP(30) fast; the session stays usable.
    t0 = Date.now();
    const sleeping = s.run('SELECT SLEEP(30)', [], sink([]), kill);
    setTimeout(() => { void kill(s.threadId).catch(() => {}); }, 200);
    await Promise.allSettled([sleeping]);
    assert.ok(Date.now() - t0 < 3000, `kill took ${Date.now() - t0} ms`);
    const two: unknown[][] = [];
    await s.run('SELECT 2', [], sink(two), kill);
    assert.deepEqual(two, [['2']]);

    // Dates, DECIMAL, BIGINT and JSON arrive as the server's literal text, zero dates included.
    await side.query(`CREATE TABLE \`${schema}\`.v (d DATE, dt DATETIME(3), ts TIMESTAMP NULL, m DECIMAL(30,10), b BIGINT UNSIGNED, j JSON)`);
    await side.query("SET SESSION sql_mode = ''");
    await side.query(`INSERT INTO \`${schema}\`.v VALUES ('0000-00-00', '0000-00-00 00:00:00', NULL, 0, 0, NULL),
      ('2024-02-29', '2024-02-29 23:59:59.123', '2024-02-29 23:59:59', 12345678901234567890.0123456789, 18446744073709551615, '{"a": 12345678901234567890, "b": [1, "x"]}')`);
    const vals: unknown[][] = [];
    await s.run(`SELECT d, dt, m, b, j FROM \`${schema}\`.v ORDER BY d`, [], sink(vals), kill);
    assert.deepEqual(vals[0].slice(0, 4), ['0000-00-00', '0000-00-00 00:00:00.000', '0.0000000000', '0']);
    assert.deepEqual(vals[1].slice(0, 4), ['2024-02-29', '2024-02-29 23:59:59.123', '12345678901234567890.0123456789', '18446744073709551615']);
    assert.equal(typeof vals[1][4], 'string');
    assert.match(vals[1][4] as string, /12345678901234567890/);

    // Read-only: the server refuses DDL and writes.
    const ro = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: true });
    sessions.push(ro);
    await assert.rejects(ro.run(`CREATE TABLE \`${schema}\`.x (a INT)`, [], sink([]), kill), (e: Error & { errno?: number }) => e.errno === 1792);
    await assert.rejects(ro.run(`INSERT INTO \`${schema}\`.t VALUES (0)`, [], sink([]), kill), (e: Error & { errno?: number }) => e.errno === 1792);
  } finally {
    for (const x of sessions) await x.close();
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.close();
  }
});

test('mysql integration: a console run settles when its connection is lost or the session is destroyed', { skip: !url, timeout: 20000 }, async () => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const side = await mysqlDriver.connect(opts);
  const kill = async (id: number) => { await side.query(`KILL QUERY ${Number(id)}`); };
  const sink = { columns() {}, row: () => true };
  const schema = `argus_it_l_${process.pid}`;
  const big = `SELECT a.n, b.n FROM \`${schema}\`.t a, \`${schema}\`.t b`; // 25 000 000 rows, streamed
  try {
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.t (n INT PRIMARY KEY)`);
    await side.query('SET SESSION cte_max_recursion_depth = 10000');
    await side.query(`INSERT INTO \`${schema}\`.t (n) WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000) SELECT n FROM c`);
    // KILL CONNECTION from another connection mid-stream: the run rejects (fatal), fast.
    const s = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    let t0 = Date.now();
    let first!: () => void;
    const streaming = new Promise<void>((r) => { first = r; });
    const p = s.run(big, [], { columns() {}, row: () => { first(); return true; } }, kill);
    const rejected = assert.rejects(p, (e: Error & { fatal?: boolean }) => e.fatal === true);
    await streaming;
    await side.query(`KILL CONNECTION ${s.threadId}`);
    await rejected;
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    assert.equal(s.isOpen(), false);
    await assert.rejects(s.run('SELECT 1', [], sink, kill), /closed/);
    await s.close();

    // destroy() mid-run (Task 4's cancel path behind a proxy) settles the run at once.
    const s2 = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    t0 = Date.now();
    const sleeping = assert.rejects(s2.run('SELECT SLEEP(30)', [], sink, kill), (e: Error & { fatal?: boolean }) => e.fatal === true);
    setTimeout(() => s2.destroy(), 200);
    await sleeping;
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    await s2.close();
  } finally {
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.close();
  }
});
