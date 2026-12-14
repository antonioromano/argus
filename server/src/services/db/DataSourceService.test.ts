import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DataSourceInput } from '@argus/shared';
import { DataSourceStore } from '../../persistence/DataSourceStore.js';
import { DataSourceService } from './DataSourceService.js';
import { MemorySecretStore, UnavailableSecretStore, type SecretStore } from './secrets.js';

const base: DataSourceInput = {
  name: 'Local', engine: 'mysql', host: 'localhost', port: 3306, user: 'root',
  color: 'none', readOnly: false,
};

async function setup(secrets: SecretStore = new MemorySecretStore()) {
  const dir = await mkdtemp(join(tmpdir(), 'dss-'));
  const store = new DataSourceStore(join(dir, 'datasources.json'));
  let n = 0;
  const svc = new DataSourceService({ store, secrets: () => secrets, newId: () => `id-${++n}` });
  await svc.ready();
  return { svc, store, secrets };
}

describe('DataSourceService', () => {
  it('create with password stores the secret and never exposes it', async () => {
    const { svc, secrets, store } = await setup();
    const r = await svc.create({ ...base, password: 'pw' });
    assert.ok(r.ok);
    assert.equal(r.dataSource.hasPassword, true);
    assert.equal(r.dataSource.hasSshPassphrase, false);
    assert.equal(secrets.get('id-1:password'), 'pw');
    assert.ok(!JSON.stringify(svc.list()).includes('pw'));
    assert.ok(!JSON.stringify(await store.load()).includes('pw'));
  });

  it('update without password keeps the secret', async () => {
    const { svc, secrets } = await setup();
    await svc.create({ ...base, password: 'pw' });
    const r = await svc.update('id-1', { ...base, name: 'Renamed' });
    assert.ok(r.ok);
    assert.equal(r.dataSource.name, 'Renamed');
    assert.equal(r.dataSource.hasPassword, true);
    assert.equal(secrets.get('id-1:password'), 'pw');
  });

  it('update with empty password clears it', async () => {
    const { svc, secrets } = await setup();
    await svc.create({ ...base, password: 'pw' });
    const r = await svc.update('id-1', { ...base, password: '' });
    assert.ok(r.ok);
    assert.equal(r.dataSource.hasPassword, false);
    assert.equal(secrets.get('id-1:password'), null);
  });

  it('password rejected when keychain unavailable, nothing persisted', async () => {
    const { svc, store } = await setup(new UnavailableSecretStore());
    const r = await svc.create({ ...base, password: 'pw' });
    assert.deepEqual(r, { ok: false, status: 503, error: 'Keychain unavailable: passwords can’t be saved.' });
    assert.equal(svc.list().length, 0);
    assert.equal((await store.load()).length, 0);
  });

  it('create without password works with an unavailable store', async () => {
    const { svc } = await setup(new UnavailableSecretStore());
    const r = await svc.create(base);
    assert.ok(r.ok);
    assert.equal(r.dataSource.hasPassword, false);
  });

  it('remove deletes both keychain accounts', async () => {
    const { svc, secrets } = await setup();
    await svc.create({ ...base, password: 'pw', sshPassphrase: 'pp' });
    assert.deepEqual(svc.resolveSecrets('id-1'), { password: 'pw', sshPassphrase: 'pp' });
    assert.equal(await svc.remove('id-1'), true);
    assert.equal(secrets.get('id-1:password'), null);
    assert.equal(secrets.get('id-1:ssh-passphrase'), null);
    assert.equal(svc.get('id-1'), undefined);
    assert.equal(await svc.remove('id-1'), false);
  });

  it('invalid input gives 400 with the validation message', async () => {
    const { svc } = await setup();
    const r = await svc.create({ ...base, port: 0 });
    assert.deepEqual(r, { ok: false, status: 400, error: 'Port must be between 1 and 65535.' });
  });

  it('update of unknown id gives 404', async () => {
    const { svc } = await setup();
    const r = await svc.update('nope', base);
    assert.ok(!r.ok && r.status === 404);
  });

  it('persists across a reload', async () => {
    const { svc, store } = await setup();
    await svc.create(base);
    assert.equal((await store.load()).length, 1);
  });
});
