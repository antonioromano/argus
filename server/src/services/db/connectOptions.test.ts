import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource } from '@argus/shared';
import { connectOptionsFor, DEFAULT_CONNECT_TIMEOUT_MS, describeDbError, sshTargetFor } from './connectOptions.js';
import { SshTunnelError } from './ssh/errors.js';
import { ARGUS_KEY_NOT_SAVED } from './testConnection.js';

const ds: DataSource = {
  id: 'a', name: 'n', engine: 'mysql', host: 'db.example.com', port: 3307, user: 'u', database: 'app',
  color: 'none', readOnly: true,
};
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

test('connectOptionsFor: effective TLS and the default connect timeout', () => {
  assert.equal(DEFAULT_CONNECT_TIMEOUT_MS, 10000);
  assert.deepEqual(connectOptionsFor(ds, 'pw'), {
    host: 'db.example.com', port: 3307, user: 'u', password: 'pw', database: 'app', tls: 'verify', connectTimeoutMs: 10000,
  });
  const local = connectOptionsFor({ ...ds, host: 'localhost', options: { connectTimeoutMs: 500 } }, null);
  assert.equal(local.tls, 'off');
  assert.equal(local.password, null);
  assert.equal(local.connectTimeoutMs, 500);
});

test('describeDbError redacts the password', () => {
  assert.equal(describeDbError(new Error('bad hunter2 for hunter2'), 'hunter2'), 'bad *** for ***');
  assert.equal(describeDbError('plain', null), 'plain');
});

for (const code of ['PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED']) {
  test(`describeDbError ${code} -> the TLS message`, () => {
    assert.equal(
      describeDbError(coded(code, 'long mysql2 text'), 'pw'),
      'This server wants the password sent without TLS. Turn TLS on for this data source.',
    );
  });
}

// ---- sshTargetFor (Plan 5 Task 6) ----
{
  const FP = 'SHA256:bYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const FP2 = 'SHA256:AYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const ssh = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: FP };
  const noKey = () => { throw new Error('argusKey must not be read'); };

  test('sshTargetFor: undefined without ssh', () => {
    assert.equal(sshTargetFor(ds, { sshPassphrase: 'pp', argusKey: noKey }), undefined);
  });

  test('sshTargetFor: the hop, the passphrase and the fingerprint (null when none is trusted)', () => {
    const t = sshTargetFor({ ...ds, ssh }, { sshPassphrase: 'pp', argusKey: noKey });
    assert.ok(t);
    assert.equal(t.dataSourceId, 'a');
    assert.deepEqual([t.host, t.port, t.user, t.passphrase, t.hostKeyFingerprint], ['bastion', 22, 'ec2-user', 'pp', FP]);
    const { hostKeyFingerprint: _f, ...bare } = ssh;
    assert.equal(sshTargetFor({ ...ds, ssh: bare }, { sshPassphrase: null, argusKey: noKey })?.hostKeyFingerprint, null);
  });

  test('sshTargetFor: shareKey changes with every hop field and nothing else', () => {
    const key = (d: DataSource) => sshTargetFor(d, { sshPassphrase: null, argusKey: noKey })!.shareKey;
    const base = key({ ...ds, ssh });
    assert.equal(key({ ...ds, ssh: { ...ssh } }), base);
    // DB-side fields and the passphrase do not split the tunnel.
    assert.equal(key({ ...ds, host: 'other', port: 1, user: 'x', database: 'd', ssh }), base);
    assert.equal(sshTargetFor({ ...ds, ssh }, { sshPassphrase: 'other', argusKey: noKey })!.shareKey, base);
    const { keySource: _k, ...legacy } = ssh;
    assert.equal(key({ ...ds, ssh: legacy }), base, 'a legacy source is a file key');
    for (const over of [
      { host: 'evil' }, { port: 2222 }, { user: 'root' }, { keySource: 'argus' as const, keyPath: undefined },
      { keyPath: '/other' }, { hostKeyFingerprint: FP2 }, { hostKeyFingerprint: undefined },
    ]) {
      assert.notEqual(key({ ...ds, ssh: { ...ssh, ...over } }), base, JSON.stringify(over));
    }
    assert.notEqual(key({ ...ds, id: 'b', ssh }), base, 'another data source');
  });

  test('sshTargetFor: an Argus key is read only when loadKey runs', async () => {
    let reads = 0;
    const t = sshTargetFor({ ...ds, ssh: { host: 'bastion', port: 22, user: 'u', keySource: 'argus', hostKeyFingerprint: FP } }, {
      sshPassphrase: null,
      argusKey: () => { reads++; return '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----\n'; },
    });
    assert.equal(reads, 0);
    assert.match(String(await t!.loadKey()), /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(reads, 1);
  });

  test('sshTargetFor: no Argus key saved rejects SSH_KEY with the Test connection copy', async () => {
    const t = sshTargetFor({ ...ds, ssh: { host: 'bastion', port: 22, user: 'u', keySource: 'argus', hostKeyFingerprint: FP } }, {
      sshPassphrase: null, argusKey: () => null,
    });
    await assert.rejects(t!.loadKey(), (err: unknown) => {
      assert.ok(err instanceof SshTunnelError);
      assert.equal(err.code, 'SSH_KEY');
      assert.equal(err.message, ARGUS_KEY_NOT_SAVED);
      return true;
    });
  });

  test('sshTargetFor: a file key is read from keyPath when loadKey runs', async () => {
    const t = sshTargetFor({ ...ds, ssh: { ...ssh, keyPath: '/no/such/argus-key-file' } }, { sshPassphrase: null, argusKey: noKey });
    await assert.rejects(t!.loadKey(), (err: unknown) => err instanceof SshTunnelError && err.code === 'SSH_KEY' && err.message.includes('/no/such/argus-key-file'));
  });
}
