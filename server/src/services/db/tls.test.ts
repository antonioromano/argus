import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveTlsMode, isLoopbackHost, isTlsMode, mysqlSslOptions, TLS_REFUSED_MESSAGE } from './tls.js';

test('isLoopbackHost: only localhost, 127.0.0.1 and ::1', () => {
  for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['db.example.com', '10.0.0.5', '127.0.0.1.nip.io', 'localhost.evil.com', '0.0.0.0', '']) {
    assert.equal(isLoopbackHost(h), false, h);
  }
});

test('effectiveTlsMode: a remote host defaults to verify', () => {
  assert.equal(effectiveTlsMode({ host: 'db.example.com' }), 'verify');
  assert.equal(effectiveTlsMode({ host: 'db.example.com', options: {} }), 'verify');
  assert.equal(effectiveTlsMode({ host: '10.1.2.3', options: { connectTimeoutMs: 5 } }), 'verify');
});

test('effectiveTlsMode: a loopback host defaults to off', () => {
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.equal(effectiveTlsMode({ host }), 'off', host);
});

test('effectiveTlsMode: an explicit mode wins over the default', () => {
  assert.equal(effectiveTlsMode({ host: 'db.example.com', options: { tls: 'off' } }), 'off');
  assert.equal(effectiveTlsMode({ host: 'db.example.com', options: { tls: 'encrypt' } }), 'encrypt');
  assert.equal(effectiveTlsMode({ host: 'localhost', options: { tls: 'verify' } }), 'verify');
});

test('isTlsMode accepts only the three modes', () => {
  for (const v of ['verify', 'encrypt', 'off']) assert.equal(isTlsMode(v), true);
  for (const v of [true, false, 'on', '', null, undefined, 1]) assert.equal(isTlsMode(v), false, String(v));
});

test('mysqlSslOptions verify: checks the chain and the host name', () => {
  assert.deepEqual(mysqlSslOptions('verify', 'db.example.com'), { rejectUnauthorized: true, verifyIdentity: true });
});

test('mysqlSslOptions verify on an RDS host uses the Amazon RDS CA profile', () => {
  for (const host of ['mydb.abc123.us-east-1.rds.amazonaws.com', 'p.proxy-abc.eu-west-1.RDS.amazonaws.com.']) {
    const o = mysqlSslOptions('verify', host) as { ca?: unknown; rejectUnauthorized?: boolean; verifyIdentity?: boolean };
    assert.ok(Array.isArray(o.ca) && o.ca.length > 0, host);
    assert.equal(o.rejectUnauthorized, true);
    assert.equal(o.verifyIdentity, true);
  }
});

test('mysqlSslOptions verify on a look-alike host does not use the RDS profile', () => {
  const o = mysqlSslOptions('verify', 'rds.amazonaws.com.evil.com') as { ca?: unknown };
  assert.equal(o.ca, undefined);
});

test('mysqlSslOptions encrypt: TLS without certificate checks', () => {
  assert.deepEqual(mysqlSslOptions('encrypt', 'db.example.com'), { rejectUnauthorized: false });
  assert.deepEqual(mysqlSslOptions('encrypt', 'x.rds.amazonaws.com'), { rejectUnauthorized: false });
});

test('mysqlSslOptions off: no TLS', () => {
  assert.equal(mysqlSslOptions('off', 'db.example.com'), undefined);
});

test('mysqlSslOptions returns a fresh object each call (mysql2 mutates it)', () => {
  const a = mysqlSslOptions('verify', 'x.rds.amazonaws.com') as Record<string, unknown>;
  a.rejectUnauthorized = false;
  assert.equal((mysqlSslOptions('verify', 'x.rds.amazonaws.com') as Record<string, unknown>).rejectUnauthorized, true);
});

test('TLS refusal message is the spec text', () => {
  assert.equal(TLS_REFUSED_MESSAGE, 'This server wants the password sent without TLS. Turn TLS on for this data source.');
});

test('mysqlSslOptions fails closed on an unknown mode', () => {
  assert.throws(() => mysqlSslOptions('nope' as never, 'db.example.com'), /Invalid TLS mode/);
  assert.throws(() => mysqlSslOptions(undefined as never, 'db.example.com'), /Invalid TLS mode/);
});
