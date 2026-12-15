import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createConnection, type Pool, type PoolOptions } from 'mysql2/promise';
import type { Connection, ConnectionOptions } from 'mysql2';
import type { DbResultColumn } from '@argus/shared';
import { PassThrough } from 'node:stream';
import type { DbConnectOptions, DbRowSink, DbSshTarget } from './types.js';
import {
  buildMysqlConfig, METADATA_TIMEOUT_MS, mysqlDriver, openMysqlPool, openMysqlSession, toResultColumn, txFlags,
} from './mysql.js';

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

const sshTarget: DbSshTarget = {
  dataSourceId: 'ds1', shareKey: 'ds1|bastion', host: 'bastion.example.com', port: 22, user: 'ec2-user',
  hostKeyFingerprint: 'SHA256:x', loadKey: async () => 'not used', passphrase: null,
};

test('buildMysqlConfig passes stream and keeps host', () => {
  const stream = () => new PassThrough();
  const c = buildMysqlConfig(opts({ host: 'db.rds.amazonaws.com', tls: 'verify', stream, ssh: sshTarget }));
  assert.equal(c.host, 'db.rds.amazonaws.com');
  assert.equal(c.stream, stream);
  // The RDS CA is still chosen from the real host name, and the host name is still verified.
  assert.ok(Array.isArray(c.ssl && typeof c.ssl === 'object' ? (c.ssl as { ca?: unknown }).ca : undefined));
  assert.equal((c.ssl as { verifyIdentity?: boolean }).verifyIdentity, true);
  assert.equal('stream' in buildMysqlConfig(opts({ tls: 'verify' })), false);
});

