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
