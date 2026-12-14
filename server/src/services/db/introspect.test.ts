import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbPool } from './drivers/types.js';
import { METADATA_TIMEOUT_MS } from './drivers/mysql.js';
import { METADATA_PAGE, SYSTEM_SCHEMAS, listSchemas, listObjects, describeTable } from './introspect.js';

interface Call { sql: string; params: unknown[]; timeoutMs: number }
function fakePool(respond: (sql: string) => unknown[]): { pool: DbPool; calls: Call[] } {
  const calls: Call[] = [];
  const pool = {
    async query(sql: string, params: unknown[], timeoutMs: number) {
      calls.push({ sql, params, timeoutMs });
      return respond(sql);
    },
    serverVersion: () => '8.0.0',
    async close() {},
  } as unknown as DbPool;
  return { pool, calls };
}
const n = (count: number, mk: (i: number) => unknown) => Array.from({ length: count }, (_, i) => mk(i));

test('constants', () => {
  assert.equal(METADATA_PAGE, 500);
  assert.deepEqual([...SYSTEM_SCHEMAS], ['information_schema', 'mysql', 'performance_schema', 'sys']);
});

test('listSchemas: 501 rows -> 500 items and hasMore; offset echoed', async () => {
  const { pool, calls } = fakePool(() => n(501, i => ({ name: `s${i}`, isSystem: 0 })));
  const page = await listSchemas(pool, 1000);
  assert.equal(page.items.length, 500);
  assert.equal(page.hasMore, true);
  assert.equal(page.offset, 1000);
  assert.match(calls[0].sql, /LIMIT 501 OFFSET \?/);
  assert.equal(calls[0].params.at(-1), 1000);
});

test('listSchemas: 500 rows -> hasMore false', async () => {
  const { pool } = fakePool(() => n(500, i => ({ name: `s${i}`, isSystem: 0 })));
  const page = await listSchemas(pool, 0);
  assert.equal(page.items.length, 500);
  assert.equal(page.hasMore, false);
});

test('listSchemas: system flag mapped; user schemas ordered before system ones; ordered by name', async () => {
  const { pool, calls } = fakePool(() => [{ name: 'app', isSystem: 0 }, { name: 'mysql', isSystem: 1 }, { name: 'x', isSystem: '1' }]);
  const page = await listSchemas(pool, 0);
  assert.deepEqual(page.items, [
    { name: 'app', system: false }, { name: 'mysql', system: true }, { name: 'x', system: true },
  ]);
  assert.match(calls[0].sql, /ORDER BY\s+SCHEMA_NAME IN \([^)]*\),\s*SCHEMA_NAME/);
  assert.deepEqual(calls[0].params.slice(0, SYSTEM_SCHEMAS.length * 2), [...SYSTEM_SCHEMAS, ...SYSTEM_SCHEMAS]);
  assert.equal(calls[0].timeoutMs, METADATA_TIMEOUT_MS);
});

test('listObjects: 501 rows -> 500 items and hasMore; 500 -> false; offset echoed', async () => {
  const a = fakePool(() => n(501, i => ({ name: `t${i}` })));
  const p1 = await listObjects(a.pool, 's', 'table', 500);
  assert.equal(p1.items.length, 500);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.offset, 500);
  assert.deepEqual(p1.items[0], { name: 't0', kind: 'table' });
  const b = fakePool(() => n(500, i => ({ name: `t${i}` })));
  assert.equal((await listObjects(b.pool, 's', 'view', 0)).hasMore, false);
});

test('listObjects: identifiers are parameters, never SQL, never LIKE', async () => {
  const weird = "we`ird 'name%_ü";
  const { pool, calls } = fakePool(() => []);
  await listObjects(pool, weird, 'table', 0);
  assert.ok(calls[0].params.includes(weird));
  assert.ok(!calls[0].sql.includes(weird));
  assert.ok(!/LIKE/i.test(calls[0].sql));
  assert.match(calls[0].sql, /LIMIT 501 OFFSET \?/);
  assert.equal(calls[0].timeoutMs, METADATA_TIMEOUT_MS);
});

test('listObjects: stable paging needs ORDER BY TABLE_NAME', async () => {
  const { pool, calls } = fakePool(() => []);
  await listObjects(pool, 's', 'table', 0);
  assert.match(calls[0].sql, /ORDER BY TABLE_NAME/);
});

test('listObjects: kind filters TABLE_TYPE', async () => {
  const t = fakePool(() => []);
  await listObjects(t.pool, 's', 'table', 0);
  assert.match(t.calls[0].sql, /TABLE_TYPE IN \('BASE TABLE'\)/);
  const v = fakePool(() => []);
  await listObjects(v.pool, 's', 'view', 0);
  // MySQL 8 lists information_schema's own tables as SYSTEM VIEW: they belong in Views.
  assert.match(v.calls[0].sql, /TABLE_TYPE IN \('VIEW', 'SYSTEM VIEW'\)/);
  assert.doesNotMatch(t.calls[0].sql, /SYSTEM VIEW/);
});

