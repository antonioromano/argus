import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, type Duplex } from 'node:stream';
import type { DbSshTarget } from '../drivers/types.js';
import { TUNNEL_IDLE_MS } from '../limits.js';
import { SshTunnelError, sshCopy } from './errors.js';
import type { SshTunnel, SshTunnelConfig } from './SshTunnel.js';
import { TunnelManager } from './TunnelManager.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

function target(over: Partial<DbSshTarget> = {}): DbSshTarget {
  return {
    dataSourceId: 'ds1', shareKey: 'ds1|bastion|22|u|file|/k|SHA256:a', host: 'bastion', port: 22, user: 'u',
    hostKeyFingerprint: 'SHA256:a', loadKey: async () => 'PRIVATE', passphrase: null, ...over,
  };
}

interface FakeTunnel {
  cfg: SshTunnelConfig;
  closes: number;
  streams: Array<[string, number]>;
  lose: (e?: SshTunnelError) => void;
  /** Settle a connect the test holds (`holdConnect`). */
  finishConnect: (err?: Error) => void;
}

/** An `open` that hands out fake tunnels; `holdConnect` keeps connect() pending until finishConnect. */
function fakeOpen(o: { holdConnect?: boolean; failConnect?: () => Error | null; closeAbortsConnect?: boolean } = {}) {
  const made: FakeTunnel[] = [];
  const open = (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void): SshTunnel => {
    let settle!: (err?: Error) => void;
    const connected = new Promise<void>((resolve, reject) => { settle = (err) => (err ? reject(err) : resolve()); });
    connected.catch(() => {});
    const fake: FakeTunnel = {
      cfg, closes: 0, streams: [],
      lose: (e = new SshTunnelError('SSH_LOST', sshCopy.lost(cfg.host, cfg.port))) => onLost(e),
      finishConnect: (err) => settle(err),
    };
    made.push(fake);
    const failure = o.failConnect?.() ?? null;
    if (!o.holdConnect) settle(failure ?? undefined);
    const tunnel = {
      connect: async () => { await connected; return { reachedMs: 1, authMs: 2 }; },
      stream: (h: string, p: number): Duplex => { fake.streams.push([h, p]); return new PassThrough(); },
      close: async () => {
        fake.closes++;
        if (o.closeAbortsConnect !== false) settle(new SshTunnelError('SSH_CLOSED', sshCopy.closed()));
      },
    };
    return tunnel as unknown as SshTunnel;
  };
  return { open, made };
}

test('TUNNEL_IDLE_MS is 30 s (G18)', () => {
  assert.equal(TUNNEL_IDLE_MS, 30000);
});

test('unknown host key never opens', async () => {
  const f = fakeOpen();
  let loaded = 0;
  const tm = new TunnelManager({ open: f.open });
  await assert.rejects(
    tm.acquire(target({ hostKeyFingerprint: null, loadKey: async () => { loaded++; return 'K'; } }), 1000),
    (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_HOST_KEY_UNKNOWN',
  );
  assert.equal(f.made.length, 0);
  assert.equal(loaded, 0, 'the key is not even read');
});

test('acquire opens with the target, the key and the timeout, and streams through it', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open });
  const lease = await tm.acquire(target({ passphrase: 'pp' }), 4321);
  assert.deepEqual(f.made[0].cfg, {
    host: 'bastion', port: 22, user: 'u', privateKey: 'PRIVATE', passphrase: 'pp', expectedFingerprint: 'SHA256:a', timeoutMs: 4321,
  });
  lease.stream('db.internal', 3306);
  assert.deepEqual(f.made[0].streams, [['db.internal', 3306]]);
  await tm.closeAll();
});

test('concurrent acquires share one tunnel', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open });
  const leases = await Promise.all([tm.acquire(target(), 1000), tm.acquire(target(), 1000), tm.acquire(target(), 1000)]);
  assert.equal(leases.length, 3);
  assert.equal(f.made.length, 1);
  await tm.closeAll();
});

