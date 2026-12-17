import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import type { DataSource } from '@argus/shared';
import type { DbConnection, DbConnectOptions, DbDriver } from './drivers/types.js';
import type { SshTunnel, SshTunnelConfig } from './ssh/SshTunnel.js';
import { SshTunnelError, sshCopy } from './ssh/errors.js';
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

// ---- SSH: one step per hop (ssh, sshAuth, connect, login, query) ----

const FP = 'SHA256:' + 'A'.repeat(43);
const FP2 = 'SHA256:' + 'B'.repeat(43);
const ARGUS_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nargus\n-----END OPENSSH PRIVATE KEY-----\n';
const sshDs: DataSource = {
  ...ds, host: 'db.internal', port: 3307,
  ssh: { host: 'bastion.example.com', port: 22, user: 'ec2-user', keySource: 'argus', hostKeyFingerprint: FP },
};

function fakeTunnel(opts: { connectErr?: SshTunnelError } = {}) {
  const state = { opened: 0, cfg: null as SshTunnelConfig | null, closed: 0, streams: [] as Array<[string, number]> };
  const open = (cfg: SshTunnelConfig): SshTunnel => {
    state.opened++;
    state.cfg = cfg;
    return {
      connect: async () => {
        if (opts.connectErr) throw opts.connectErr;
        return { reachedMs: 5, authMs: 12 };
      },
      stream: (h: string, p: number) => { state.streams.push([h, p]); return new PassThrough(); },
      close: async () => { state.closed++; },
    } as unknown as SshTunnel;
  };
  return { open, state };
}

function recordingDriver(connectErr?: Error) {
  const seen: DbConnectOptions[] = [];
  const conn: DbConnection = { query: async () => [], serverVersion: () => '8.0.35', close: async () => {} };
  const driver: DbDriver = {
    connect: async (o) => {
      seen.push(o);
      o.stream?.();
      if (connectErr) throw connectErr;
      return conn;
    },
  };
  return { driver, seen };
}

const hops = (r: { steps: Array<{ id: string; ok: boolean }> }) => r.steps.map((s) => [s.id, s.ok]);

test('ssh: no ssh leaves the steps unchanged and opens no tunnel', async () => {
  const tunnel = fakeTunnel();
  const { driver } = recordingDriver();
  const r = await testConnection(ds, { password: 'pw' }, driver, tunnel.open);
  assert.deepEqual(hops(r), [['connect', true], ['login', true], ['query', true]]);
  assert.equal(tunnel.state.opened, 0);
});

test('ssh: all hops ok, the driver keeps the real host and gets a stream, the tunnel closes', async () => {
  const tunnel = fakeTunnel();
  const { driver, seen } = recordingDriver();
  const r = await testConnection(
    { ...sshDs, options: { connectTimeoutMs: 4321 } },
    { password: 'pw', sshPassphrase: 'pp', sshKey: ARGUS_KEY }, driver, tunnel.open,
  );
  assert.equal(r.ok, true);
  assert.deepEqual(hops(r), [['ssh', true], ['sshAuth', true], ['connect', true], ['login', true], ['query', true]]);
  assert.equal(r.serverVersion, '8.0.35');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, 'db.internal');
  assert.equal(seen[0].ssh, undefined);
  assert.equal(typeof seen[0].stream, 'function');
  assert.deepEqual(tunnel.state.streams, [['db.internal', 3307]]);
  assert.deepEqual(
    { ...tunnel.state.cfg, privateKey: String(tunnel.state.cfg?.privateKey) },
    {
      host: 'bastion.example.com', port: 22, user: 'ec2-user', privateKey: ARGUS_KEY, passphrase: 'pp',
      expectedFingerprint: FP, timeoutMs: 4321,
    },
  );
  assert.equal(tunnel.state.closed, 1);
});