test('ssh without stream refuses to connect (G1)', async () => {
  const o = opts({ ssh: sshTarget });
  assert.throws(() => buildMysqlConfig(o), /An SSH data source needs its tunnel\./);
  let created = 0;
  await assert.rejects(openMysqlPool(o, () => { created++; throw new Error('a pool was created'); }), /needs its tunnel/);
  await assert.rejects(openMysqlSession(o, { maxExecutionMs: 1000, readOnly: false }, () => { created++; throw new Error('a connection was created'); }), /needs its tunnel/);
  await assert.rejects(mysqlDriver.connect(o), /needs its tunnel/);
  assert.equal(created, 0);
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

test('openMysqlPool passes buildMysqlConfig plus utf8mb4 and connectionLimit 2', async () => {
  const { create, state } = fakePool();
  const o = opts({ tls: 'verify' });
  await openMysqlPool(o, create);
  assert.deepEqual(state.cfg, { ...buildMysqlConfig(o), charset: 'utf8mb4', connectionLimit: 2 });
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

// ---- openMysqlSession, against a fake callback-API connection. ----

type FakeQuery = EventEmitter & { sql: string; values?: unknown[] };
interface FakeCoreOpts {
  threadId?: number;
  /** What `SELECT CONNECTION_ID()` answers (RDS Proxy may differ from the handshake id). */
  connectionId?: number;
  /** An error for the init statement whose SQL contains the key. */
  errs?: Record<string, Error>;
  hang?: boolean;
}
function fakeCore(o: FakeCoreOpts = {}) {
  const state = {
    cfg: undefined as ConnectionOptions | undefined,
    initSql: [] as string[],
    queries: [] as FakeQuery[],
    calls: [] as string[],
    ended: 0, destroyed: 0,
  };
  const conn = Object.assign(new EventEmitter(), {
    threadId: o.threadId ?? 42,
    query(arg: string | { sql: string; values?: unknown[] }, cb?: (err: Error | null, rows?: unknown) => void) {
      if (typeof arg === 'string' && cb) {
        state.initSql.push(arg);
        if (o.hang) return;
        const err = Object.entries(o.errs ?? {}).find(([k]) => arg.includes(k))?.[1];
        const rows = /CONNECTION_ID/.test(arg) ? [['8.0.35', o.connectionId ?? o.threadId ?? 42]] : {};
        queueMicrotask(() => (err ? cb(err) : cb(null, rows)));
        return;
      }
      const q = arg as { sql: string; values?: unknown[] };
      const fq = Object.assign(new EventEmitter(), { sql: q.sql, values: q.values }) as FakeQuery;
      state.queries.push(fq);
      return fq;
    },
    pause() { state.calls.push('pause'); },
    resume() { state.calls.push('resume'); },
    end(cb?: (err: Error | null) => void) { state.ended++; cb?.(null); },
    destroy() { state.destroyed++; state.calls.push('destroy'); },
    stream: { destroy() { state.calls.push('stream.destroy'); } },
  });
  const create = (cfg: ConnectionOptions) => { state.cfg = cfg; return conn as unknown as Connection; };
  return { create, state, conn };
}

const sqlErr = (errno: number, code: string, message = code) => Object.assign(new Error(message), { errno, code });
const field = (name: string, over: Record<string, unknown> = {}) => ({
  name, orgName: name, table: 't', orgTable: 't', db: 's', columnType: 3, flags: 0, ...over,
});
function recordingSink(stopAt = Infinity) {
  const seen = { columns: [] as DbResultColumn[][], rows: [] as unknown[][] };
  const sink: DbRowSink = {
    columns(cols) { seen.columns.push(cols); },
    row(values) { seen.rows.push(values); return seen.rows.length < stopAt; },
  };
  return { sink, seen };
}
const tick = () => new Promise((r) => setImmediate(r));
function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const init = { maxExecutionMs: 60000, readOnly: false };
/** The fake connection reports no serverStatus: both flags off. */
const NO_TX = { inTransaction: false, autocommit: false };

test('openMysqlSession config: buildMysqlConfig plus arrays, literal dates and numbers, utf8mb4, one statement', async () => {
  const { create, state } = fakeCore();
  const o = opts({ tls: 'verify' });
  await openMysqlSession(o, init, create);
  assert.deepEqual(state.cfg, {
    ...buildMysqlConfig(o),
    charset: 'utf8mb4',
    rowsAsArray: true,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    multipleStatements: false,
    // Pinned, not left to mysql2's defaults: a grid edit setting a cell to its stored value must
    // count the matched row (1), not the changed rows (0), or the changeset rolls back.
    // LOCAL_FILES off: a server can never make a session (an agent's included) read a local file.
    flags: ['FOUND_ROWS', '-LOCAL_FILES'],
  });
});

test('openMysqlSession config: LOAD DATA LOCAL is turned off for every session', async () => {
  for (const readOnly of [true, false]) {
    const { create, state } = fakeCore();
    await openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly }, create);
    const flags = (state.cfg as { flags?: string[] }).flags ?? [];
    assert.ok(flags.includes('-LOCAL_FILES'), `readOnly ${readOnly}`);
    assert.ok(flags.includes('FOUND_ROWS'));
  }
});

test('openMysqlSession sets max_execution_time from init, then reads version and CONNECTION_ID()', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly: false }, create);
  assert.equal(state.initSql[0], 'SET SESSION max_execution_time = 60000');
  assert.ok(!state.initSql.some((q) => /READ ONLY/.test(q)));
  assert.ok(state.initSql.some((q) => /CONNECTION_ID\(\)/.test(q)));
  assert.equal(s.serverVersion(), '8.0.35');
  assert.equal(s.threadId, 42);
  assert.equal(s.canKill, true);
  assert.equal(s.isOpen(), true);
  const t = fakeCore();
  await openMysqlSession(opts(), { maxExecutionMs: 1234, readOnly: false }, t.create);
  assert.equal(t.state.initSql[0], 'SET SESSION max_execution_time = 1234');
});

test('openMysqlSession readOnly: SET SESSION TRANSACTION READ ONLY', async () => {
  const { create, state } = fakeCore();
  await openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly: true }, create);
  assert.ok(state.initSql.includes('SET SESSION TRANSACTION READ ONLY'));
});

test('openMysqlSession ignores ER_UNKNOWN_SYSTEM_VARIABLE (MariaDB) on max_execution_time', async () => {
  const { create, state } = fakeCore({ errs: { max_execution_time: sqlErr(1193, 'ER_UNKNOWN_SYSTEM_VARIABLE') } });
  await openMysqlSession(opts(), init, create);
  assert.equal(state.destroyed, 0);
});

test('openMysqlSession: any other init error rejects, redacted, and destroys the connection', async () => {
  for (const [key, readOnly] of [['max_execution_time', false], ['READ ONLY', true], ['CONNECTION_ID', false]] as const) {
    const { create, state } = fakeCore({ errs: { [key]: sqlErr(1045, 'ER_ACCESS_DENIED_ERROR', 'denied for hunter2-pw') } });
    await assert.rejects(openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly }, create), (e: Error & { code?: string; errno?: number }) => {
      assert.equal(e.message, 'denied for ***');
      assert.equal(e.code, 'ER_ACCESS_DENIED_ERROR');
      assert.equal(e.errno, 1045);
      return true;
    });
    assert.equal(state.destroyed, 1, key);
  }
});

