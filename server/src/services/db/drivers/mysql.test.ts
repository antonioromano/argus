import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createConnection, type Pool, type PoolOptions } from 'mysql2/promise';
import type { DbConnectOptions } from './types.js';
import { buildMysqlConfig, METADATA_TIMEOUT_MS, mysqlDriver, openMysqlPool } from './mysql.js';

const opts = (over: Partial<DbConnectOptions> = {}): DbConnectOptions => ({
  host: 'db.example.com', port: 3306, user: 'u', password: 'hunter2-pw', tls: 'off', connectTimeoutMs: 2000, ...over,
});

test('buildMysqlConfig never enables a cleartext password plugin', () => {
  for (const tls of ['verify', 'encrypt', 'off'] as const) {
    for (const host of ['db.example.com', 'localhost']) {
      const c = buildMysqlConfig(opts({ tls, host }));
      assert.equal(c.enableCleartextPlugin, false, `${tls} ${host}`);
      assert.ok(!c.authPlugins || !Object.prototype.hasOwnProperty.call(c.authPlugins, 'mysql_clear_password'));
    }
  }
});

test('buildMysqlConfig off + remote host: no TLS, no RSA public key retrieval', () => {
  const c = buildMysqlConfig(opts({ tls: 'off' }));
  assert.equal(c.ssl, undefined);
  assert.equal(c.allowPublicKeyRetrieval, false);
});

test('buildMysqlConfig off + loopback host: public key retrieval allowed (local dev MySQL)', () => {
  for (const host of ['localhost', '127.0.0.1', '::1']) {
    assert.equal(buildMysqlConfig(opts({ tls: 'off', host })).allowPublicKeyRetrieval, true, host);
  }
});

test('buildMysqlConfig verify: chain and host name checked; encrypt: no checks', () => {
  assert.deepEqual(buildMysqlConfig(opts({ tls: 'verify' })).ssl, { rejectUnauthorized: true, verifyIdentity: true });
  assert.deepEqual(buildMysqlConfig(opts({ tls: 'encrypt' })).ssl, { rejectUnauthorized: false });
  assert.equal(buildMysqlConfig(opts({ tls: 'verify' })).allowPublicKeyRetrieval, false);
});

// ---- A fake MySQL server: just enough handshake to reach the auth step. ----

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const packet = (seq: number, payload: Buffer) => {
  const h = Buffer.alloc(4);
  h.writeUIntLE(payload.length, 0, 3);
  h[3] = seq;
  return Buffer.concat([h, payload]);
};
function greeting(plugin: string): Buffer {
  // PROTOCOL_41 | SECURE_CONNECTION | PLUGIN_AUTH and friends; no CLIENT_SSL.
  const caps = 0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x20000 | 0x80000 | 0x200000;
  return Buffer.concat([
    Buffer.from([10]), Buffer.from('8.0.99-fake\0'), u32(7), Buffer.alloc(8, 0x61), Buffer.from([0]),
    u16(caps & 0xffff), Buffer.from([45]), u16(2), u16(caps >>> 16), Buffer.from([21]), Buffer.alloc(10),
    Buffer.alloc(12, 0x62), Buffer.from([0]), Buffer.from(`${plugin}\0`),
  ]);
}

type Scenario = 'full-auth' | 'clear-password';
async function fakeServer(scenario: Scenario) {
  const received: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const len = buf.readUIntLE(0, 3);
        if (buf.length < 4 + len) break;
        const seq = buf[3];
        received.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
        if (received.length === 1) {
          // Answer the handshake response with the auth step under test.
          const reply = scenario === 'full-auth'
            ? Buffer.from([0x01, 0x04]) // AuthMoreData: perform full authentication
            : Buffer.concat([Buffer.from([0xfe]), Buffer.from('mysql_clear_password\0')]);
          s.write(packet(seq + 1, reply));
        } else {
          s.destroy();
        }
      }
    });
    s.write(packet(0, greeting('caching_sha2_password')));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: async () => { sockets.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)); },
  };
}

/** Connect with the driver's config for a remote host, but aimed at the local fake server. */
async function connectRemoteConfig(port: number) {
  const cfg = { ...buildMysqlConfig(opts({ tls: 'off' })), host: '127.0.0.1', port };
  return createConnection(cfg).then((c) => { c.destroy(); return null; }, (e: { code?: string }) => e);
}