test('last release closes the tunnel after the idle delay (G18)', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open, idleMs: 30 });
  const [a, b, c] = await Promise.all([tm.acquire(target(), 1000), tm.acquire(target(), 1000), tm.acquire(target(), 1000)]);
  a.release();
  b.release();
  b.release(); // a double release counts once
  await sleep(50);
  assert.equal(f.made[0].closes, 0, 'one lease is still held');
  c.release();
  assert.equal(f.made[0].closes, 0, 'not right after the last release');
  await sleep(60);
  assert.equal(f.made[0].closes, 1);
  // The entry is gone: the next acquire opens a new tunnel.
  const d = await tm.acquire(target(), 1000);
  assert.equal(f.made.length, 2);
  d.release();
  await tm.closeAll();
});

test('an acquire inside the idle delay reuses the tunnel', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open, idleMs: 30 });
  (await tm.acquire(target(), 1000)).release();
  await sleep(10);
  const again = await tm.acquire(target(), 1000);
  await sleep(60);
  assert.equal(f.made.length, 1);
  assert.equal(f.made[0].closes, 0, 'the idle close was cancelled');
  again.release();
  await sleep(60);
  assert.equal(f.made[0].closes, 1);
});

test('closeFor and closeAll are immediate', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open, idleMs: 60000 });
  (await tm.acquire(target(), 1000)).release();
  (await tm.acquire(target({ dataSourceId: 'ds2', shareKey: 'ds2|x' }), 1000)).release();
  await tm.closeFor('ds1');
  assert.equal(f.made[0].closes, 1);
  assert.equal(f.made[1].closes, 0, 'another source is left alone');
  await tm.closeAll();
  assert.equal(f.made[1].closes, 1);
  // A held lease released after the close does not touch anything new.
  const held = await tm.acquire(target(), 1000);
  await tm.closeFor('ds1');
  const fresh = await tm.acquire(target(), 1000);
  held.release();
  held.release();
  await tick();
  assert.equal(f.made[3].closes, 0, "a stale lease can't close the new tunnel");
  fresh.release();
  await tm.closeAll();
});

test('detach forgets the source at once; its tunnels stay open until the detached close', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open, idleMs: 60000 });
  const old = await tm.acquire(target(), 1000);
  (await tm.acquire(target({ dataSourceId: 'ds2', shareKey: 'ds2|x' }), 1000)).release();
  const detached = tm.detach('ds1');
  const fresh = await tm.acquire(target(), 1000);
  assert.equal(f.made.length, 3, 'an acquire after detach dials a fresh tunnel');
  assert.equal(f.made[0].closes, 0, 'the detached tunnel stays open for its holders');
  old.stream('db.internal', 3306);
  assert.deepEqual(f.made[0].streams, [['db.internal', 3306]]);
  await detached.close();
  assert.equal(f.made[0].closes, 1);
  assert.equal(f.made[1].closes, 0, 'another source is left alone');
  assert.equal(f.made[2].closes, 0, 'the fresh tunnel is left alone');
  old.release();
  await tick();
  assert.equal(f.made[2].closes, 0, "a detached lease can't close the fresh tunnel");
  fresh.release();
  await tm.closeAll();
});

test('detach during connect rejects the waiting acquires and the detached close ends the tunnel', async () => {
  const f = fakeOpen({ holdConnect: true });
  const tm = new TunnelManager({ open: f.open });
  const pending = tm.acquire(target(), 1000);
  await tick();
  const detached = tm.detach('ds1');
  await assert.rejects(pending, (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_CLOSED');
  await detached.close();
  assert.ok(f.made[0].closes >= 1);
  assert.equal(await tm.detach('nobody').close(), undefined, 'detaching nothing is a no-op');
});

test('a different shareKey opens a second tunnel', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open });
  await tm.acquire(target(), 1000);
  await tm.acquire(target({ shareKey: 'ds1|other-bastion' }), 1000);
  assert.equal(f.made.length, 2);
  await tm.closeAll();
  assert.deepEqual(f.made.map((t) => t.closes), [1, 1]);
});

