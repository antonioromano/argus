import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mysqlDriver } from './drivers/mysql.js';
import { describeTable } from './introspect.js';
import { fetchCellValue } from './cellValue.js';
import type { DbCellRequest } from '@argus/shared';
import type { DbPool } from './drivers/types.js';

/** Opt-in: a throwaway MySQL 8 server, e.g. mysql://root:<pw>@127.0.0.1:33306/db. */
const url = process.env.ARGUS_TEST_MYSQL_URL;

test('cell value integration: exact strings by primary key on the metadata pool', { skip: !url, timeout: 60000 }, async () => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_cell_${process.pid}`;
  const side = await mysqlDriver.connect(opts); // setup only
  let pool: DbPool | null = null;
  const q = (s: string) => side.query(s);
  const lookup = async (table: string, column: string, key: DbCellRequest['key']) => {
    const detail = await describeTable(pool!, schema, table);
    assert.ok(detail, table);
    return fetchCellValue(pool!, { schema, table, column, key }, detail);
  };
  try {
    await q(`CREATE DATABASE \`${schema}\``);
    await q(`CREATE TABLE \`${schema}\`.t (
      id INT PRIMARY KEY, body MEDIUMTEXT, doc JSON, at DATETIME, amount DECIMAL(65,30), big BIGINT UNSIGNED,
      pic BLOB, flags BIT(8)
    )`);
    // 100 KB of mixed text (TEXT holds only 64 KB, so MEDIUMTEXT), past the 64 KB cell cap, multi-byte included.
    const unit = 'abc é 🙂 語 ' + "'\\\"";
    const body = unit.repeat(Math.ceil(100 * 1024 / Buffer.byteLength(unit)));
    await q('SET SESSION sql_mode = \'\''); // lets the zero DATETIME in
    // Values that need exact escaping go through a hex literal: no quoting games.
    const hex = (s: string) => `X'${Buffer.from(s, 'utf8').toString('hex')}'`;
    await q(`INSERT INTO \`${schema}\`.t VALUES (1, CONVERT(${hex(body)} USING utf8mb4), CAST(CONVERT(${hex('{"big": 9007199254740993, "s": "' + 'x'.repeat(70000) + '"}')} USING utf8mb4) AS JSON),
      '0000-00-00 00:00:00', '12345678901234567890123456789012345.123456789012345678901234567890', 18446744073709551615,
      X'00ff00', b'10100101')`);

    await q(`CREATE TABLE \`${schema}\`.c (a INT, b VARCHAR(10), v VARCHAR(20), PRIMARY KEY (b, a))`);
    await q(`INSERT INTO \`${schema}\`.c VALUES (1, 'x', 'one-x'), (1, 'y', 'one-y'), (2, 'x', 'two-x')`);
    await q(`CREATE TABLE \`${schema}\`.bk (id BINARY(16) PRIMARY KEY, v TEXT)`);
    await q(`INSERT INTO \`${schema}\`.bk VALUES (X'00112233445566778899aabbccddeeff', 'secret')`);
    await q(`CREATE TABLE \`${schema}\`.nk (v TEXT)`);

    pool = await mysqlDriver.openPool(opts); // default (strict) sql_mode, like a real metadata pool

    const text = await lookup('t', 'body', { id: 1 });
    assert.ok(typeof text === 'object');
    assert.equal(text.kind, 'text');
    assert.equal(text.value, body);
    assert.equal(text.bytes, Buffer.byteLength(body));

    const json = await lookup('t', 'doc', { id: 1 });
    assert.ok(typeof json === 'object' && json.kind === 'text');
    assert.equal(typeof json.value, 'string');
    assert.ok(json.value.includes('9007199254740993'), 'big number kept exactly');
    assert.equal(JSON.parse(json.value).s.length, 70000);

    assert.deepEqual(await lookup('t', 'at', { id: 1 }), { kind: 'text', value: '0000-00-00 00:00:00', bytes: 19 });
    const dec = '12345678901234567890123456789012345.123456789012345678901234567890';
    assert.deepEqual(await lookup('t', 'amount', { id: 1 }), { kind: 'text', value: dec, bytes: dec.length });
    assert.deepEqual(await lookup('t', 'big', { id: 1 }), { kind: 'text', value: '18446744073709551615', bytes: 20 });
    assert.deepEqual(await lookup('t', 'pic', { id: 1 }), { kind: 'binary', value: '00ff00', bytes: 3 });
    assert.deepEqual(await lookup('t', 'flags', { id: 1 }), { kind: 'binary', value: 'a5', bytes: 1 });
    // The key may arrive as a string (exact BIGINT / DECIMAL keys do).
    assert.equal((await lookup('t', 'at', { id: '1' }) as { value: string }).value, '0000-00-00 00:00:00');

    assert.deepEqual(await lookup('c', 'v', { a: 1, b: 'y' }), { kind: 'text', value: 'one-y', bytes: 5 });
    assert.deepEqual(await lookup('c', 'v', { b: 'x', a: 2 }), { kind: 'text', value: 'two-x', bytes: 5 });
    assert.equal(await lookup('c', 'v', { a: 3, b: 'x' }), 'not-found');
    assert.equal(await lookup('c', 'v', { a: 1 }), 'no-key');

    assert.equal(await lookup('bk', 'v', { id: '00112233445566778899aabbccddeeff' }), 'no-key');
    assert.equal(await lookup('nk', 'v', { v: 'x' }), 'no-key');
    assert.equal(await lookup('t', 'body', { id: 99 }), 'not-found');
  } finally {
    await pool?.close();
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await side.close();
  }
});