test('ssh: an unknown host key fails the ssh step, reports the fingerprint, never calls the driver', async () => {
  const hostKey = { status: 'unknown' as const, fingerprint: FP };
  const tunnel = fakeTunnel({ connectErr: new SshTunnelError('SSH_HOST_KEY_UNKNOWN', sshCopy.hostKeyUnknown(), hostKey) });
  const { driver, seen } = recordingDriver();
  const { hostKeyFingerprint: _omit, ...sshNoFp } = sshDs.ssh!;
  const r = await testConnection({ ...sshDs, ssh: sshNoFp }, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.equal(r.ok, false);
  assert.deepEqual(hops(r), [['ssh', false]]);
  assert.deepEqual(r.hostKey, { status: 'unknown', fingerprint: FP });
  assert.equal(tunnel.state.cfg?.expectedFingerprint, null);
  assert.equal(seen.length, 0);
  assert.equal(tunnel.state.closed, 1);
});

test('ssh: a changed host key reports a mismatch with the expected fingerprint', async () => {
  const hostKey = { status: 'mismatch' as const, fingerprint: FP2, expected: FP };
  const tunnel = fakeTunnel({
    connectErr: new SshTunnelError('SSH_HOST_KEY_MISMATCH', sshCopy.hostKeyMismatch('bastion.example.com', FP, FP2), hostKey),
  });
  const { driver, seen } = recordingDriver();
  const r = await testConnection(sshDs, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.deepEqual(hops(r), [['ssh', false]]);
  assert.equal(r.hostKey?.status, 'mismatch');
  assert.equal(r.hostKey?.expected, FP);
  assert.equal(seen.length, 0);
});

test('ssh: a rejected key passes ssh and fails sshAuth', async () => {
  const tunnel = fakeTunnel({ connectErr: new SshTunnelError('SSH_AUTH', sshCopy.auth('ec2-user')) });
  const { driver, seen } = recordingDriver();
  const r = await testConnection(sshDs, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.equal(r.ok, false);
  assert.deepEqual(hops(r), [['ssh', true], ['sshAuth', false]]);
  assert.equal(r.steps[1].error, sshCopy.auth('ec2-user'));
  assert.equal(r.hostKey, undefined);
  assert.equal(seen.length, 0);
  assert.equal(tunnel.state.closed, 1);
});

test('ssh: an unreachable bastion fails the ssh step with its copy', async () => {
  const copy = sshCopy.unreachable('bastion.example.com', 22, 'connect ECONNREFUSED');
  const tunnel = fakeTunnel({ connectErr: new SshTunnelError('SSH_UNREACHABLE', copy) });
  const { driver } = recordingDriver();
  const r = await testConnection(sshDs, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.deepEqual(hops(r), [['ssh', false]]);
  assert.equal(r.steps[0].error, copy);
  assert.equal(tunnel.state.closed, 1);
});

test('ssh: a refused forward passes both ssh hops and fails connect with its copy', async () => {
  const copy = sshCopy.forward('db.internal', 3307, 'Connection refused');
  const tunnel = fakeTunnel();
  const { driver } = recordingDriver(new SshTunnelError('SSH_FORWARD', copy));
  const r = await testConnection(sshDs, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.equal(r.ok, false);
  assert.deepEqual(hops(r), [['ssh', true], ['sshAuth', true], ['connect', false]]);
  assert.equal(r.steps[2].error, copy);
  assert.equal(tunnel.state.closed, 1);
});

test('ssh: an Argus key that is not saved yet fails the ssh step and opens no tunnel', async () => {
  const tunnel = fakeTunnel();
  const { driver, seen } = recordingDriver();
  for (const sshKey of [null, undefined]) {
    const r = await testConnection(sshDs, { password: 'pw', sshKey }, driver, tunnel.open);
    assert.deepEqual(hops(r), [['ssh', false]]);
    assert.equal(r.steps[0].error, 'Save the data source to create its key, then add the public key to the bastion.');
  }
  assert.equal(tunnel.state.opened, 0);
  assert.equal(seen.length, 0);
});

test('ssh: a file key is read from ds.ssh.keyPath, ~ included', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'argus-tc-'));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await fs.writeFile(path.join(home, 'id_bastion'), 'FILE-KEY-BODY');
    const tunnel = fakeTunnel();
    const { driver } = recordingDriver();
    const fileDs: DataSource = { ...sshDs, ssh: { ...sshDs.ssh!, keySource: 'file', keyPath: '~/id_bastion' } };
    const r = await testConnection(fileDs, { password: 'pw', sshKey: ARGUS_KEY }, driver, tunnel.open);
    assert.equal(r.ok, true);
    assert.equal(String(tunnel.state.cfg?.privateKey), 'FILE-KEY-BODY');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('ssh: an unreadable key file fails the ssh step before any network', async () => {
  const tunnel = fakeTunnel();
  const { driver } = recordingDriver();
  const fileDs: DataSource = { ...sshDs, ssh: { ...sshDs.ssh!, keySource: 'file', keyPath: '/nonexistent/argus/id_x' } };
  const r = await testConnection(fileDs, { password: 'pw' }, driver, tunnel.open);
  assert.deepEqual(hops(r), [['ssh', false]]);
  assert.match(r.steps[0].error ?? '', /Can't read the private key file \/nonexistent\/argus\/id_x/);
  assert.equal(tunnel.state.opened, 0);
});

test('ssh: the password and the passphrase never appear in the result', async () => {
  const tunnel = fakeTunnel();
  const { driver } = recordingDriver(coded('ER_ACCESS_DENIED_ERROR', 'bad pass hunter2 for u'));
  const r = await testConnection(sshDs, { password: 'hunter2', sshPassphrase: 'p4ss', sshKey: ARGUS_KEY }, driver, tunnel.open);
  assert.deepEqual(hops(r), [['ssh', true], ['sshAuth', true], ['connect', true], ['login', false]]);
  const text = JSON.stringify(r);
  assert.ok(!text.includes('hunter2'));
  assert.ok(!text.includes('p4ss'));
  assert.ok(!text.includes('argus\n'));
});