test('closeFor during connect ends the late tunnel', async () => {
  const f = fakeOpen({ holdConnect: true });
  const tm = new TunnelManager({ open: f.open });
  const pending = [tm.acquire(target(), 1000), tm.acquire(target(), 1000)];
  await tick();
  assert.equal(f.made.length, 1);
  await tm.closeFor('ds1');
  for (const p of pending) {
    await assert.rejects(p, (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_CLOSED');
  }
  assert.ok(f.made[0].closes >= 1);
});

test('closeFor while the key is still loading never opens a tunnel', async () => {
  const f = fakeOpen();
  let giveKey!: (k: string) => void;
  const tm = new TunnelManager({ open: f.open });
  const p = tm.acquire(target({ loadKey: () => new Promise((r) => { giveKey = r; }) }), 1000);
  await tick();
  await tm.closeFor('ds1');
  await assert.rejects(p, (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_CLOSED');
  giveKey('K');
  await tick();
  assert.equal(f.made.length, 0);
});

test('a connect that succeeds after closeFor is closed, not cached', async () => {
  // A tunnel whose close does not abort its connect: it connects anyway, late.
  const f = fakeOpen({ holdConnect: true, closeAbortsConnect: false });
  const tm = new TunnelManager({ open: f.open });
  const p = tm.acquire(target(), 1000);
  await tick();
  const late = f.made[0];
  await tm.closeFor('ds1');
  await assert.rejects(p, (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_CLOSED');
  assert.equal(late.closes, 1);
  late.finishConnect();
  await tick();
  await tick();
  assert.equal(late.closes, 2, 'the late tunnel is closed again when its connect lands');
  // And it was never cached.
  const next = tm.acquire(target(), 1000);
  await tick();
  assert.equal(f.made.length, 2);
  f.made[1].finishConnect();
  await next;
  await tm.closeAll();
});

test('a failed connect is not cached', async () => {
  let fail = true;
  const f = fakeOpen({ failConnect: () => (fail ? new SshTunnelError('SSH_AUTH', sshCopy.auth('u')) : null) });
  const tm = new TunnelManager({ open: f.open });
  await assert.rejects(tm.acquire(target(), 1000), (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_AUTH');
  assert.equal(f.made[0].closes, 1, 'the failed tunnel is closed, so nothing redials');
  fail = false;
  await tm.acquire(target(), 1000);
  assert.equal(f.made.length, 2);
  await tm.closeAll();
});

test('onLost fires once and the next acquire opens a new tunnel', async () => {
  const f = fakeOpen();
  const lost: string[] = [];
  const tm = new TunnelManager({ open: f.open, onLost: (id) => lost.push(id) });
  const lease = await tm.acquire(target(), 1000);
  f.made[0].lose();
  f.made[0].lose();
  assert.deepEqual(lost, ['ds1']);
  await tm.acquire(target(), 1000);
  assert.equal(f.made.length, 2);
  // The old lease releasing does not arm anything on the new tunnel.
  lease.release();
  await tm.closeAll();
});

test('loadKey failure rejects SSH_KEY', async () => {
  const f = fakeOpen();
  const tm = new TunnelManager({ open: f.open });
  await assert.rejects(
    tm.acquire(target({ loadKey: async () => { throw new Error('Keychain locked'); } }), 1000),
    (e: unknown) => e instanceof SshTunnelError && e.code === 'SSH_KEY' && /Keychain locked/.test(e.message),
  );
  // An SshTunnelError from the loader passes through unchanged.
  const own = new SshTunnelError('SSH_KEY', sshCopy.keyRead('/k', 'permission denied'));
  await assert.rejects(tm.acquire(target({ loadKey: async () => { throw own; } }), 1000), (e: unknown) => e === own);
  assert.equal(f.made.length, 0);
  // Not cached either.
  await tm.acquire(target(), 1000);
  assert.equal(f.made.length, 1);
  await tm.closeAll();
});