test('openMysqlSession: a stalled init rejects and destroys the connection', async () => {
  const { create, state } = fakeCore({ hang: true });
  await assert.rejects(openMysqlSession(opts({ connectTimeoutMs: 50 }), init, create));
  assert.equal(state.destroyed, 1);
});

test('openMysqlSession: connection error events never throw', async () => {
  const { create, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  assert.doesNotThrow(() => conn.emit('error', Object.assign(new Error('gone'), { fatal: true })));
  assert.equal(s.isOpen(), false);
});

test('run streams rows into the sink: columns, then values', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const { sink, seen } = recordingSink();
  const p = s.run('SELECT ?', [7], sink, async () => assert.fail('no kill'));
  const q = state.queries[0];
  assert.equal(q.sql, 'SELECT ?');
  assert.deepEqual(q.values, [7]);
  q.emit('fields', [field('a')]);
  q.emit('result', [1], 0);
  q.emit('result', [2], 0);
  q.emit('end');
  assert.deepEqual(await p, { kind: 'rows', stopped: false, tx: NO_TX });
  assert.deepEqual(seen.rows, [[1], [2]]);
  assert.equal(seen.columns.length, 1);
});

test('run with no params sends no values, so a literal ? is left alone', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run("SELECT '?'", [], recordingSink().sink, async () => {});
  assert.equal(state.queries[0].values, undefined);
  state.queries[0].emit('end');
  await p;
});

test('duplicate column names keep both values', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const { sink, seen } = recordingSink();
  const p = s.run('SELECT a.id, b.id FROM a JOIN b', [], sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', [field('id', { orgTable: 'a' }), field('id', { orgTable: 'b' })]);
  q.emit('result', [1, 2], 0);
  q.emit('end');
  await p;
  assert.deepEqual(seen.rows, [[1, 2]]);
  assert.deepEqual(seen.columns[0].map((c) => [c.name, c.table]), [['id', 'a'], ['id', 'b']]);
});

test('stop at the sink\'s false, then kill', async () => {
  const { create, state } = fakeCore({ threadId: 99 });
  const s = await openMysqlSession(opts(), init, create);
  const { sink, seen } = recordingSink(3);
  const killed = deferred();
  const killCalls: number[] = [];
  const p = s.run('SELECT * FROM big', [], sink, (id) => { killCalls.push(id); state.calls.push('kill'); return killed.promise; });
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  for (let i = 1; i <= 3; i++) q.emit('result', [i], 0);
  await tick();
  assert.deepEqual(killCalls, [99]);
  assert.deepEqual(state.calls, ['pause', 'kill']); // paused before the kill, not resumed until it lands
  q.emit('result', [4], 0);
  killed.resolve();
  await tick();
  assert.deepEqual(state.calls, ['pause', 'kill', 'resume']);
  q.emit('result', [5], 0);
  q.emit('error', sqlErr(1317, 'ER_QUERY_INTERRUPTED'));
  q.emit('end');
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
  assert.deepEqual(seen.rows, [[1], [2], [3]]);
  assert.equal(s.isOpen(), true);
});

test('a sink returning a pending Promise pauses the connection and resumes once it resolves', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const seen: unknown[][] = [];
  const gates = [deferred(), deferred()];
  const sink: DbRowSink = {
    columns() {},
    row(values) { seen.push(values); const g = gates[seen.length - 1]; return g ? g.promise.then(() => true) : true; },
  };
  const p = s.run('SELECT n FROM big', [], sink, async () => assert.fail('no kill'));
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  assert.deepEqual(state.calls, ['pause']);
  // Rows already parsed still arrive while paused: they wait their turn, in order.
  q.emit('result', [2], 0);
  q.emit('result', [3], 0);
  q.emit('end');
  await tick();
  assert.deepEqual(seen, [[1]]);
  gates[0].resolve();
  await tick();
  assert.deepEqual(seen, [[1], [2]]);
  gates[1].resolve();
  assert.deepEqual(await p, { kind: 'rows', stopped: false, tx: NO_TX });
  assert.deepEqual(seen, [[1], [2], [3]]);
  assert.deepEqual(state.calls, ['pause', 'resume', 'pause', 'resume']);
});

