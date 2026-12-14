import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DataSourceInput } from '@argus/shared';
import { DataSourceStore } from '../../persistence/DataSourceStore.js';
import { DataSourceService } from './DataSourceService.js';
import { MemorySecretStore, UnavailableSecretStore, type SecretStore } from './vault.js';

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

/** Delegates to a MemorySecretStore, with hooks to make writes throw. */
function flaky(inner: MemorySecretStore, failOn: (account: string) => boolean): SecretStore {
  return {
    get available() { return inner.available; },
    get: (a) => inner.get(a),
    set: (a, v) => { if (failOn(a)) throw new Error('boom'); inner.set(a, v); },
    remove: (a) => inner.remove(a),
    has: (a) => inner.has(a),
  };
}

/** A Keychain that is there but refuses every lookup (locked, prompt denied). */
function lockedLookups(inner: MemorySecretStore): SecretStore {
  const refuse = () => { throw new Error('Keychain get failed (OSStatus -25308)'); };
  return {
    available: true,
    get: refuse,
    has: refuse,
    set: (a, v) => inner.set(a, v),
    remove: (a) => inner.remove(a),
  };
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

  it('rolls back secrets when the store save throws', async () => {
    const { svc, store, secrets } = await setup();
    await svc.create({ ...base, password: 'old' });
    store.save = async () => { throw new Error('disk'); };
    await assert.rejects(svc.update('id-1', { ...base, name: 'X', password: 'new' }), /disk/);
    assert.equal(secrets.get('id-1:password'), 'old');
    assert.equal(svc.get('id-1')?.name, 'Local');
  });

  it('a secret set that throws partway rolls back and returns 503', async () => {
    const mem = new MemorySecretStore();
    const { svc } = await setup(flaky(mem, (a) => a.endsWith(':ssh-passphrase')));
    const r = await svc.create({ ...base, password: 'pw', sshPassphrase: 'pp' });
    assert.ok(!r.ok && r.status === 503);
    assert.equal(mem.get('id-1:password'), null);
    assert.equal(svc.list().length, 0);
  });

  it('update setting a password with an unavailable keychain keeps the existing secret', async () => {
    const mem = new MemorySecretStore();
    mem.set('id-1:password', 'old');
    const { svc, store } = await setup(new UnavailableSecretStore());
    await svc.create(base);
    // swap in a store that has the old secret but is unavailable
    const unavailable: SecretStore = { available: false, get: (a) => mem.get(a), has: (a) => mem.has(a), set: () => { throw new Error('no'); }, remove: (a) => mem.remove(a) };
    const svc2 = new DataSourceService({ store, secrets: () => unavailable, newId: () => 'x' });
    await svc2.ready();
    const r = await svc2.update('id-1', { ...base, password: 'new' });
    assert.ok(!r.ok && r.status === 503);
    assert.equal(mem.get('id-1:password'), 'old');
  });

  it('non-string secrets are a 400, not a keychain error', async () => {
    const { svc } = await setup();
    const r = await svc.create({ ...base, password: null as unknown as string });
    assert.ok(!r.ok && r.status === 400);
    const r2 = await svc.create({ ...base, sshPassphrase: 5 as unknown as string });
    assert.ok(!r2.ok && r2.status === 400);
    assert.equal(svc.list().length, 0);
  });

  it('concurrent creates both persist', async () => {
    const { svc, store } = await setup();
    const [a, b] = await Promise.all([svc.create({ ...base, name: 'A', password: 'a' }), svc.create({ ...base, name: 'B', password: 'b' })]);
    assert.ok(a.ok && b.ok);
    assert.equal(svc.list().length, 2);
    assert.equal((await store.load()).length, 2);
  });

  it('a second service loads what the first saved', async () => {
    const { svc, store, secrets } = await setup();
    await svc.create({ ...base, password: 'pw' });
    const svc2 = new DataSourceService({ store, secrets: () => secrets });
    await svc2.ready();
    assert.equal(svc2.list().length, 1);
    assert.equal(svc2.list()[0].hasPassword, true);
  });

  it('a create issued before ready() resolves does not drop existing sources', async () => {
    const { svc, store, secrets } = await setup();
    await svc.create({ ...base, name: 'Existing' });
    const fresh = new DataSourceService({ store, secrets: () => secrets, newId: () => 'id-9' });
    const r = await fresh.create({ ...base, name: 'New' });
    assert.ok(r.ok);
    assert.deepEqual((await store.load()).map((d) => d.name), ['Existing', 'New']);
  });

  it('a Keychain lookup error does not fail list: presence falls back to false', async () => {
    const mem = new MemorySecretStore();
    const { svc, store } = await setup(mem);
    await svc.create({ ...base, name: 'A', password: 'pw' });
    await svc.create({ ...base, name: 'B' });
    const svc2 = new DataSourceService({ store, secrets: () => lockedLookups(mem) });
    await svc2.ready();
    const list = svc2.list();
    assert.deepEqual(list.map((d) => [d.name, d.hasPassword, d.hasSshPassphrase]), [['A', false, false], ['B', false, false]]);
    assert.equal(svc2.get('id-1')?.name, 'A');
  });

  it('create and update still return the view when presence lookups throw', async () => {
    const mem = new MemorySecretStore();
    const { store } = await setup(mem);
    let n = 0;
    const svc = new DataSourceService({ store, secrets: () => lockedLookups(mem), newId: () => `id-${++n}` });
    await svc.ready();
    const c = await svc.create(base);
    assert.ok(c.ok, JSON.stringify(c));
    assert.equal(c.dataSource.hasPassword, false);
    const u = await svc.update('id-1', { ...base, name: 'Renamed' });
    assert.ok(u.ok, JSON.stringify(u));
    assert.equal(u.dataSource.name, 'Renamed');
    assert.equal((await store.load()).length, 1);
  });

  it('presence is read with has(), never by reading the secret', async () => {
    const mem = new MemorySecretStore();
    const gets: string[] = [];
    const spy: SecretStore = {
      available: true,
      get: (a) => { gets.push(a); return mem.get(a); },
      has: (a) => mem.has(a),
      set: (a, v) => mem.set(a, v),
      remove: (a) => mem.remove(a),
    };
    const { svc } = await setup(spy);
    await svc.create({ ...base, password: 'pw' });
    gets.length = 0;
    const list = svc.list();
    assert.equal(list[0].hasPassword, true);
    svc.get('id-1');
    await svc.update('id-1', { ...base, name: 'Renamed' });
    assert.deepEqual(gets, []);
  });
});