test('TLS off, remote host: full auth refuses to fetch the RSA public key', async () => {
  const srv = await fakeServer('full-auth');
  try {
    const err = await connectRemoteConfig(srv.port);
    assert.equal(err?.code, 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED');
    // Only the handshake response went out: no key request (0x02), no password.
    assert.equal(srv.received.length, 1);
    assert.ok(!srv.received[0].includes(Buffer.from('hunter2-pw')));
  } finally {
    await srv.close();
  }
});

test('TLS off: a server switching to mysql_clear_password is refused', async () => {
  const srv = await fakeServer('clear-password');
  try {
    const err = await connectRemoteConfig(srv.port);
    assert.equal(err?.code, 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED');
    assert.ok(!Buffer.concat(srv.received).includes(Buffer.from('hunter2-pw')));
  } finally {
    await srv.close();
  }
});

test('TLS off, loopback host: the driver may fetch the RSA public key', async () => {
  const srv = await fakeServer('full-auth');
  try {
    await mysqlDriver.connect(opts({ host: '127.0.0.1', port: srv.port, tls: 'off' })).then(
      (c) => c.destroy?.(),
      () => {},
    );
    assert.equal(srv.received.length, 2);
    assert.deepEqual([...srv.received[1]], [0x02]); // request public key
  } finally {
    await srv.close();
  }
});

// ---- openMysqlPool, against a fake pool (ESM modules can't be stubbed). ----

type FakeCoreConn = EventEmitter & { sql: string[]; query(sql: string, cb: (err: Error | null) => void): void };
function fakePool(o: { versionErr?: Error; versionHang?: boolean; setErr?: Error } = {}) {
  const state = {
    cfg: undefined as PoolOptions | undefined,
    checkedOut: 0, released: 0, destroyed: 0, ended: 0,
    versionSql: [] as string[],
    queries: [] as unknown[],
    rows: [{ a: 1 }] as unknown[],
    coreConns: [] as FakeCoreConn[],
  };
  const pool = Object.assign(new EventEmitter(), {
    async getConnection() {
      state.checkedOut++;
      // A new pool connection: the pool emits 'connection' with the callback-API connection first.
      const core = Object.assign(new EventEmitter(), {
        sql: [] as string[],
        query(sql: string, cb: (err: Error | null) => void) { core.sql.push(sql); cb(o.setErr ?? null); },
      }) as FakeCoreConn;
      state.coreConns.push(core);
      pool.emit('connection', core);
      return {
        async query(sql: string) {
          state.versionSql.push(sql);
          if (o.versionHang) return new Promise(() => {});
          if (o.versionErr) throw o.versionErr;
          return [[{ v: '8.0.35' }], []];
        },
        release() { state.released++; },
        destroy() { state.destroyed++; },
      };
    },
    async query(arg: unknown) { state.queries.push(arg); return [state.rows, []]; },
    async end() { state.ended++; },
  });
  const create = (cfg: PoolOptions) => { state.cfg = cfg; return pool as unknown as Pool; };
  return { create, state, pool };
}

test('openMysqlPool passes buildMysqlConfig plus connectionLimit 2', async () => {
  const { create, state } = fakePool();
  const o = opts({ tls: 'verify' });
  await openMysqlPool(o, create);
  assert.deepEqual(state.cfg, { ...buildMysqlConfig(o), connectionLimit: 2 });
});

test('openMysqlPool reads the server version on one connection and releases it', async () => {
  const { create, state } = fakePool();
  const p = await openMysqlPool(opts(), create);
  assert.equal(p.serverVersion(), '8.0.35');
  assert.equal(state.checkedOut, 1);
  assert.equal(state.released, 1);
  assert.match(state.versionSql[0], /SELECT VERSION\(\)/);
});

test('openMysqlPool: a failed version read rejects and ends the pool', async () => {
  const { create, state } = fakePool({ versionErr: new Error('gone') });
  await assert.rejects(openMysqlPool(opts(), create), /gone/);
  assert.equal(state.ended, 1);
});

test('openMysqlPool: a stalled version read rejects within the connect timeout', async () => {
  const { create, state } = fakePool({ versionHang: true });
  const t0 = Date.now();
  await assert.rejects(openMysqlPool(opts({ connectTimeoutMs: 150 }), create));
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(state.destroyed, 1);
  assert.equal(state.ended, 1);
});

test('openMysqlPool sets max_execution_time on every new pool connection, swallowing errors', async () => {
  const { create, state, pool } = fakePool({ setErr: new Error('Unknown system variable') });
  await openMysqlPool(opts(), create);
  await (pool as unknown as { getConnection(): Promise<unknown> }).getConnection();
  assert.equal(state.coreConns.length, 2);
  for (const c of state.coreConns) assert.deepEqual(c.sql, [`SET SESSION max_execution_time = ${METADATA_TIMEOUT_MS}`]);
  assert.equal(METADATA_TIMEOUT_MS, 30000);
  // A fatal socket error on a pooled connection must not be an uncaught 'error' event.
  assert.doesNotThrow(() => state.coreConns[0].emit('error', new Error('socket')));
  assert.doesNotThrow(() => state.coreConns[0].emit('error', new Error('again')));
});

test('openMysqlPool query passes sql, values and timeout, and returns the rows', async () => {
  const { create, state } = fakePool();
  const p = await openMysqlPool(opts(), create);
  const rows = await p.query('SELECT ?', ['x'], 1234);
  assert.deepEqual(state.queries, [{ sql: 'SELECT ?', values: ['x'], timeout: 1234 }]);
  assert.deepEqual(rows, [{ a: 1 }]);
});

test('openMysqlPool: a pool error event does not throw; close ends the pool', async () => {
  const { create, state, pool } = fakePool();
  const p = await openMysqlPool(opts(), create);
  assert.doesNotThrow(() => pool.emit('error', new Error('boom')));
  await p.close();
  assert.equal(state.ended, 1);
});

test('openMysqlPool close does not hang on a stalled end', async () => {
  const { create, pool } = fakePool();
  (pool as unknown as { end(): Promise<void> }).end = () => new Promise(() => {});
  const p = await openMysqlPool(opts(), create);
  const t0 = Date.now();
  await p.close();
  assert.ok(Date.now() - t0 < 2500);
});

test('mysqlDriver exposes openPool', () => {
  assert.equal(typeof mysqlDriver.openPool, 'function');
});