test('a pending sink that settles false stops the statement with a kill', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const gate = deferred();
  const seen: unknown[][] = [];
  const sink: DbRowSink = { columns() {}, row(v) { seen.push(v); return gate.promise.then(() => false); } };
  const kills: number[] = [];
  const p = s.run('SELECT n FROM big', [], sink, async (id) => { kills.push(id); });
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  q.emit('result', [2], 0);
  gate.resolve();
  await tick();
  await tick();
  assert.deepEqual(kills, [42]);
  q.emit('error', sqlErr(1317, 'ER_QUERY_INTERRUPTED'));
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
  assert.deepEqual(seen, [[1]], 'rows queued behind the stop are dropped');
});

test('a pending sink that rejects stops the statement and the run rejects with its error', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const disk = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const sink: DbRowSink = { columns() {}, row: () => Promise.reject(disk) };
  const p = s.run('SELECT n FROM big', [], sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  await tick();
  await tick();
  q.emit('error', sqlErr(1317, 'ER_QUERY_INTERRUPTED'));
  await assert.rejects(p, (e: Error) => e === disk);
});

test('a stop whose statement ends normally (no 1317) resolves stopped, and the next statement is not killed', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const killed = deferred();
  let kills = 0;
  let settled = false;
  const p = s.run('SELECT * FROM t LIMIT 501', [], recordingSink(1).sink, () => { kills++; return killed.promise; });
  p.then(() => { settled = true; });
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  q.emit('end'); // finished before the kill landed
  await tick();
  assert.equal(settled, false, 'must not resolve while the KILL is still in flight');
  killed.resolve();
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });

  const { sink, seen } = recordingSink();
  const p2 = s.run('SELECT 1', [], sink, () => { kills++; return Promise.resolve(); });
  const q2 = state.queries[1];
  q2.emit('fields', [field('1')]);
  q2.emit('result', [1], 0);
  q2.emit('end');
  assert.deepEqual(await p2, { kind: 'rows', stopped: false, tx: NO_TX });
  assert.deepEqual(seen.rows, [[1]]);
  assert.equal(kills, 1);
});

test('kill failure destroys the connection', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT * FROM big', [], recordingSink(1).sink, () => Promise.reject(new Error('kill failed')));
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null }); // no further event from the query needed
  assert.equal(state.destroyed, 1);
  assert.equal(s.isOpen(), false);
});

test('behind a proxy (CONNECTION_ID() differs from the handshake id) a stop destroys instead of killing', async () => {
  const { create, state } = fakeCore({ threadId: 5, connectionId: 777 });
  const s = await openMysqlSession(opts(), init, create);
  assert.equal(s.canKill, false);
  const p = s.run('SELECT * FROM big', [], recordingSink(1).sink, async () => assert.fail('must not KILL by a proxy id'));
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
  assert.equal(state.destroyed, 1);
  assert.equal(s.isOpen(), false);
});

test('a throwing sink stops the statement and the run rejects with its error', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  let kills = 0;
  const sink: DbRowSink = { columns() {}, row() { throw new Error('sink broke'); } };
  const p = s.run('SELECT * FROM big', [], sink, async () => { kills++; });
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  assert.doesNotThrow(() => q.emit('result', [1], 0));
  q.emit('error', sqlErr(1317, 'ER_QUERY_INTERRUPTED'));
  await assert.rejects(p, /sink broke/);
  assert.equal(kills, 1);
});

test('non-SELECT: a ResultSetHeader resolves ok with affectedRows and info', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const { sink, seen } = recordingSink();
  const p = s.run('UPDATE t SET a = 1', [], sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', undefined);
  q.emit('result', { affectedRows: 3, info: 'Rows matched: 3  Changed: 3  Warnings: 0', insertId: 0 });
  q.emit('end');
  assert.deepEqual(await p, { kind: 'ok', affectedRows: 3, info: 'Rows matched: 3  Changed: 3  Warnings: 0', tx: NO_TX });
  assert.equal(seen.columns.length, 0);
});