function describeResponder(over: { columns?: unknown[]; tables?: unknown[] } = {}) {
  return (sql: string): unknown[] => {
    if (sql.includes('information_schema.COLUMNS')) return over.columns ?? [
      { name: 'id', type: 'int(11)', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: 'auto_increment' },
      { name: 'email', type: 'varchar(255)', nullable: 'YES', columnKey: 'UNI', defaultValue: 'x', extra: '' },
    ];
    if (sql.includes('information_schema.TABLES')) return over.tables ?? [{ engine: 'InnoDB' }];
    if (sql.includes('information_schema.STATISTICS')) return [
      { name: 'PRIMARY', nonUnique: 0, column: 'id', seq: 1 },
      { name: 'ab', nonUnique: 1, column: 'a', seq: 1 },
      { name: 'ab', nonUnique: 1, column: 'b', seq: 2 },
    ];
    if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [
      { name: 'fk1', column: 'org_id', refSchema: 'app', refTable: 'orgs', refColumn: 'id' },
      { name: 'fk1', column: 'org_k', refSchema: 'app', refTable: 'orgs', refColumn: 'k' },
    ];
    return [];
  };
}

test('describeTable: maps columns, indexes and foreign keys', async () => {
  const { pool, calls } = fakePool(describeResponder());
  const d = await describeTable(pool, 'app', 'users');
  assert.deepEqual(d, {
    columns: [
      { name: 'id', type: 'int(11)', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: true },
      { name: 'email', type: 'varchar(255)', nullable: true, primaryKey: false, defaultValue: 'x', generated: false, autoIncrement: false },
    ],
    indexes: [
      { name: 'PRIMARY', unique: true, columns: ['id'] },
      { name: 'ab', unique: false, columns: ['a', 'b'] },
    ],
    foreignKeys: [{ name: 'fk1', columns: ['org_id', 'org_k'], refSchema: 'app', refTable: 'orgs', refColumns: ['id', 'k'] }],
    engine: 'InnoDB',
  });
  const col = calls.find(c => c.sql.includes('information_schema.COLUMNS'))!;
  assert.match(col.sql, /EXTRA AS extra/);
  assert.match(col.sql, /ORDER BY ORDINAL_POSITION/);
  assert.match(col.sql, /COLUMN_TYPE/);
  assert.deepEqual(col.params, ['app', 'users']);
  const idx = calls.find(c => c.sql.includes('STATISTICS'))!;
  assert.match(idx.sql, /ORDER BY [^;]*SEQ_IN_INDEX/);
  const fk = calls.find(c => c.sql.includes('KEY_COLUMN_USAGE'))!;
  assert.match(fk.sql, /REFERENCED_TABLE_NAME IS NOT NULL/);
  for (const c of calls) {
    assert.equal(c.timeoutMs, METADATA_TIMEOUT_MS);
    assert.ok(!c.sql.includes('users') && !c.sql.includes("'app'"));
  }
});

test('describeTable: no columns -> null', async () => {
  const { pool } = fakePool(describeResponder({ columns: [] }));
  assert.equal(await describeTable(pool, 'app', 'nope'), null);
});

test('describeTable: a functional index part (MySQL 8, COLUMN_NAME NULL) shows as (expression)', async () => {
  const base = describeResponder();
  const { pool, calls } = fakePool((sql) => (sql.includes('information_schema.STATISTICS')
    ? [{ name: 'fx', nonUnique: 1, column: 'a', seq: 1 }, { name: 'fx', nonUnique: 1, column: null, seq: 2 }]
    : base(sql)));
  const d = await describeTable(pool, 'app', 'users');
  assert.deepEqual(d?.indexes, [{ name: 'fx', unique: false, columns: ['a', '(expression)'] }]);
  // EXPRESSION doesn't exist on 5.7: never selected.
  assert.doesNotMatch(calls.find(c => c.sql.includes('STATISTICS'))!.sql, /EXPRESSION/);
});

test('describeTable: EXTRA marks generated and auto-increment columns; an expression default is not generated', async () => {
  const row = (name: string, extra: string) => ({ name, type: 'int', nullable: 'YES', columnKey: '', defaultValue: null, extra });
  const { pool } = fakePool(describeResponder({ columns: [
    row('ai', 'auto_increment'),
    row('v', 'VIRTUAL GENERATED'),
    row('s', 'STORED GENERATED'),
    row('d', 'DEFAULT_GENERATED'),
    row('u', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP'),
    row('plain', ''),
  ] }));
  const d = await describeTable(pool, 'app', 'users');
  assert.deepEqual(d?.columns.map(c => [c.name, c.generated, c.autoIncrement]), [
    ['ai', false, true],
    ['v', true, false],
    ['s', true, false],
    ['d', false, false],
    ['u', false, false],
    ['plain', false, false],
  ]);
});

test('describeTable: engine comes from information_schema.TABLES with identifiers as params only', async () => {
  const { pool, calls } = fakePool(describeResponder({ tables: [{ engine: 'MyISAM' }] }));
  const d = await describeTable(pool, 'app', 'users');
  assert.equal(d?.engine, 'MyISAM');
  const t = calls.find(c => c.sql.includes('information_schema.TABLES'))!;
  assert.deepEqual(t.params, ['app', 'users']);
  assert.match(t.sql, /ENGINE AS engine/);
  assert.match(t.sql, /TABLE_SCHEMA = \? AND TABLE_NAME = \?/);
  assert.equal(t.timeoutMs, METADATA_TIMEOUT_MS);
  assert.equal(calls.length, 4);
});

test('describeTable: no TABLES row (or a NULL engine) -> engine null', async () => {
  const a = fakePool(describeResponder({ tables: [] }));
  assert.equal((await describeTable(a.pool, 'app', 'users'))?.engine, null);
  const b = fakePool(describeResponder({ tables: [{ engine: null }] }));
  assert.equal((await describeTable(b.pool, 'app', 'users'))?.engine, null);
});
