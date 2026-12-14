// Opt-in: writes to the real login Keychain (and may raise a system prompt),
// so it runs only when ARGUS_TEST_KEYCHAIN=1. Build the addon first:
//   npm run build:native -- --arch=$(node -p process.arch)
//   ARGUS_TEST_KEYCHAIN=1 node --test native/vault/test/vault.manual.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const enabled = process.env.ARGUS_TEST_KEYCHAIN === '1';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const addonPath = path.join(repoRoot, 'electron/resources/native-vault', process.arch, 'argus_vault.node');

const SERVICE = 'Argus Database Test';
const ACCOUNT = `test-${process.pid}-${Date.now()}`;

test('Keychain addon round-trip', { skip: enabled ? false : 'set ARGUS_TEST_KEYCHAIN=1 to run' }, () => {
  const addon = createRequire(import.meta.url)(addonPath);
  try {
    assert.equal(addon.has(SERVICE, ACCOUNT), false);
    addon.set(SERVICE, ACCOUNT, 'first ✓');
    assert.equal(addon.has(SERVICE, ACCOUNT), true);
    assert.equal(addon.get(SERVICE, ACCOUNT), 'first ✓');

    addon.set(SERVICE, ACCOUNT, 'second');
    assert.equal(addon.get(SERVICE, ACCOUNT), 'second');

    assert.equal(addon.remove(SERVICE, ACCOUNT), true);
    assert.equal(addon.get(SERVICE, ACCOUNT), null);
    assert.equal(addon.has(SERVICE, ACCOUNT), false);
    assert.equal(addon.remove(SERVICE, ACCOUNT), false);
  } finally {
    try { addon.remove(SERVICE, ACCOUNT); } catch { /* best effort */ }
  }
});