test('CALL: only the first result set reaches the sink', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const { sink, seen } = recordingSink();
  const p = s.run('CALL p()', [], sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', [field('a')]);
  q.emit('result', [1], 0);
  q.emit('fields', [field('b'), field('c')]);
  q.emit('result', [2, 3], 1);
  q.emit('fields', undefined);
  q.emit('result', { affectedRows: 0, info: '' }, 2);
  q.emit('end');
  assert.deepEqual(await p, { kind: 'rows', stopped: false, tx: NO_TX });
  assert.equal(seen.columns.length, 1);
  assert.deepEqual(seen.rows, [[1]]);
});

test('a server error with no stop rejects with it, redacted, code kept', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT nope', [], recordingSink().sink, async () => assert.fail('no kill'));
  const q = state.queries[0];
  q.emit('error', sqlErr(1054, 'ER_BAD_FIELD_ERROR', "Unknown column 'hunter2-pw'"));
  q.emit('end');
  await assert.rejects(p, (e: Error & { code?: string; errno?: number }) => {
    assert.equal(e.message, "Unknown column '***'");
    assert.equal(e.code, 'ER_BAD_FIELD_ERROR');
    assert.equal(e.errno, 1054);
    return true;
  });
  assert.equal(state.destroyed, 0);
});

// mysql2 delivers a fatal error under a streamed query only to the connection ('error', then
// 'end'); the query emitter never fires. These emit on the connection, as mysql2 does.
test('a fatal connection error mid-run rejects (redacted, fatal) and marks the session closed', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT 1', [], recordingSink().sink, async () => {});
  state.queries[0].emit('fields', [field('n')]);
  conn.emit('error', Object.assign(sqlErr(0, 'PROTOCOL_CONNECTION_LOST', 'lost hunter2-pw'), { fatal: true }));
  await assert.rejects(p, (e: Error & { fatal?: boolean; code?: string }) => {
    assert.equal(e.message, 'lost ***');
    assert.equal(e.code, 'PROTOCOL_CONNECTION_LOST');
    assert.equal(e.fatal, true);
    return true;
  });
  assert.equal(s.isOpen(), false);
  assert.equal(conn.listenerCount('error'), 1, 'the run removes its listeners');
  assert.equal(conn.listenerCount('end'), 1);
});

test('the connection ending mid-run rejects', async () => {
  const { create, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT SLEEP(30)', [], recordingSink().sink, async () => {});
  conn.emit('end');
  await assert.rejects(p, (e: Error & { fatal?: boolean }) => e.fatal === true);
  assert.equal(s.isOpen(), false);
});

test('destroy() or close() mid-run rejects the run in flight', async () => {
  for (const how of ['destroy', 'close'] as const) {
    const { create } = fakeCore();
    const s = await openMysqlSession(opts(), init, create);
    const p = s.run('SELECT SLEEP(30)', [], recordingSink().sink, async () => {});
    if (how === 'destroy') s.destroy(); else void s.close();
    await assert.rejects(p, (e: Error & { fatal?: boolean }) => e.fatal === true, how);
  }
});

test('destroy() drops the socket for real: mysql2\'s own destroy only half-closes it', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  s.destroy();
  // stream.end() alone keeps reading, so the server would run the statement to its end.
  assert.deepEqual(state.calls.filter((c) => /destroy/.test(c)), ['destroy', 'stream.destroy']);
  assert.equal(s.isOpen(), false);
});

test('close() that does not finish in time drops the socket, not just mysql2\'s half-close', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  (conn as unknown as { end: (cb?: (e: Error | null) => void) => void }).end = () => { state.ended++; }; // never answers
  await s.close();
  assert.deepEqual(state.calls.filter((c) => /destroy/.test(c)), ['destroy', 'stream.destroy']);
});

test('run() after close rejects at once without sending the statement', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  await s.close();
  await assert.rejects(s.run('SELECT 1', [], recordingSink().sink, async () => {}), /closed/);
  assert.equal(state.queries.length, 0);
});

test('a connection lost after a stop still resolves stopped', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT * FROM big', [], recordingSink(1).sink, () => new Promise(() => {}));
  state.queries[0].emit('fields', [field('n')]);
  state.queries[0].emit('result', [1], 0);
  conn.emit('error', Object.assign(sqlErr(0, 'PROTOCOL_CONNECTION_LOST'), { fatal: true }));
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
});

