import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, type Duplex } from 'node:stream';
import type { DbTab } from '@argus/shared';
import type {
  DbConnection, DbConnectOptions, DbDriver, DbPool, DbSession, DbSessionInit, DbSshTarget,
} from '../drivers/types.js';
import type { DbTabStore } from '../../../persistence/DbTabStore.js';
import type { DbTxMarkerStore } from '../../../persistence/DbTxMarkerStore.js';
import type { DbConsoleStore } from '../../../persistence/DbConsoleStore.js';
import { createDbWiring } from '../dbWiring.js';
import type { TunnelLease } from './TunnelManager.js';
import type { SshTunnel, SshTunnelConfig } from './SshTunnel.js';
import { withTunnel } from './withTunnel.js';

const ssh: DbSshTarget = {
  dataSourceId: 'ds1', shareKey: 'ds1|bastion', host: 'bastion', port: 22, user: 'u',
  hostKeyFingerprint: 'SHA256:a', loadKey: async () => 'K', passphrase: null,
};
const direct: DbConnectOptions = { host: 'db.rds.amazonaws.com', port: 3307, user: 'u', password: null, tls: 'verify', connectTimeoutMs: 1234 };
const viaSsh: DbConnectOptions = { ...direct, ssh };
const init: DbSessionInit = { maxExecutionMs: 1000, readOnly: false };

/** A tunnel manager whose leases count releases and hand out tagged streams. */
function fakeTunnels() {
  const acquired: Array<{ target: DbSshTarget; timeoutMs: number }> = [];
  const streams: Array<{ host: string; port: number; s: Duplex }> = [];
  let released = 0;
  const tunnels = {
    acquire: async (target: DbSshTarget, timeoutMs: number): Promise<TunnelLease> => {
      acquired.push({ target, timeoutMs });
      return {
        stream: (host, port) => { const s = new PassThrough(); streams.push({ host, port, s }); return s; },
        release: () => { released++; },
      };
    },
  };
  return { tunnels, acquired, streams, released: () => released };
}

function fakeBase(o: { reject?: Error } = {}) {
  const seen: DbConnectOptions[] = [];
  const counts = { poolClose: 0, sessionClose: 0, sessionDestroy: 0, connClose: 0, connDestroy: 0 };
  const pool: DbPool = {
    query: async <T>() => [] as T[],
    serverVersion: () => '8.0-pool',
    close: async () => { counts.poolClose++; },
  };
  const session: DbSession = {
    threadId: 9, canKill: true,
    serverVersion: () => '8.0-session',
    isOpen: () => true,
    probeTx: async () => ({ inTransaction: false, autocommit: true }),
    run: async () => ({ kind: 'ok', affectedRows: 1, info: '', tx: { inTransaction: false, autocommit: true } }),
    close: async () => { counts.sessionClose++; },
    destroy: () => { counts.sessionDestroy++; },
  };
  const conn: DbConnection = {
    query: async () => 'rows',
    serverVersion: () => '8.0-conn',
    close: async () => { counts.connClose++; },
    destroy: () => { counts.connDestroy++; },
  };
  const fail = async () => { if (o.reject) throw o.reject; };
  const base: DbDriver = {
    connect: async (opts) => { seen.push(opts); await fail(); return conn; },
    openPool: async (opts) => { seen.push(opts); await fail(); return pool; },
    openSession: async (opts) => { seen.push(opts); await fail(); return session; },
  };
  return { base, seen, counts };
}

test('withTunnel keeps host and passes a stream', async () => {
  const t = fakeTunnels();
  const b = fakeBase();
  const d = withTunnel(b.base, t.tunnels);
  const pool = await d.openPool(viaSsh);
  const session = await d.openSession(viaSsh, init);
  const conn = await d.connect(viaSsh);
  assert.equal(b.seen.length, 3);
  for (const o of b.seen) {
    assert.equal(o.host, 'db.rds.amazonaws.com', 'the real DB host, never 127.0.0.1');
    assert.equal(o.port, 3307);
    assert.equal(o.tls, 'verify');
    assert.equal(typeof o.stream, 'function');
    const s = o.stream!();
    assert.equal(s, t.streams.at(-1)!.s, "the lease's stream");
    assert.deepEqual([t.streams.at(-1)!.host, t.streams.at(-1)!.port], ['db.rds.amazonaws.com', 3307]);
  }
  assert.deepEqual(t.acquired.map((a) => a.timeoutMs), [1234, 1234, 1234]);
  assert.ok(t.acquired.every((a) => a.target === ssh));
  // The wrappers still answer like the base.
  assert.equal(pool.serverVersion(), '8.0-pool');
  assert.equal(session.serverVersion(), '8.0-session');
  assert.equal(session.threadId, 9);
  assert.equal(session.canKill, true);
  assert.equal(session.isOpen(), true);
  assert.equal(conn.serverVersion(), '8.0-conn');
  assert.equal(await conn.query('x'), 'rows');
});

