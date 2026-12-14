import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { DataSource, DataSourceInput, DataSourceView, TestConnectionResult } from '@argus/shared';
import { createDatabaseRoutes } from './databases.js';

const PASSWORD = 'hunter2-very-secret';
const FORBIDDEN = 'Databases are only available on this Mac.';

const input = (over: Partial<DataSourceInput> = {}): DataSourceInput => ({
  name: 'Local', engine: 'mysql', host: 'db.local', port: 3306, user: 'root',
  color: 'test', readOnly: true, ...over,
});

let enabled = true;
let items: DataSourceView[] = [];
let tested: Array<{ ds: DataSource; password: string | null }> = [];
let stored: Record<string, string | null> = {};

const service = {
  ready: async () => {},
  list: () => items,
  get: (id: string) => items.find((d) => d.id === id),
  create: async (i: DataSourceInput) => {
    const { password, sshPassphrase, ...rest } = i;
    const v: DataSourceView = { ...rest, id: 'new-id', hasPassword: !!password, hasSshPassphrase: !!sshPassphrase };
    items = [...items, v];
    if (password) stored['new-id'] = password;
    return { ok: true, dataSource: v } as const;
  },
  update: async (id: string, i: DataSourceInput) => {
    if (!items.some((d) => d.id === id)) return { ok: false, status: 404, error: 'Data source not found.' } as const;
    const { password, sshPassphrase, ...rest } = i;
    const v: DataSourceView = { ...rest, id, hasPassword: !!password, hasSshPassphrase: !!sshPassphrase };
    items = items.map((d) => (d.id === id ? v : d));
    return { ok: true, dataSource: v } as const;
  },
  remove: async (id: string) => {
    const had = items.some((d) => d.id === id);
    items = items.filter((d) => d.id !== id);
    return had;
  },
  resolveSecrets: (id: string) => ({ password: stored[id] ?? null, sshPassphrase: null }),
};

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/databases', createDatabaseRoutes({
    isEnabled: () => enabled,
    service,
    testConnection: async (ds, s): Promise<TestConnectionResult> => {
      tested.push({ ds, password: s.password });
      return { ok: true, steps: [], serverVersion: '8.0' };
    },
  }));
  server = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/databases`;
});
after(async () => { await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => { enabled = true; items = []; tested = []; stored = {}; });

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/'], ['POST', '/', input()], ['PUT', '/abc', input()],
  ['DELETE', '/abc'], ['POST', '/abc/test'], ['POST', '/test', input()],
];

test('flag off → 404 on every route', async () => {
  enabled = false;
  for (const [m, p, b] of ROUTES) assert.equal((await call(m, p, b)).status, 404, `${m} ${p}`);
});

test('every route refuses exposed requests', async () => {
  for (const [m, p, b] of ROUTES) {
    const res = await call(m, p, b, { 'x-forwarded-for': '1.2.3.4' });
    assert.equal(res.status, 403, `${m} ${p}`);
    assert.deepEqual(await res.json(), { error: FORBIDDEN });
  }
});

test('exposure is checked before the flag', async () => {
  enabled = false;
  assert.equal((await call('GET', '/', undefined, { 'x-forwarded-for': '1.2.3.4' })).status, 403);
});

test('CRUD happy path and no response leaks the password', async () => {
  const bodies: string[] = [];
  const grab = async (r: Response) => { const t = await r.text(); bodies.push(t); return { status: r.status, json: t ? JSON.parse(t) : null }; };

  const created = await grab(await call('POST', '/', input({ password: PASSWORD })));
  assert.equal(created.status, 201);
  assert.equal(created.json.hasPassword, true);

  const list = await grab(await call('GET', '/'));
  assert.equal(list.json.dataSources.length, 1);

  const upd = await grab(await call('PUT', '/new-id', input({ name: 'Renamed', password: PASSWORD })));
  assert.equal(upd.status, 200);
  assert.equal(upd.json.name, 'Renamed');

  assert.equal((await grab(await call('PUT', '/missing', input()))).status, 404);
  assert.equal((await grab(await call('DELETE', '/new-id'))).status, 204);
  assert.equal((await grab(await call('DELETE', '/new-id'))).status, 404);
  assert.equal((await grab(await call('DELETE', '/bad%20id'))).status, 404);

  for (const b of bodies) assert.ok(!b.includes(PASSWORD));
});

test('invalid create input is a 400 from the service', async () => {
  const bad = { ...service, create: async () => ({ ok: false, status: 400, error: 'Host is required.' }) as const };
  const app = express();
  app.use(express.json());
  app.use('/d', createDatabaseRoutes({ isEnabled: () => true, service: bad, testConnection: async () => ({ ok: true, steps: [] }) }));
  const s = await new Promise<Server>((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/d`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input()),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Host is required.' });
  } finally {
    await new Promise<void>((r) => s.close(() => r()));
  }
});