test('a stalled kill times out after the connect timeout: destroy, resolve stopped', async () => {
  const { create, state } = fakeCore();
  const s = await openMysqlSession(opts({ connectTimeoutMs: 50 }), init, create);
  const t0 = Date.now();
  const p = s.run('SELECT * FROM big', [], recordingSink(1).sink, () => new Promise(() => {}));
  state.queries[0].emit('fields', [field('n')]);
  state.queries[0].emit('result', [1], 0);
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(state.destroyed, 1);
  assert.equal(s.isOpen(), false);
});

test('openMysqlSession rejects a bad maxExecutionMs before connecting', async () => {
  for (const bad of [NaN, Infinity, 0, -1]) {
    const { create, state } = fakeCore();
    await assert.rejects(openMysqlSession(opts(), { maxExecutionMs: bad, readOnly: false }, create), /maxExecutionMs/);
    assert.equal(state.cfg, undefined, String(bad));
  }
});

test('close ends the connection; a stalled end falls back to destroy', async () => {
  const a = fakeCore();
  const s = await openMysqlSession(opts(), init, a.create);
  await s.close();
  assert.equal(a.state.ended, 1);
  assert.equal(s.isOpen(), false);
  const b = fakeCore();
  (b.conn as unknown as { end(): void }).end = () => {};
  const s2 = await openMysqlSession(opts(), init, b.create);
  const t0 = Date.now();
  await s2.close();
  assert.ok(Date.now() - t0 < 2500);
  assert.equal(b.state.destroyed, 1);
});

test('toResultColumn: type name, primary key flag, numeric, origin table, its alias and schema', () => {
  assert.deepEqual(toResultColumn(field('id', { table: 'a', orgTable: 'users', db: 'app', columnType: 3, flags: 2 | 1 }) as never), {
    name: 'id', type: 'LONG', schema: 'app', table: 'users', tableAlias: 'a', orgName: 'id', primaryKey: true, numeric: true,
  });
  const c = toResultColumn(field('x', { orgName: '', orgTable: '', db: '', columnType: 0xfd, flags: 0 }) as never);
  assert.deepEqual([c.type, c.primaryKey, c.numeric, c.table, c.schema], ['VAR_STRING', false, false, '', '']);
  for (const t of [0x01, 0x02, 0x03, 0x09, 0x08, 0x04, 0x05, 0x00, 0xf6, 0x0d]) {
    assert.equal(toResultColumn(field('n', { columnType: t }) as never).numeric, true, String(t));
  }
  for (const t of [0x0c, 0xf5, 0x10, 0xfc]) assert.equal(toResultColumn(field('n', { columnType: t }) as never).numeric, false, String(t));
});

test('mysqlDriver exposes openSession', () => {
  assert.equal(typeof mysqlDriver.openSession, 'function');
});

// ---- Transaction flags (Plan 7): MySQL's serverStatus after each statement. ----

const setStatus = (conn: EventEmitter, status: number) => { (conn as unknown as { serverStatus: number }).serverStatus = status; };

test('txFlags reads SERVER_STATUS_IN_TRANS and SERVER_STATUS_AUTOCOMMIT', () => {
  assert.deepEqual(txFlags(0x4003), { inTransaction: true, autocommit: true });
  assert.deepEqual(txFlags(0), { inTransaction: false, autocommit: false });
  assert.deepEqual(txFlags(0x0001), { inTransaction: true, autocommit: false });
  assert.deepEqual(txFlags(0x4002), { inTransaction: false, autocommit: true });
});

test('an ok outcome carries the flags the connection holds at the statement end', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  setStatus(conn, 0x0002);
  const p = s.run('BEGIN', [], recordingSink().sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', undefined);
  q.emit('result', { affectedRows: 0, info: '' });
  setStatus(conn, 0x4003);
  q.emit('end');
  setStatus(conn, 0x0002); // a later change is not this statement's
  assert.deepEqual(await p, { kind: 'ok', affectedRows: 0, info: '', tx: { inTransaction: true, autocommit: true } });
});

test('a rows outcome that ran to its end carries the flags held at the end', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT * FROM t', [], recordingSink().sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', [field('a')]);
  q.emit('result', [1], 0);
  setStatus(conn, 0x0023);
  q.emit('end');
  assert.deepEqual(await p, { kind: 'rows', stopped: false, tx: { inTransaction: true, autocommit: true } });
});

