import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DataSource } from '@argus/shared';
import { DataSourceStore, validateDataSource } from './DataSourceStore.js';

const D = (id: string, over: Record<string, unknown> = {}): DataSource => ({
  id, name: id, engine: 'mysql', host: 'db.local', port: 3306, user: 'root',
  color: 'none', readOnly: false, ...over,
} as DataSource);
const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dss-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test('missing file → empty list', async (t) => {
  assert.deepEqual(await new DataSourceStore(path.join(dir(t), 'ds.json')).load(), []);
});

test('round-trip including ssh and options', async (t) => {
  const s = new DataSourceStore(path.join(dir(t), 'ds.json'));
  const full = D('a', { database: 'app', color: 'prod', readOnly: true,
    ssh: { host: 'bastion', port: 22, user: 'me', keyPath: '/k', hostKeyFingerprint: 'SHA256:x' },
    options: { tls: 'encrypt', connectTimeoutMs: 5000 } });
  await s.save([full, D('b')]);
  assert.deepEqual(await s.load(), [full, D('b')]);
});

test('drops entries failing validation', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, JSON.stringify([
    D('ok'), D('bad id'), D('p0', { port: 0 }), D('p70k', { port: 70000 }), D('pf', { port: 3.5 }),
    D('pg', { engine: 'postgres' }), D('col', { color: 'red' }), D('ro', { readOnly: 'yes' }),
    D('noname', { name: '' }), D('nohost', { host: '' }),
    D('badssh', { ssh: { host: 'h' } }), { nope: 1 },
  ]));
  const raw = readFileSync(f, 'utf-8');
  assert.deepEqual((await new DataSourceStore(f).load()).map((d) => d.id), ['ok']);
  assert.equal(readFileSync(f + '.bak', 'utf-8'), raw);
});

test('all-valid file writes no .bak', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, JSON.stringify([D('a')]));
  await new DataSourceStore(f).load();
  assert.equal(existsSync(f + '.bak'), false);
});

test('non-array file → empty list', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, '{"not":"array"}');
  assert.deepEqual(await new DataSourceStore(f).load(), []);
  assert.equal(readFileSync(f + '.bak', 'utf-8'), '{"not":"array"}');
});

test('corrupt file is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, '[{"id": "half');
  assert.deepEqual(await new DataSourceStore(f).load(), []);
  assert.equal(readFileSync(f + '.bak', 'utf-8'), '[{"id": "half');
});

test('missing file writes no .bak', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  await new DataSourceStore(f).load();
  assert.equal(existsSync(f + '.bak'), false);
});

test('save strips to DataSource fields (no secrets, no extras)', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  const s = new DataSourceStore(f);
  await s.save([{ ...D('a', { ssh: { host: 'h', port: 22, user: 'u', keyPath: '/k', sshPassphrase: 'z' } }), password: 'hunter2', sshPassphrase: 'pp', hasPassword: true } as unknown as DataSource]);
  const raw = readFileSync(f, 'utf-8');
  assert.ok(!raw.includes('hunter2') && !raw.includes('pp"') && !raw.includes('"z"'));
  assert.ok(!/password|sshPassphrase|hasPassword/i.test(raw));
  const [entry] = JSON.parse(raw);
  assert.deepEqual(Object.keys(entry).sort(), ['color', 'engine', 'host', 'id', 'name', 'port', 'readOnly', 'ssh', 'user']);
  assert.deepEqual(Object.keys(entry.ssh).sort(), ['host', 'keyPath', 'port', 'user']);
});

test('legacy boolean tls migrates on load: true -> verify, false -> off', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, JSON.stringify([D('a', { options: { tls: true } }), D('b', { options: { tls: false, connectTimeoutMs: 5000 } })]));
  const list = await new DataSourceStore(f).load();
  assert.deepEqual(list.map((d) => d.options), [{ tls: 'verify' }, { tls: 'off', connectTimeoutMs: 5000 }]);
  assert.equal(existsSync(f + '.bak'), false);
});

test('an unknown tls value is invalid', async (t) => {
  const f = path.join(dir(t), 'ds.json');
  writeFileSync(f, JSON.stringify([D('ok', { options: { tls: 'off' } }), D('bad', { options: { tls: 'on' } }), D('bad2', { options: 'x' })]));
  assert.deepEqual((await new DataSourceStore(f).load()).map((d) => d.id), ['ok']);
});

test('validateDataSource rejects a boolean tls from a client', () => {
  assert.equal(validateDataSource(D('a', { options: { tls: true } })), 'Invalid TLS setting.');
  assert.equal(validateDataSource(D('a', { options: { tls: 'verify' } })), null);
});

test('validateDataSource: connectTimeoutMs must be an integer from 1000 to 120000', () => {
  for (const bad of [0, -1, NaN, '5000', 2 ** 31, 999, 120001, 1500.5, null]) {
    assert.equal(validateDataSource(D('a', { options: { connectTimeoutMs: bad } })), 'Connect timeout must be 1000 to 120000 ms.', String(bad));
  }
  for (const ok of [1000, 120000, 30000]) {
    assert.equal(validateDataSource(D('a', { options: { connectTimeoutMs: ok } })), null, String(ok));
  }
  assert.equal(validateDataSource(D('a', { options: {} })), null);
});
