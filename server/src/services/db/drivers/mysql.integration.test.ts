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
    assert.deepEqual(out, { kind: 'rows', stopped: true, tx: null });
    assert.equal(rows.length, 501);
    assert.ok(Date.now() - t0 < 3000, `stop took ${Date.now() - t0} ms`);
    assert.equal(await running(s.threadId), 0, 'no statement left running on the session');
    assert.equal(s.isOpen(), true);
    const one: unknown[][] = [];
    assert.deepEqual(await s.run('SELECT 1', [], sink(one), kill), { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } });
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

// ---------------------------------------------------------------- grid changesets (Plan 4)

/** A ChangesetService on the real driver; `wrap` may change each session as it opens. */
async function changesetHarness(schema: string, wrap?: (s: import('./types.js').DbSession) => Promise<void>, timeoutMs?: number) {
  const { ChangesetService } = await import('../ChangesetService.js');
  const { describeTable } = await import('../introspect.js');
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const side = await mysqlDriver.connect(opts);
  const pool = await mysqlDriver.openPool(opts);
  const svc = new ChangesetService({
    driver: {
      openSession: async (o, init) => {
        const s = await mysqlDriver.openSession(o, init);
        await wrap?.(s);
        return s;
      },
    },
    resolve: () => opts,
    dataSource: (id) => ({ id, name: 'IT', color: 'none', readOnly: false }),
    describe: (_id, s, t) => describeTable(pool, s, t),
    kill: async (_id, threadId) => { await pool.query('KILL QUERY ?', [threadId], 5000); },
    timeoutMs,
  });
  /** Rows as the grid gets them: the server's literal text (dates, DECIMAL, JSON). */
  const read = async (sql: string): Promise<unknown[][]> => {
    const s = await mysqlDriver.openSession(opts, { maxExecutionMs: 10000, readOnly: true });
    const rows: unknown[][] = [];
    try {
      await s.run(sql, [], { columns() {}, row(v) { rows.push(v); return true; } }, async () => {});
    } finally {
      await s.close();
    }
    return rows;
  };
  const cleanup = async () => {
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await pool.close();
    await side.close();
  };
  await side.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await side.query(`CREATE DATABASE \`${schema}\``);
  await side.query(`CREATE TABLE \`${schema}\`.t (
    id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20) UNIQUE, n DECIMAL(10,2), d DATETIME(3), j JSON
  ) ENGINE=InnoDB`);
  await side.query(`INSERT INTO \`${schema}\`.t (id, name, n, d, j) VALUES
    (1, 'a', 1.00, '2024-01-01 00:00:00.000', '{"k": 1}'), (2, 'b', 2.00, NULL, NULL), (3, 'c', 3.00, NULL, NULL)`);
  return { svc, side, opts, read, cleanup };
}

test('changeset integration: one transaction commits; same-value update and PK change affect one row; delete + insert reuse a unique name', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_cs_${process.pid}`;
  const h = await changesetHarness(schema);
  try {
    const r = await h.svc.submit('ds', {
      schema, table: 't', changes: [
        // Same value as stored: FOUND_ROWS makes it 1 matched row, not 0 changed.
        { op: 'update', key: { id: 1 }, set: { name: 'a' }, original: { name: 'a' } },
        // The key itself changes; WHERE uses the old key.
        { op: 'update', key: { id: 2 }, set: { id: '20' }, original: { id: 2 } },
        { op: 'delete', key: { id: 3 } },
        // Reuses the deleted row's unique name: deletes run first.
        { op: 'insert', values: { name: 'c', n: '0.10', d: '2024-01-02 03:04:05.123', j: '{"x": [1, "y"]}' } },
      ],
    });
    assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 2, inserted: 1, deleted: 1 } });
    const rows = await h.read(`SELECT name, id, n, d FROM \`${schema}\`.t ORDER BY name`);
    assert.deepEqual(rows.map((x) => x.slice(0, 2)), [['a', 1], ['b', 20], ['c', rows[2][1]]]);
    assert.notEqual(rows[2][1], 3, 'c is the inserted row, not the deleted one');
    // DECIMAL and DATETIME(3) read back identical to what was typed.
    assert.deepEqual(rows[2].slice(2), ['0.10', '2024-01-02 03:04:05.123']);
  } finally {
    await h.cleanup();
  }
});