test('a stopped run reports no flags, even when the statement ends normally', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  const p = s.run('SELECT * FROM big', [], recordingSink(1).sink, async () => {});
  const q = state.queries[0];
  q.emit('fields', [field('n')]);
  q.emit('result', [1], 0);
  await tick();
  setStatus(conn, 0x0003);
  q.emit('end');
  assert.deepEqual(await p, { kind: 'rows', stopped: true, tx: null });
});

test('probeTx sends DO 0 and reads the flags after it', async () => {
  const { create, state, conn } = fakeCore();
  const s = await openMysqlSession(opts(), init, create);
  setStatus(conn, 0x0001);
  const before = state.initSql.length;
  assert.deepEqual(await s.probeTx(), { inTransaction: true, autocommit: false });
  assert.deepEqual(state.initSql.slice(before), ['DO 0']);
});

test('probeTx rejects, redacted, when DO 0 fails, and rejects at once when the session is closed', async () => {
  const { create, state } = fakeCore({ errs: { 'DO 0': sqlErr(2013, 'PROTOCOL_CONNECTION_LOST', 'lost hunter2-pw') } });
  const s = await openMysqlSession(opts(), init, create);
  await assert.rejects(s.probeTx(), (e: Error & { code?: string }) => {
    assert.equal(e.message, 'lost ***');
    assert.equal(e.code, 'PROTOCOL_CONNECTION_LOST');
    return true;
  });
  await s.close();
  const before = state.initSql.length;
  await assert.rejects(s.probeTx(), /closed/);
  assert.equal(state.initSql.length, before);
});

test('autocommit false: SET autocommit = 0 after max_execution_time and before READ ONLY', async () => {
  const { create, state } = fakeCore();
  await openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly: true, autocommit: false }, create);
  assert.deepEqual(state.initSql.slice(0, 3), [
    'SET SESSION max_execution_time = 60000', 'SET autocommit = 0', 'SET SESSION TRANSACTION READ ONLY',
  ]);
  for (const autocommit of [true, undefined]) {
    const t = fakeCore();
    await openMysqlSession(opts(), { maxExecutionMs: 60000, readOnly: false, autocommit }, t.create);
    assert.ok(!t.state.initSql.some((q) => /autocommit/.test(q)), String(autocommit));
  }
});

test('onGone fires once when the connection ends', async () => {
  const { create, conn } = fakeCore();
  let gone = 0;
  const s = await openMysqlSession(opts(), { ...init, onGone: () => { gone++; } }, create);
  conn.emit('end');
  conn.emit('end');
  assert.equal(gone, 1);
  assert.equal(s.isOpen(), false);
});

test('onGone fires once on a fatal connection error, never on a non-fatal one', async () => {
  const { create, conn } = fakeCore();
  let gone = 0;
  await openMysqlSession(opts(), { ...init, onGone: () => { gone++; } }, create);
  conn.emit('error', new Error('not fatal'));
  assert.equal(gone, 0);
  conn.emit('error', Object.assign(new Error('gone'), { fatal: true }));
  conn.emit('end');
  assert.equal(gone, 1);
});

test('onGone fires once when the connection dies under a run', async () => {
  const { create, state, conn } = fakeCore();
  let gone = 0;
  const s = await openMysqlSession(opts(), { ...init, onGone: () => { gone++; } }, create);
  const p = s.run('SELECT 1', [], recordingSink().sink, async () => {});
  state.queries[0].emit('error', Object.assign(sqlErr(0, 'PROTOCOL_CONNECTION_LOST'), { fatal: true }));
  conn.emit('end');
  await assert.rejects(p);
  assert.equal(gone, 1);
});

test('onGone never fires after close() or destroy()', async () => {
  for (const how of ['close', 'destroy'] as const) {
    const { create, conn } = fakeCore();
    let gone = 0;
    const s = await openMysqlSession(opts(), { ...init, onGone: () => { gone++; } }, create);
    if (how === 'close') await s.close();
    else s.destroy();
    conn.emit('error', Object.assign(new Error('gone'), { fatal: true }));
    conn.emit('end');
    assert.equal(gone, 0, how);
  }
});

test('onGone does not fire for a connection lost during init (the open rejects instead)', async () => {
  const { create, conn } = fakeCore({ hang: true });
  let gone = 0;
  const p = openMysqlSession(opts({ connectTimeoutMs: 50 }), { ...init, onGone: () => { gone++; } }, create);
  conn.emit('end');
  await assert.rejects(p);
  assert.equal(gone, 0);
});
