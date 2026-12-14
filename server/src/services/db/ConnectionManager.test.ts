import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbConnectOptions, DbPool } from './drivers/types.js';
import { ConnectionManager, DbConnectError, DEFAULT_IDLE_MS } from './ConnectionManager.js';

const PASSWORD = 'hunter2-secret';

function opts(id: string): DbConnectOptions {
  return { host: `${id}.example`, port: 3306, user: 'u', password: PASSWORD, tls: 'required', connectTimeoutMs: 10000 };
}

interface FakePool extends DbPool { closed: number }
function fakePool(version = '8.0.36'): FakePool {
  const p = {
    closed: 0,
    async query() { return []; },
    serverVersion: () => version,
    async close() { p.closed++; },
  };
  return p as unknown as FakePool;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A driver whose openPool calls are answered by the test. */
function fakeDriver() {
  const calls: { opts: DbConnectOptions; d: ReturnType<typeof deferred<DbPool>> }[] = [];
  const driver = {
    openPool(o: DbConnectOptions): Promise<DbPool> {
      const d = deferred<DbPool>();
      calls.push({ opts: o, d });
      return d.promise;
    },
  };
  return { driver, calls };
}

/** Lets pending promise callbacks run. */
const flush = () => new Promise<void>(r => setImmediate(r));

function setup(extra: { idleMs?: number; resolve?: (id: string) => DbConnectOptions | null } = {}) {
  const { driver, calls } = fakeDriver();
  let changes = 0;
  const cm = new ConnectionManager({
    driver,
    resolve: extra.resolve ?? (id => (id === 'missing' ? null : opts(id))),
    idleMs: extra.idleMs,
    onChange: () => { changes++; },
  });
  return { cm, calls, changes: () => changes };
}

async function rejection(p: Promise<unknown>): Promise<DbConnectError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof DbConnectError, `expected DbConnectError, got ${String(err)}`);
    return err;
  }
  assert.fail('expected a rejection');
}

test('default idle is 10 minutes', () => {
  assert.equal(DEFAULT_IDLE_MS, 600000);
});

test('concurrent acquire shares one connect', async () => {
  const { cm, calls } = setup();
  const a = cm.acquire('ds1');
  const b = cm.acquire('ds1');
  await flush();
  assert.equal(calls.length, 1);
  const pool = fakePool();
  calls[0].d.resolve(pool);
  assert.equal(await a, pool);
  assert.equal(await b, pool);
  // Already open: no new connect.
  assert.equal(await cm.acquire('ds1'), pool);
  assert.equal(calls.length, 1);
  await cm.closeAll();
});

test('failed connect is not cached; the message is free of the password', async () => {
  const { cm, calls, changes } = setup();
  const first = cm.acquire('ds1');
  await flush();
  calls[0].d.reject(new Error(`Access denied for user 'u' (using password: ${PASSWORD})`));
  const err = await rejection(first);
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(PASSWORD), err.message);
  assert.match(err.message, /Access denied/);
  assert.deepEqual(cm.state(), []);
  assert.equal(changes(), 0);

  const second = cm.acquire('ds1');
  await flush();
  assert.equal(calls.length, 2);
  const pool = fakePool();
  calls[1].d.resolve(pool);
  assert.equal(await second, pool);
  await cm.closeAll();
});

