import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { DataSource } from '@argus/shared';
import type { DbConnection, DbDriver } from './drivers/types.js';
import { mysqlDriver } from './drivers/mysql.js';
import { testConnection } from './testConnection.js';

const ds: DataSource = {
  id: 'a', name: 'n', engine: 'mysql', host: 'h', port: 3306, user: 'u',
  color: 'blue' as DataSource['color'], readOnly: true,
};

function fake(opts: { connectErr?: Error & { code?: string }; queryErr?: Error }) {
  const state = { closed: 0, queries: [] as string[] };
  const conn: DbConnection = {
    query: async (sql) => { state.queries.push(sql); if (opts.queryErr) throw opts.queryErr; return []; },
    serverVersion: () => '8.0.35',
    close: async () => { state.closed++; },
  };
  const driver: DbDriver = { connect: async () => { if (opts.connectErr) throw opts.connectErr; return conn; } };
  return { driver, state };
}
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

test('testConnection success: three ok steps, version, closed', async () => {
  const { driver, state } = fake({});
  const r = await testConnection(ds, { password: 'pw' }, driver);
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', true], ['login', true], ['query', true]]);
  assert.equal(r.serverVersion, '8.0.35');
  assert.deepEqual(state.queries, ['SELECT 1']);
  assert.equal(state.closed, 1);
});

for (const code of ['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR']) {
  test(`testConnection ${code} -> connect ok, login failed`, async () => {
    const { driver } = fake({ connectErr: coded(code, 'Access denied for user') });
    const r = await testConnection(ds, { password: 'pw' }, driver);
    assert.equal(r.ok, false);
    assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', true], ['login', false]]);
    assert.equal(r.steps[1].error, 'Access denied for user');
  });
}

for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT']) {
  test(`testConnection ${code} -> connect failed`, async () => {
    const { driver } = fake({ connectErr: coded(code) });
    const r = await testConnection(ds, { password: null }, driver);
    assert.equal(r.ok, false);
    assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', false]]);
  });
}

test('testConnection query failure closes the connection', async () => {
  const { driver, state } = fake({ queryErr: new Error('boom') });
  const r = await testConnection(ds, { password: 'pw' }, driver);
  assert.equal(r.ok, false);
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', true], ['login', true], ['query', false]]);
  assert.equal(state.closed, 1);
});

test('testConnection redacts the password from error text', async () => {
  const { driver } = fake({ connectErr: coded('ER_ACCESS_DENIED_ERROR', 'bad pass hunter2 for u') });
  const r = await testConnection(ds, { password: 'hunter2' }, driver);
  assert.ok(!JSON.stringify(r).includes('hunter2'));
});

test('testConnection fails the connect step within timeout against a silent server', async () => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => { sockets.push(s); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  const t0 = Date.now();
  try {
    const r = await testConnection(
      { ...ds, host: '127.0.0.1', port, options: { connectTimeoutMs: 1000 } },
      { password: 'pw' }, mysqlDriver,
    );
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(r.ok, false);
    assert.equal(r.steps[0].id, 'connect');
    assert.equal(r.steps[0].ok, false);
    await new Promise((r2) => setTimeout(r2, 100));
    assert.ok(sockets.length > 0 && sockets.every((s) => s.destroyed || s.readableEnded || s.closed), 'client socket closed');
  } finally {
    sockets.forEach((s) => s.destroy());
    await new Promise((r) => server.close(r));
  }
});

test('testConnection bounds a stalled query and destroys the connection', async () => {
  let destroyed = 0;
  const conn: DbConnection = {
    query: () => new Promise(() => {}),
    serverVersion: () => 'x',
    close: () => new Promise(() => {}),
    destroy: () => { destroyed++; },
  };
  const driver: DbDriver = { connect: async () => conn };
  const t0 = Date.now();
  const r = await testConnection({ ...ds, options: { connectTimeoutMs: 200 } }, { password: 'pw' }, driver);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.ok, false);
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', true], ['login', true], ['query', false]]);
  assert.match(r.steps[2].error ?? '', /timed out/i);
  assert.equal(destroyed, 1);
});

for (const code of ['PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED']) {
  test(`testConnection ${code} -> connect ok, login failed with the TLS message`, async () => {
    const { driver } = fake({ connectErr: coded(code, 'mysql2 long explanation') });
    const r = await testConnection(ds, { password: 'pw' }, driver);
    assert.equal(r.ok, false);
    assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['connect', true], ['login', false]]);
    assert.equal(r.steps[1].error, 'This server wants the password sent without TLS. Turn TLS on for this data source.');
  });
}

test('testConnection passes the effective TLS mode to the driver', async () => {
  const seen: unknown[] = [];
  const conn: DbConnection = { query: async () => [], serverVersion: () => 'x', close: async () => {} };
  const driver: DbDriver = { connect: async (o) => { seen.push(o.tls); return conn; } };
  await testConnection({ ...ds, host: 'db.example.com' }, { password: null }, driver);
  await testConnection({ ...ds, host: 'localhost' }, { password: null }, driver);
  await testConnection({ ...ds, host: 'db.example.com', options: { tls: 'encrypt' } }, { password: null }, driver);
  assert.deepEqual(seen, ['verify', 'off', 'encrypt']);
});