test('changeset integration: a concurrent change is detected and the whole submit rolls back', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_cc_${process.pid}`;
  const h = await changesetHarness(schema);
  try {
    // Loaded: row 3 named 'c'. Someone else renames it before the Submit.
    await h.side.query(`UPDATE \`${schema}\`.t SET name = 'c2' WHERE id = 3`);
    const r = await h.svc.submit('ds', {
      schema, table: 't', changes: [
        { op: 'delete', key: { id: 1 } },
        { op: 'update', key: { id: 3 }, set: { name: 'x' }, original: { name: 'c' } },
      ],
    });
    assert.deepEqual(r, { status: 200, body: { kind: 'failed', change: 1, error: 'This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.' } });
    // The earlier delete was rolled back.
    assert.deepEqual((await h.read(`SELECT id, name FROM \`${schema}\`.t ORDER BY id`)), [[1, 'a'], [2, 'b'], [3, 'c2']]);
    // A row that is gone is 0 rows too.
    const gone = await h.svc.submit('ds', { schema, table: 't', changes: [{ op: 'update', key: { id: 99 }, set: { name: 'z' }, original: { name: 'q' } }] });
    assert.equal(gone.status === 200 && gone.body.kind, 'failed');
    // A DB error (duplicate unique name) rolls back too and names its change.
    const dup = await h.svc.submit('ds', {
      schema, table: 't', changes: [{ op: 'delete', key: { id: 2 } }, { op: 'insert', values: { name: 'a' } }],
    });
    assert.equal(dup.status, 200);
    assert.ok(dup.status === 200 && dup.body.kind === 'failed' && dup.body.change === 1 && /Duplicate entry/.test(dup.body.error), JSON.stringify(dup));
    assert.equal((await h.read(`SELECT COUNT(*) FROM \`${schema}\`.t`))[0][0], '3');
  } finally {
    await h.cleanup();
  }
});

test('changeset integration: under NO_BACKSLASH_ESCAPES a\\\'b is written and read back exactly', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_nb_${process.pid}`;
  const modes: unknown[][] = [];
  const h = await changesetHarness(schema, async (s) => {
    await s.run("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'", [], { columns() {}, row: () => true }, async () => {});
    await s.run('SELECT @@SESSION.sql_mode', [], { columns() {}, row(v) { modes.push(v); return true; } }, async () => {});
  });
  const tricky = "a\\'b"; // a, backslash, quote, b
  try {
    const ins = await h.svc.submit('ds', { schema, table: 't', changes: [{ op: 'insert', values: { name: tricky } }] });
    assert.deepEqual(ins, { status: 200, body: { kind: 'applied', updated: 0, inserted: 1, deleted: 0 } });
    assert.deepEqual(modes, [['NO_BACKSLASH_ESCAPES']], 'the changeset session ran in that mode');
    assert.deepEqual(await h.read(`SELECT name FROM \`${schema}\`.t WHERE id = 4`), [[tricky]]);
    // The value as an original (`<=>`) matches exactly too.
    const upd = await h.svc.submit('ds', { schema, table: 't', changes: [{ op: 'update', key: { id: 4 }, set: { name: 'c\\d' }, original: { name: tricky } }] });
    assert.deepEqual(upd, { status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });
    assert.deepEqual(await h.read(`SELECT name FROM \`${schema}\`.t WHERE id = 4`), [['c\\d']]);
  } finally {
    await h.cleanup();
  }
});

test('changeset integration: a MyISAM table is refused (409) and left untouched', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_mi_${process.pid}`;
  const h = await changesetHarness(schema);
  try {
    await h.side.query(`CREATE TABLE \`${schema}\`.m (id INT PRIMARY KEY, v INT) ENGINE=MyISAM`);
    await h.side.query(`INSERT INTO \`${schema}\`.m VALUES (1, 1)`);
    const r = await h.svc.submit('ds', { schema, table: 'm', changes: [{ op: 'delete', key: { id: 1 } }] });
    assert.deepEqual(r, { status: 409, error: 'This table’s engine (MyISAM) can’t roll back a failed submit, so its rows can’t be edited here.' });
    assert.deepEqual(await h.read(`SELECT id FROM \`${schema}\`.m`), [[1]]);
  } finally {
    await h.cleanup();
  }
});