test('POST /test on unsaved input uses the body password', async () => {
  const res = await call('POST', '/test', input({ password: PASSWORD }));
  assert.equal(res.status, 200);
  assert.equal(tested[0].password, PASSWORD);
  assert.ok(!(await res.text()).includes(PASSWORD));
});

test('POST /test keeps an empty-string password', async () => {
  await call('POST', '/test', input({ password: '' }));
  assert.equal(tested[0].password, '');
});

test('POST /test with the id of a saved source and no password uses the stored one', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input(), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with an unknown id and no password has no password', async () => {
  await call('POST', '/test', { ...input(), id: 'nope' });
  assert.equal(tested[0].password, null);
});

test('POST /test validates the body', async () => {
  const res = await call('POST', '/test', input({ host: '' }));
  assert.equal(res.status, 400);
  assert.equal(tested.length, 0);
});

test('POST /:id/test uses the stored password; unknown id is 404', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  const res = await call('POST', '/abc/test');
  assert.equal(res.status, 200);
  assert.equal(tested[0].password, 'stored-pw');
  assert.equal((await call('POST', '/zzz/test')).status, 404);
});

test('POST /test with a saved id but a changed host never releases the stored password', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ host: 'attacker.example' }), id: 'abc' });
  assert.equal(tested[0].password, null);
});

test('POST /test with a saved id and an identical target uses the stored password', async () => {
  items = [{ ...input({ database: 'app', options: { tls: 'encrypt' } }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ database: 'app', options: { tls: 'encrypt' } }), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with a changed ssh target or tls or user or database or port gets no stored password', async () => {
  const ssh = { host: 's', port: 22, user: 'u', keyPath: '/k' };
  items = [{ ...input({ ssh }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  for (const over of [{ ssh: { ...ssh, host: 'evil' } }, { ssh: undefined }, { user: 'x', ssh }, { port: 1, ssh }, { database: 'd', ssh }, { options: { tls: 'off' }, ssh }]) {
    tested = [];
    await call('POST', '/test', { ...input(over as Partial<DataSourceInput>), id: 'abc' });
    assert.equal(tested[0].password, null, JSON.stringify(over));
  }
});

test('POST /test compares the effective TLS mode: default and explicit verify are the same target', async () => {
  // db.local is remote, so a saved entry without a mode means verify.
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ options: { tls: 'verify' } }), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with a changed TLS mode releases no password', async () => {
  items = [{ ...input({ options: { tls: 'verify' } }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  for (const tls of ['encrypt', 'off'] as const) {
    tested = [];
    await call('POST', '/test', { ...input({ options: { tls } }), id: 'abc' });
    assert.equal(tested[0].password, null, tls);
  }
});

test('POST /test never forwards unknown body fields', async () => {
  await call('POST', '/test', { ...input({ password: 'p' }), extra: 'x', __proto_like: 1, sshPassphrase: 'z' });
  assert.deepEqual(Object.keys(tested[0].ds).sort(), ['color', 'engine', 'host', 'id', 'name', 'port', 'readOnly', 'user']);
});