test('no ssh → base called with the same object', async () => {
  const t = fakeTunnels();
  const b = fakeBase();
  const d = withTunnel(b.base, t.tunnels);
  const pool = await d.openPool(direct);
  await d.openSession(direct, init);
  await d.connect(direct);
  assert.equal(b.seen.length, 3);
  for (const o of b.seen) assert.equal(o, direct);
  assert.equal(t.acquired.length, 0);
  await pool.close();
  assert.equal(t.released(), 0);
});

test('withTunnel wraps only what the base has (G12)', () => {
  const b = fakeBase();
  const picked: Pick<DbDriver, 'openPool' | 'openSession'> = { openPool: b.base.openPool, openSession: b.base.openSession };
  const d = withTunnel(picked, fakeTunnels().tunnels);
  assert.equal(typeof d.openPool, 'function');
  assert.equal(typeof d.openSession, 'function');
  assert.equal('connect' in d, false);
});

test('release on close', async () => {
  const cases: Array<[string, (d: DbDriver) => Promise<() => Promise<void> | void>]> = [
    ['pool.close', async (d) => { const p = await d.openPool(viaSsh); return () => p.close(); }],
    ['session.close', async (d) => { const s = await d.openSession(viaSsh, init); return () => s.close(); }],
    ['session.destroy', async (d) => { const s = await d.openSession(viaSsh, init); return () => s.destroy(); }],
    ['connection.close', async (d) => { const c = await d.connect(viaSsh); return () => c.close(); }],
    ['connection.destroy', async (d) => { const c = await d.connect(viaSsh); return () => c.destroy!(); }],
  ];
  for (const [name, open] of cases) {
    const t = fakeTunnels();
    const b = fakeBase();
    const close = await open(withTunnel(b.base, t.tunnels));
    assert.equal(t.released(), 0, `${name}: held while open`);
    await close();
    await close();
    assert.equal(t.released(), 1, `${name}: released exactly once`);
  }
  // Closing a session then destroying it (a failed close path) still releases once.
  const t = fakeTunnels();
  const b = fakeBase();
  const s = await withTunnel(b.base, t.tunnels).openSession(viaSsh, init);
  await s.close();
  s.destroy();
  assert.equal(t.released(), 1);
  assert.deepEqual([b.counts.sessionClose, b.counts.sessionDestroy], [1, 1], 'the base still sees both calls');
});

test('release when the base rejects', async () => {
  for (const call of [
    (d: DbDriver) => d.openPool(viaSsh),
    (d: DbDriver) => d.openSession(viaSsh, init),
    (d: DbDriver) => d.connect(viaSsh),
  ]) {
    const t = fakeTunnels();
    const b = fakeBase({ reject: new Error('Access denied') });
    await assert.rejects(call(withTunnel(b.base, t.tunnels)), /Access denied/);
    assert.equal(t.released(), 1);
  }
});

test('a tunnel that cannot open rejects before the base is called', async () => {
  const b = fakeBase();
  const d = withTunnel(b.base, { acquire: async () => { throw new Error('SSH down'); } });
  await assert.rejects(d.openPool(viaSsh), /SSH down/);
  assert.equal(b.seen.length, 0);
});

test('the kill path is tunneled (through the wiring\'s own TunnelManager)', async () => {
  const b = fakeBase();
  const queries: string[] = [];
  b.base.openPool = async (opts) => {
    b.seen.push(opts);
    return { query: async <T>(sql: string) => { queries.push(sql); return [] as T[]; }, serverVersion: () => '8.0', close: async () => {} };
  };
  const opened: SshTunnelConfig[] = [];
  let tunnelCloses = 0;
  const openTunnel = (cfg: SshTunnelConfig): SshTunnel => {
    opened.push(cfg);
    return {
      connect: async () => ({ reachedMs: 1, authMs: 2 }),
      stream: (): Duplex => new PassThrough(),
      close: async () => { tunnelCloses++; },
    } as unknown as SshTunnel;
  };
  let saved: DbTab[] = [];
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    // The base driver: the wiring wraps it itself (G1).
    driver: { openPool: b.base.openPool, openSession: b.base.openSession },
    openTunnel,
    resolve: (id) => (id === 'ds1' ? viaSsh : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (tabs: DbTab[]) => { saved = tabs; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });
  // The console's kill, as ConsoleService calls it: over connections.use → the metadata pool.
  const deps = (w.consoles as unknown as { deps: { kill: (id: string, t: number, mayOpen: boolean) => Promise<void> } }).deps;
  await deps.kill('ds1', 42, true);
  assert.deepEqual(queries, ['KILL QUERY ?']);
  assert.equal(b.seen.length, 1);
  assert.equal(typeof b.seen[0].stream, 'function', 'the kill pool reaches the base with a stream');
  assert.equal(b.seen[0].host, 'db.rds.amazonaws.com');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].host, 'bastion');
  await w.closeAll();
  assert.equal(tunnelCloses, 1, 'closeAll ends the tunnel last');
});