test('changeset integration: a timeout during a row-lock wait is killed, rolled back, and frees the lock', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_to_${process.pid}`;
  const h = await changesetHarness(schema, undefined, 500);
  try {
    // Another connection holds row 2's lock in an open transaction.
    await h.side.query('START TRANSACTION');
    await h.side.query(`UPDATE \`${schema}\`.t SET n = 9 WHERE id = 2`);
    const t0 = Date.now();
    const r = await h.svc.submit('ds', {
      schema, table: 't', changes: [
        { op: 'delete', key: { id: 1 } },
        { op: 'update', key: { id: 2 }, set: { name: 'x' }, original: { name: 'b' } },
      ],
    });
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms (the 15 s lock wait was not waited out)`);
    assert.deepEqual(r, { status: 200, body: { kind: 'failed', change: null, error: 'Stopped after 60 s, so nothing was saved.' } });
    await h.side.query('ROLLBACK');
    // The delete before the wait was rolled back.
    assert.deepEqual(await h.read(`SELECT id, name FROM \`${schema}\`.t ORDER BY id`), [[1, 'a'], [2, 'b'], [3, 'c']]);
  } finally {
    await h.side.query('ROLLBACK').catch(() => {});
    await h.cleanup();
  }
});

test('changeset integration: a same-value update on its own is applied (FOUND_ROWS pinned)', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_sv_${process.pid}`;
  const h = await changesetHarness(schema);
  try {
    const r = await h.svc.submit('ds', { schema, table: 't', changes: [{ op: 'update', key: { id: 2 }, set: { name: 'b', n: '2.00' }, original: { name: 'b', n: '2.00' } }] });
    assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });
  } finally {
    await h.cleanup();
  }
});

test('changeset integration: a BIGINT UNSIGNED key past 2^53 deletes exactly its row', { skip: !url, timeout: 30000 }, async () => {
  const schema = `argus_it_bi_${process.pid}`;
  const h = await changesetHarness(schema);
  try {
    await h.side.query(`CREATE TABLE \`${schema}\`.b (id BIGINT UNSIGNED PRIMARY KEY, v INT) ENGINE=InnoDB`);
    await h.side.query(`INSERT INTO \`${schema}\`.b VALUES (18446744073709551614, 1), (18446744073709551615, 2)`);
    const r = await h.svc.submit('ds', { schema, table: 'b', changes: [{ op: 'delete', key: { id: '18446744073709551615' } }] });
    assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 0, inserted: 0, deleted: 1 } });
    assert.deepEqual(await h.read(`SELECT id FROM \`${schema}\`.b`), [['18446744073709551614']]);
  } finally {
    await h.cleanup();
  }
});

test('mysql integration: transaction flags against a real server', { skip: !url, timeout: 30000 }, async () => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_tx_${process.pid}`;
  const side = await mysqlDriver.connect(opts);
  const kill = async (id: number) => { await side.query(`KILL QUERY ${Number(id)}`); };
  const sink = { columns() {}, row() { return true; } };
  const sessions: Array<{ close(): Promise<void> }> = [];
  const inTx = (o: { tx: { inTransaction: boolean } | null }) => o.tx?.inTransaction;
  try {
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.t (n INT PRIMARY KEY) ENGINE=InnoDB`);
    await side.query(`INSERT INTO \`${schema}\`.t VALUES (1)`);

    const s = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    sessions.push(s);
    assert.equal(inTx(await s.run('SELECT 1', [], sink, kill)), false);
    const begin = await s.run('BEGIN', [], sink, kill);
    assert.deepEqual(begin.tx, { inTransaction: true, autocommit: true });
    const sel = await s.run(`SELECT n FROM \`${schema}\`.t`, [], sink, kill);
    assert.equal(sel.kind, 'rows');
    assert.equal(inTx(sel), true);
    await assert.rejects(s.run(`INSERT INTO \`${schema}\`.t VALUES (1)`, [], sink, kill), (e: Error & { errno?: number }) => e.errno === 1062);
    assert.deepEqual(await s.probeTx(), { inTransaction: true, autocommit: true });
    assert.equal(inTx(await s.run('COMMIT', [], sink, kill)), false);

    // DDL inside a transaction clears IN_TRANS (implicit commit).
    assert.equal(inTx(await s.run('BEGIN', [], sink, kill)), true);
    assert.equal(inTx(await s.run(`CREATE TABLE \`${schema}\`.d (a INT)`, [], sink, kill)), false);

    // autocommit off: SELECT 1 touches no table (no transaction); a table SELECT opens one.
    const m = await mysqlDriver.openSession(opts, { maxExecutionMs: 60000, readOnly: false, autocommit: false });
    sessions.push(m);
    assert.deepEqual((await m.run('SELECT 1', [], sink, kill)).tx, { inTransaction: false, autocommit: false });
    assert.equal(inTx(await m.run(`SELECT n FROM \`${schema}\`.t`, [], sink, kill)), true);
    await m.run('ROLLBACK', [], sink, kill);
    assert.deepEqual(await m.probeTx(), { inTransaction: false, autocommit: false });
  } finally {
    for (const x of sessions) await x.close();
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.close();
  }
});
