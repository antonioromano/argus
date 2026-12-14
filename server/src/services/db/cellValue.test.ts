import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbCellRequest, DbColumnInfo, DbTableDetail } from '@argus/shared';
import type { DbPool } from './drivers/types.js';
import { format } from 'mysql2';
import { fetchCellValue, isBinaryType } from './cellValue.js';
import { FULL_VALUE_MAX_BYTES } from './limits.js';

const col = (name: string, type: string, primaryKey = false): DbColumnInfo => ({ name, type, nullable: !primaryKey, primaryKey, defaultValue: null, generated: false, autoIncrement: false });
const table = (...columns: DbColumnInfo[]): DbTableDetail => ({ columns, indexes: [], foreignKeys: [], engine: 'InnoDB' });

/** A pool that answers each query with the next scripted rowset and records what it was sent. */
function fakePool(...answers: unknown[][]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool: DbPool = {
    query: async <T>(sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return (answers.shift() ?? []) as T[];
    },
    serverVersion: () => '8.4.0',
    close: async () => {},
  };
  return { pool, calls };
}

const req = (over: Partial<DbCellRequest> = {}): DbCellRequest => ({ schema: 'app', table: 'users', column: 'bio', key: { id: 7 }, ...over });
const users = table(col('id', 'int', true), col('bio', 'longtext'), col('doc', 'json'), col('pic', 'longblob'));

test('cell value: length first, then the value; parameters only', async () => {
  const { pool, calls } = fakePool([{ len: 11 }], [{ v: 'hello world' }]);
  assert.deepEqual(await fetchCellValue(pool, req(), users), { kind: 'text', value: 'hello world', bytes: 11 });
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /^SELECT OCTET_LENGTH\(CAST\(`bio` AS CHAR CHARACTER SET utf8mb4\)\) AS len FROM `app`\.`users` WHERE `id` = \? LIMIT 2$/);
  assert.match(calls[1].sql, /^SELECT CAST\(`bio` AS CHAR CHARACTER SET utf8mb4\) AS v FROM `app`\.`users` WHERE `id` = \? LIMIT 2$/);
  assert.deepEqual(calls[0].params, [7]);
  assert.deepEqual(calls[1].params, [7]);
});

test('cell value: odd names are quoted, values never reach the SQL text', async () => {
  const evil = "x'; DROP TABLE t; --";
  const t = table(col('we`ird', 'varchar(10)', true), col('a.b', 'varchar(10)', true), col('v`', 'text'));
  const { pool, calls } = fakePool([{ len: 1 }], [{ v: 'z' }]);
  const r = await fetchCellValue(pool, { schema: 's`c', table: '..', column: 'v`', key: { 'a.b': evil, 'we`ird': 'q' } }, t);
  assert.deepEqual(r, { kind: 'text', value: 'z', bytes: 1 });
  for (const c of calls) {
    assert.ok(c.sql.includes('FROM `s``c`.`..` WHERE `we``ird` = ? AND `a.b` = ?'), c.sql);
    assert.ok(c.sql.includes('`v```'), c.sql);
    assert.ok(!c.sql.includes('DROP'), c.sql);
    assert.deepEqual(c.params, ['q', evil]);
  }
});

test('cell value: composite key in primary-key order', async () => {
  const t = table(col('b', 'int', true), col('a', 'varchar(5)', true), col('v', 'text'));
  const { pool, calls } = fakePool([{ len: 1 }], [{ v: 'x' }]);
  await fetchCellValue(pool, { schema: 's', table: 't', column: 'v', key: { a: 'k', b: 2 } }, t);
  assert.ok(calls[0].sql.includes('WHERE `b` = ? AND `a` = ?'));
  assert.deepEqual(calls[0].params, [2, 'k']);
});

test('cell value: no-key when a PK column is missing, an extra key is passed, or there is no PK', async () => {
  const t = table(col('a', 'int', true), col('b', 'int', true), col('v', 'text'));
  for (const key of [{ a: 1 }, { a: 1, b: 2, v: 'x' }, { a: 1, c: 2 }, {}]) {
    const { pool, calls } = fakePool();
    assert.equal(await fetchCellValue(pool, { schema: 's', table: 't', column: 'v', key }, t), 'no-key', JSON.stringify(key));
    assert.equal(calls.length, 0);
  }
  const { pool, calls } = fakePool();
  assert.equal(await fetchCellValue(pool, { schema: 's', table: 't', column: 'v', key: {} }, table(col('v', 'text'))), 'no-key');
  assert.equal(calls.length, 0);
});

test('cell value: a binary primary key cannot be looked up', async () => {
  for (const type of ['binary(16)', 'varbinary(32)', 'BLOB', 'bit(8)']) {
    const { pool, calls } = fakePool();
    const t = table(col('id', type, true), col('v', 'text'));
    assert.equal(await fetchCellValue(pool, { schema: 's', table: 't', column: 'v', key: { id: 'abc' } }, t), 'no-key', type);
    assert.equal(calls.length, 0);
  }
});

