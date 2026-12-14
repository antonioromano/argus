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
    password: decodeURIComponent(u.password) || null, tls: 'preferred' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_${process.pid}`;
  const conn = await mysqlDriver.connect(opts);
  const pool = await mysqlDriver.openPool(opts);
  try {
    await conn.query(`CREATE DATABASE \`${schema}\``);
    await conn.query(`CREATE TABLE \`${schema}\`.parent (id INT PRIMARY KEY, k INT, UNIQUE KEY uq_k (k))`);
    await conn.query(`CREATE TABLE \`${schema}\`.child (id INT PRIMARY KEY, pid INT NOT NULL, CONSTRAINT fk_pid FOREIGN KEY (pid) REFERENCES parent (id))`);
    await conn.query(`CREATE VIEW \`${schema}\`.v AS SELECT id FROM \`${schema}\`.parent`);

    const schemas = await listSchemas(pool, 0);
    assert.ok(schemas.items.some(s => s.name === schema && !s.system));
    assert.ok(schemas.items.some(s => s.name === 'information_schema' && s.system));
    assert.deepEqual((await listObjects(pool, schema, 'table', 0)).items.map(o => o.name), ['child', 'parent']);
    assert.deepEqual((await listObjects(pool, schema, 'view', 0)).items, [{ name: 'v', kind: 'view' }]);

    const parent = await describeTable(pool, schema, 'parent');
    assert.ok(parent);
    assert.equal(parent.columns[0].primaryKey, true);
    assert.ok(parent.indexes.some(i => i.name === 'uq_k' && i.unique && i.columns[0] === 'k'));
    const child = await describeTable(pool, schema, 'child');
    assert.deepEqual(child?.foreignKeys, [{ name: 'fk_pid', columns: ['pid'], refSchema: schema, refTable: 'parent', refColumns: ['id'] }]);
    assert.equal(await describeTable(pool, schema, 'missing'), null);
  } finally {
    await conn.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await pool.close();
    await conn.close();
  }
});
