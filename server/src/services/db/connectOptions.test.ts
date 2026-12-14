import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource } from '@argus/shared';
import { connectOptionsFor, DEFAULT_CONNECT_TIMEOUT_MS, describeDbError } from './connectOptions.js';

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