test('TLS-refused driver codes map to the fixed TLS message', async () => {
  const { cm, calls } = setup();
  const p = cm.acquire('ds1');
  await flush();
  calls[0].d.reject(Object.assign(new Error('raw'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' }));
  const err = await rejection(p);
  assert.equal(err.status, 502);
  assert.notEqual(err.message, 'raw');
});

test('a synchronous openPool throw is a 502, not an escape', async () => {
  const cm = new ConnectionManager({
    driver: { openPool: () => { throw new Error(`boom ${PASSWORD}`); } },
    resolve: opts,
  });
  const err = await rejection(cm.acquire('ds1'));
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(PASSWORD));
});

test('unknown id → 404 and no openPool', async () => {
  const { cm, calls } = setup();
  const err = await rejection(cm.acquire('missing'));
  assert.equal(err.status, 404);
  await flush();
  assert.equal(calls.length, 0);
});

test('resolve throwing (locked Keychain) → 502 with a fixed message, no openPool', async () => {
  const { cm, calls } = setup({
    resolve: () => { throw new Error(`keychain says ${PASSWORD}`); },
  });
  const err = await rejection(cm.acquire('ds1'));
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(PASSWORD));
  assert.match(err.message, /Keychain/);
  await flush();
  assert.equal(calls.length, 0);
  assert.deepEqual(cm.state(), []);
});

test('state() lists only open pools; onChange fires on open and on close', async () => {
  const { cm, calls, changes } = setup();
  const a = cm.acquire('ds1');
  const b = cm.acquire('ds2');
  await flush();
  assert.deepEqual(cm.state(), [], 'pending connects are not listed');
  assert.equal(changes(), 0);

  calls[0].d.resolve(fakePool('8.0.36'));
  await a;
  assert.equal(changes(), 1);
  assert.deepEqual(cm.state(), [{ dataSourceId: 'ds1', serverVersion: '8.0.36' }]);

  calls[1].d.resolve(fakePool('5.7.44'));
  await b;
  assert.equal(changes(), 2);
  assert.deepEqual(cm.state(), [
    { dataSourceId: 'ds1', serverVersion: '8.0.36' },
    { dataSourceId: 'ds2', serverVersion: '5.7.44' },
  ]);

  await cm.close('ds1');
  assert.equal(changes(), 3);
  assert.deepEqual(cm.state(), [{ dataSourceId: 'ds2', serverVersion: '5.7.44' }]);

  await cm.close('ds1'); // not open: no-op, no change
  assert.equal(changes(), 3);
  await cm.closeAll();
});

test('idle close closes the pool and fires onChange', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cm, calls, changes } = setup({ idleMs: 20 });
  const p = cm.acquire('ds1');
  await flush();
  const pool = fakePool();
  calls[0].d.resolve(pool);
  await p;
  assert.equal(changes(), 1);

  t.mock.timers.tick(19);
  await flush();
  assert.equal(pool.closed, 0);

  // acquire resets the idle timer
  await cm.acquire('ds1');
  t.mock.timers.tick(19);
  await flush();
  assert.equal(pool.closed, 0);

  t.mock.timers.tick(1);
  await flush();
  assert.equal(pool.closed, 1);
  assert.equal(changes(), 2);
  assert.deepEqual(cm.state(), []);
});

test('the default idle close uses 600000 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cm, calls } = setup();
  const p = cm.acquire('ds1');
  await flush();
  const pool = fakePool();
  calls[0].d.resolve(pool);
  await p;
  t.mock.timers.tick(599999);
  await flush();
  assert.equal(pool.closed, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(pool.closed, 1);
});

test('a running use callback keeps the pool open until it settles, then the idle timer restarts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cm, calls, changes } = setup({ idleMs: 20 });
  const p = cm.acquire('ds1');
  await flush();
  const pool = fakePool();
  calls[0].d.resolve(pool);
  await p;

  const work = deferred<string>();
  const used = cm.use('ds1', async got => {
    assert.equal(got, pool);
    return work.promise;
  });
  await flush();

  t.mock.timers.tick(100);
  await flush();
  assert.equal(pool.closed, 0, 'still running → stays open');
  assert.equal(cm.state().length, 1);

  work.resolve('rows');
  assert.equal(await used, 'rows');
  t.mock.timers.tick(19);
  await flush();
  assert.equal(pool.closed, 0, 'idle timer restarted when the callback settled');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(pool.closed, 1);
  assert.equal(changes(), 2);
});

test('use: a failing callback is a 502 with redacted text and still restarts the idle timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cm, calls } = setup({ idleMs: 20 });
  const p = cm.acquire('ds1');
  await flush();
  const pool = fakePool();
  calls[0].d.resolve(pool);
  await p;

  const err = await rejection(cm.use('ds1', async () => { throw new Error(`lost ${PASSWORD}`); }));
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(PASSWORD));
  t.mock.timers.tick(20);
  await flush();
  assert.equal(pool.closed, 1);
});

test('use: a close between acquire and the callback error still redacts with the connect-time password', async () => {
  const { cm, calls } = setup();
  const p = cm.acquire('ds1');
  await flush();
  calls[0].d.resolve(fakePool());
  await p;

  const used = cm.use('ds1', async () => { throw new Error(`lost ${PASSWORD}`); });
  // Runs before use's continuation: the entry is gone when the callback fails.
  void cm.close('ds1');
  const err = await rejection(used);
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(PASSWORD), err.message);
});

