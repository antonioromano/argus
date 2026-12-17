import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DataSource, TestConnectionResult } from '@argus/shared';
import { mysqlDriver } from '../drivers/mysql.js';
import type { DbConnectOptions, DbRowSink, DbSession } from '../drivers/types.js';
import { connectOptionsFor, sshTargetFor } from '../connectOptions.js';
import { testConnection } from '../testConnection.js';
import { SshTunnel } from './SshTunnel.js';
import { TunnelManager } from './TunnelManager.js';
import { withTunnel } from './withTunnel.js';
import { hostKeyFingerprint } from './sshIdentity.js';

/**
 * Opt-in: a real sshd in Docker forwarding to a MySQL 8 container. `scripts/ssh-it.sh up` starts
 * it and prints the four variables; without all four, every test skips.
 *   ARGUS_TEST_SSH         127.0.0.1:2222
 *   ARGUS_TEST_SSH_USER    argus
 *   ARGUS_TEST_SSH_KEY     path of the private key
 *   ARGUS_TEST_SSH_DB_URL  mysql://root:<pw>@argus-sdd-mysql8:3306 (the DB as the bastion sees it)
 */
const sshAddr = process.env.ARGUS_TEST_SSH;
const sshUser = process.env.ARGUS_TEST_SSH_USER;
const keyPath = process.env.ARGUS_TEST_SSH_KEY;
const dbUrl = process.env.ARGUS_TEST_SSH_DB_URL;
const skip = !(sshAddr && sshUser && keyPath && dbUrl);
/** Each test's own bound; closes run in `finally` so the runner always exits. */
const timeout = 30000;

const execFileP = promisify(execFile);

/** A data source reaching the DB through the bastion, TLS `encrypt` (MySQL 8.4's self-signed cert). */
function dataSource(over: { dbHost?: string; fingerprint?: string } = {}): { ds: DataSource; password: string | null } {
  const [sshHost, sshPort] = sshAddr!.split(/:(?=\d+$)/);
  const u = new URL(dbUrl!);
  const ds: DataSource = {
    id: 'ssh-it', name: 'ssh-it', engine: 'mysql',
    host: over.dbHost ?? u.hostname, port: Number(u.port || 3306),
    user: decodeURIComponent(u.username), database: u.pathname.slice(1) || undefined,
    color: 'none', readOnly: false,
    ssh: {
      host: sshHost, port: Number(sshPort || 22), user: sshUser!,
      keySource: 'file', keyPath: keyPath!, hostKeyFingerprint: over.fingerprint,
    },
    // A non-loopback DB host with TLS off can't do caching_sha2 full auth.
    options: { tls: 'encrypt', connectTimeoutMs: 10000 },
  };
  return { ds, password: decodeURIComponent(u.password) || null };
}

/** The bastion's host-key fingerprint, as Test connection reports it on first contact. */
let trusted: Promise<string> | null = null;
function trustedFingerprint(): Promise<string> {
  trusted ??= (async () => {
    const { ds, password } = dataSource();
    const r = await testConnection(ds, { password }, mysqlDriver);
    assert.equal(r.hostKey?.status, 'unknown', JSON.stringify(r));
    return r.hostKey!.fingerprint;
  })();
  return trusted;
}

/** Fingerprints of every host key the bastion offers, read by OpenSSH's own ssh-keyscan. */
async function keyscanFingerprints(): Promise<string[]> {
  const [host, port] = sshAddr!.split(/:(?=\d+$)/);
  const { stdout } = await execFileP('ssh-keyscan', ['-T', '5', '-p', port || '22', host], { timeout: 10000 });
  return stdout.split('\n').filter((l) => l && !l.startsWith('#'))
    .map((l) => hostKeyFingerprint(Buffer.from(l.trim().split(/\s+/)[2], 'base64')));
}

const rowsSink = (rows: unknown[][]): DbRowSink => ({ columns() {}, row(v) { rows.push(v); return true; } });
const stepIds = (r: TestConnectionResult) => r.steps.map((s) => `${s.id}:${s.ok ? 'ok' : 'x'}`);

/** Through the real SshTunnel; counts how many tunnels the manager opens. */
function countingManager(): { tunnels: TunnelManager; opens: () => number } {
  let n = 0;
  const tunnels = new TunnelManager({
    open: (cfg, onLost) => {
      n++;
      return new SshTunnel(cfg, { onLost });
    },
  });
  return { tunnels, opens: () => n };
}

async function tunneledOptions(): Promise<DbConnectOptions> {
  const { ds, password } = dataSource({ fingerprint: await trustedFingerprint() });
  return { ...connectOptionsFor(ds, password), ssh: sshTargetFor(ds, { sshPassphrase: null, argusKey: () => null }) };
}

