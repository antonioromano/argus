import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeychainSecretStore, UnavailableSecretStore, MemorySecretStore, SecretStoreUnavailableError, type KeychainAddon } from './secrets.js';

function fakeAddon() {
  const calls: unknown[][] = [];
  const m = new Map<string, string>();
  const addon: KeychainAddon = {
    get: (s, a) => { calls.push(['get', s, a]); return m.get(`${s}/${a}`) ?? null; },
    set: (s, a, v) => { calls.push(['set', s, a, v]); m.set(`${s}/${a}`, v); },
    remove: (s, a) => { calls.push(['remove', s, a]); return m.delete(`${s}/${a}`); },
  };
  return { addon, calls };
}

test('KeychainSecretStore passes service and account through', () => {
  const { addon, calls } = fakeAddon();
  const s = new KeychainSecretStore(addon);
  assert.equal(s.available, true);
  s.set('ds1:password', 'pw');
  assert.equal(s.get('ds1:password'), 'pw');
  s.remove('ds1:password');
  assert.equal(s.get('ds1:password'), null);
  assert.deepEqual(calls[0], ['set', 'Argus Database', 'ds1:password', 'pw']);
  assert.deepEqual(calls[1], ['get', 'Argus Database', 'ds1:password']);
  assert.deepEqual(calls[2], ['remove', 'Argus Database', 'ds1:password']);
});

test('KeychainSecretStore honours a custom service', () => {
  const { addon, calls } = fakeAddon();
  new KeychainSecretStore(addon, 'Other').get('x');
  assert.deepEqual(calls[0], ['get', 'Other', 'x']);
});

test('UnavailableSecretStore: get null, remove no-op, set throws', () => {
  const s = new UnavailableSecretStore();
  assert.equal(s.available, false);
  assert.equal(s.get('a'), null);
  assert.doesNotThrow(() => s.remove('a'));
  assert.throws(() => s.set('a', 'b'), SecretStoreUnavailableError);
  assert.ok(new SecretStoreUnavailableError() instanceof Error);
});

test('MemorySecretStore round-trips', () => {
  const s = new MemorySecretStore();
  s.set('a', 'b');
  assert.equal(s.get('a'), 'b');
  s.remove('a');
  assert.equal(s.get('a'), null);
});