test('use passes a DbConnectError from acquire through unchanged', async () => {
  const { cm } = setup();
  const err = await rejection(cm.use('missing', async () => 1));
  assert.equal(err.status, 404);
});

test('close during a pending connect: acquire rejects 502, the late pool is closed and not listed', async () => {
  const { cm, calls, changes } = setup();
  const p = cm.acquire('ds1');
  await flush();
  await cm.close('ds1');
  const pool = fakePool();
  calls[0].d.resolve(pool);
  const err = await rejection(p);
  assert.equal(err.status, 502);
  assert.match(err.message, /closed/i);
  await flush();
  assert.equal(pool.closed, 1);
  assert.deepEqual(cm.state(), []);
  assert.equal(changes(), 0);

  // A fresh acquire connects again.
  const again = cm.acquire('ds1');
  await flush();
  assert.equal(calls.length, 2);
  calls[1].d.resolve(fakePool());
  await again;
  assert.equal(cm.state().length, 1);
  await cm.closeAll();
});

test('close during a pending connect, then a new acquire: the old connect does not clobber the new one', async () => {
  const { cm, calls } = setup();
  const old = cm.acquire('ds1');
  await flush();
  await cm.close('ds1');
  const fresh = cm.acquire('ds1');
  await flush();
  assert.equal(calls.length, 2);

  const newPool = fakePool('new');
  calls[1].d.resolve(newPool);
  assert.equal(await fresh, newPool);

  const oldPool = fakePool('old');
  calls[0].d.resolve(oldPool);
  await rejection(old);
  await flush();
  assert.equal(oldPool.closed, 1);
  assert.equal(newPool.closed, 0);
  assert.deepEqual(cm.state(), [{ dataSourceId: 'ds1', serverVersion: 'new' }]);

  await cm.closeAll();
});

test('closeAll closes every pool and pending connect', async () => {
  const { cm, calls, changes } = setup();
  const a = cm.acquire('ds1');
  const b = cm.acquire('ds2');
  const c = cm.acquire('ds3');
  await flush();
  const p1 = fakePool();
  const p2 = fakePool();
  calls[0].d.resolve(p1);
  calls[1].d.resolve(p2);
  await a;
  await b;
  assert.equal(changes(), 2);

  await cm.closeAll();
  assert.equal(p1.closed, 1);
  assert.equal(p2.closed, 1);
  assert.deepEqual(cm.state(), []);
  assert.equal(changes(), 4);

  const p3 = fakePool();
  calls[2].d.resolve(p3);
  await rejection(c);
  await flush();
  assert.equal(p3.closed, 1);
  assert.deepEqual(cm.state(), []);
});

test('a throwing onChange does not break open or close', async () => {
  const { driver, calls } = fakeDriver();
  const cm = new ConnectionManager({ driver, resolve: opts, onChange: () => { throw new Error('listener'); } });
  const p = cm.acquire('ds1');
  await flush();
  const pool = fakePool();
  calls[0].d.resolve(pool);
  assert.equal(await p, pool);
  await cm.close('ds1');
  assert.equal(pool.closed, 1);
});

test('useIfOpen: null without an open pool (never connects); runs on an open one', async () => {
  const { cm, calls } = setup();
  assert.equal(await cm.useIfOpen('ds1', async () => 'ran'), null);
  assert.equal(calls.length, 0, 'no connect attempt');
  assert.deepEqual(cm.state(), []);

  // A pending connect is not open either.
  const pending = cm.acquire('ds1');
  await flush();
  assert.equal(await cm.useIfOpen('ds1', async () => 'ran'), null);
  const pool = fakePool();
  calls[0].d.resolve(pool);
  await pending;
  assert.equal(await cm.useIfOpen('ds1', async (p) => (p === pool ? 'ran' : 'wrong')), 'ran');
  assert.equal(calls.length, 1);

  await cm.close('ds1');
  assert.equal(await cm.useIfOpen('ds1', async () => 'ran'), null);
  assert.equal(calls.length, 1, 'closing does not reconnect');
});