test('cell value: too-large is decided before the value is read', async () => {
  const { pool, calls } = fakePool([{ len: String(FULL_VALUE_MAX_BYTES + 1) }]);
  assert.equal(await fetchCellValue(pool, req(), users), 'too-large');
  assert.equal(calls.length, 1);
  const edge = fakePool([{ len: FULL_VALUE_MAX_BYTES }], [{ v: 'x' }]);
  assert.notEqual(await fetchCellValue(edge.pool, req(), users), 'too-large');
});

test('cell value: not-found on 0 and 2 rows, an unknown column, or a value gone NULL', async () => {
  assert.equal(await fetchCellValue(fakePool([]).pool, req(), users), 'not-found');
  assert.equal(await fetchCellValue(fakePool([{ len: 1 }, { len: 1 }]).pool, req(), users), 'not-found');
  assert.equal(await fetchCellValue(fakePool([{ len: 1 }], []).pool, req(), users), 'not-found');
  assert.equal(await fetchCellValue(fakePool([{ len: null }]).pool, req(), users), 'not-found');
  assert.equal(await fetchCellValue(fakePool([{ len: 1 }], [{ v: null }]).pool, req(), users), 'not-found');
  const { pool, calls } = fakePool();
  assert.equal(await fetchCellValue(pool, req({ column: 'nope' }), users), 'not-found');
  assert.equal(calls.length, 0);
});

test('cell value: binary returns hex, read as BINARY', async () => {
  const { pool, calls } = fakePool([{ len: 3 }], [{ v: Buffer.from([0x00, 0xab, 0xff]) }]);
  assert.deepEqual(await fetchCellValue(pool, req({ column: 'pic' }), users), { kind: 'binary', value: '00abff', bytes: 3 });
  assert.ok(calls[1].sql.startsWith('SELECT CAST(`pic` AS BINARY) AS v'));
});

test('cell value: the value is always a string, bytes counted in UTF-8', async () => {
  const { pool } = fakePool([{ len: 8 }], [{ v: 'é🙂' }]);
  assert.deepEqual(await fetchCellValue(pool, req(), users), { kind: 'text', value: 'é🙂', bytes: 6 });
  // A JSON column is read through CAST AS CHAR, so a parsed object can never come back.
  const j = fakePool([{ len: 7 }], [{ v: '{"a":1}' }]);
  assert.deepEqual(await fetchCellValue(j.pool, req({ column: 'doc' }), users), { kind: 'text', value: '{"a":1}', bytes: 7 });
  assert.ok(j.calls[1].sql.includes('CAST(`doc` AS CHAR CHARACTER SET utf8mb4)'));
  // A driver that still returns a non-string never leaks it: Buffers become hex, other values strings.
  const odd = fakePool([{ len: 2 }], [{ v: Buffer.from('hi') }]);
  assert.deepEqual(await fetchCellValue(odd.pool, req(), users), { kind: 'binary', value: '6869', bytes: 2 });
});

test('cell value: a value that grew past the cap between the two reads is refused', async () => {
  const { pool } = fakePool([{ len: 1 }], [{ v: 'x'.repeat(FULL_VALUE_MAX_BYTES + 1) }]);
  assert.equal(await fetchCellValue(pool, req(), users), 'too-large');
});

test('isBinaryType', () => {
  for (const t of ['binary(16)', 'VARBINARY(3)', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit(1)', 'geometry', 'point', 'multipolygon', 'geomcollection'])
    assert.equal(isBinaryType(t), true, t);
  for (const t of ['int', 'varchar(10)', 'text', 'json', 'datetime', 'decimal(65,30)', 'enum(\'binary\')', 'bigint unsigned', 'pointless'])
    assert.equal(isBinaryType(t), false, t);
});

test('cell value: an identifier holding `?` is refused before any query (G4)', async () => {
  const t = table(col('id', 'int', true), col('bio', 'text'), col('a?', 'text'));
  for (const r of [
    req({ column: 'a?' }),
    req({ schema: 'app?' }),
    req({ table: 'us?ers' }),
  ]) {
    const { pool, calls } = fakePool([{ len: 1 }], [{ v: 'x' }]);
    assert.equal(await fetchCellValue(pool, r, t), 'no-key');
    assert.equal(calls.length, 0);
  }
  const { pool, calls } = fakePool();
  assert.equal(await fetchCellValue(pool, req({ column: 'id', key: { 'k?': 1 } }), table(col('k?', 'int', true), col('id', 'int'))), 'no-key');
  assert.equal(calls.length, 0);
});

test('mysql2 (^3.26.6) skips `?` inside a quoted identifier when it binds values (G4)', () => {
  // quoteIdent output next to a `?` parameter: the value must bind to the real placeholder only.
  assert.equal(format('SELECT `a?` = ? FROM `t?`', [5]), 'SELECT `a?` = 5 FROM `t?`');
  assert.equal(format("SELECT `a``?` = ?, '?' AS q", ['x']), "SELECT `a``?` = 'x', '?' AS q");
});
