import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigStore, migrateConfigFile } from './ConfigStore.js';

test('a legacy tileQuickAction becomes a one-item tileQuickActions list', () => {
  assert.deepEqual(migrateConfigFile({ tileQuickAction: 'files' }), { tileQuickActions: ['files'] });
});

test("legacy 'none' becomes an empty list", () => {
  assert.deepEqual(migrateConfigFile({ tileQuickAction: 'none' }), { tileQuickActions: [] });
});

test('a stored tileQuickActions list wins over the legacy key, which is dropped', () => {
  assert.deepEqual(
    migrateConfigFile({ tileQuickAction: 'files', tileQuickActions: ['shell', 'diff'] }),
    { tileQuickActions: ['shell', 'diff'] },
  );
});

test('an unknown legacy value is dropped and the default stays', () => {
  assert.deepEqual(migrateConfigFile({ tileQuickAction: 'rm-rf', density: 'compact' }), { density: 'compact' });
});

test('ConfigStore.load applies the migration over the defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'argus-config-migrate-'));
  try {
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify({ tileQuickAction: 'shell' }));
    const loaded = await new ConfigStore(file).load();
    assert.deepEqual(loaded.tileQuickActions, ['shell']);
    assert.equal('tileQuickAction' in loaded, false);
    assert.equal(loaded.showTerminalBadge, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