test('ssh integration: testConnection through the bastion', { skip, timeout }, async () => {
  const { ds, password } = dataSource();
  const first = await testConnection(ds, { password }, mysqlDriver);
  assert.equal(first.ok, false);
  assert.deepEqual(stepIds(first), ['ssh:x']);
  assert.equal(first.hostKey?.status, 'unknown', JSON.stringify(first));
  const fingerprint = first.hostKey!.fingerprint;
  assert.ok((await keyscanFingerprints()).includes(fingerprint), 'the fingerprint is one of the bastion\'s host keys');

  const second = await testConnection(dataSource({ fingerprint }).ds, { password }, mysqlDriver);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(stepIds(second), ['ssh:ok', 'sshAuth:ok', 'connect:ok', 'login:ok', 'query:ok']);
  assert.ok(second.serverVersion, 'serverVersion');
  assert.equal(second.hostKey, undefined);
});

test('ssh integration: pool, session and kill through one tunnel', { skip, timeout }, async () => {
  const { tunnels, opens } = countingManager();
  const driver = withTunnel(mysqlDriver, tunnels);
  const opts = await tunneledOptions();
  const pool = await driver.openPool(opts);
  let session: DbSession | null = null;
  try {
    session = await driver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    assert.equal(opens(), 1, 'the pool and the session share one tunnel');
    assert.equal(session.canKill, true);
    const s = session;
    const kill = async (threadId: number) => { await pool.query(`KILL QUERY ${Number(threadId)}`, [], 5000); };

    // SELECT SLEEP(30) on the session is stopped by KILL QUERY sent through the pool.
    const t0 = Date.now();
    const slept: unknown[][] = [];
    const sleeping = s.run('SELECT SLEEP(30)', [], rowsSink(slept), kill);
    setTimeout(() => { void kill(s.threadId).catch(() => {}); }, 300);
    const [outcome] = await Promise.allSettled([sleeping]);
    assert.ok(Date.now() - t0 < 5000, `kill took ${Date.now() - t0} ms`);
    // Interrupted, not failed for another reason: SLEEP returns 1 when killed, or the server
    // reports ER_QUERY_INTERRUPTED (1317).
    if (outcome.status === 'fulfilled') {
      assert.deepEqual(slept, [['1']], 'SLEEP returns 1 when interrupted');
    } else {
      assert.equal((outcome.reason as { errno?: number }).errno, 1317, String(outcome.reason));
    }
    const after1: unknown[][] = [];
    await s.run('SELECT 2', [], rowsSink(after1), kill);
    assert.deepEqual(after1, [['2']], 'the session stays usable');

    // G18: a session opened within TUNNEL_IDLE_MS of the last one closing reuses the tunnel.
    await s.close();
    await pool.close();
    session = await driver.openSession(opts, { maxExecutionMs: 60000, readOnly: false });
    const again: unknown[][] = [];
    await session.run('SELECT 3', [], rowsSink(again), kill);
    assert.deepEqual(again, [['3']]);
    assert.equal(opens(), 1, 'reopened within the idle window: same tunnel');
  } finally {
    await session?.close();
    await pool.close();
    await tunnels.closeAll();
  }
});

test('ssh integration: TLS encrypt through the bastion', { skip, timeout }, async () => {
  const { tunnels } = countingManager();
  const driver = withTunnel(mysqlDriver, tunnels);
  const session = await driver.openSession(await tunneledOptions(), { maxExecutionMs: 60000, readOnly: true });
  try {
    const rows: unknown[][] = [];
    await session.run("SHOW STATUS LIKE 'Ssl_cipher'", [], rowsSink(rows), async () => {});
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0][0], 'Ssl_cipher');
    assert.ok(typeof rows[0][1] === 'string' && rows[0][1].length > 0, `Ssl_cipher is ${JSON.stringify(rows[0][1])}`);
  } finally {
    await session.close();
    await tunnels.closeAll();
  }
});

test('ssh integration: DB unreachable from the bastion', { skip, timeout }, async () => {
  const { ds, password } = dataSource({ dbHost: 'argus-sdd-nope', fingerprint: await trustedFingerprint() });
  const r = await testConnection(ds, { password }, mysqlDriver);
  assert.equal(r.ok, false);
  assert.deepEqual(stepIds(r), ['ssh:ok', 'sshAuth:ok', 'connect:x']);
  const connect = r.steps[2];
  assert.ok(
    connect.error?.startsWith(`The SSH bastion couldn't reach the database at argus-sdd-nope:${ds.port}`),
    connect.error,
  );
});

test('ssh integration: wrong host key', { skip, timeout }, async () => {
  const actual = await trustedFingerprint();
  const wrong = `SHA256:${'A'.repeat(43)}`;
  assert.notEqual(actual, wrong);
  const { ds, password } = dataSource({ fingerprint: wrong });
  const r = await testConnection(ds, { password }, mysqlDriver);
  assert.equal(r.ok, false);
  assert.deepEqual(stepIds(r), ['ssh:x']);
  assert.equal(r.hostKey?.status, 'mismatch', JSON.stringify(r));
  assert.equal(r.hostKey!.fingerprint, actual);
  assert.equal(r.hostKey!.expected, wrong);
});
