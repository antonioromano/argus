import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbTab } from '@argus/shared';
import { createDbWiring } from './dbWiring.js';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConnectOptions, DbPool } from './drivers/types.js';

const opts: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: null, tls: 'off', connectTimeoutMs: 1000 };

function harness() {
  let enabled = true;
  let emitted = 0;
  let closed = 0;
  let saved: DbTab[] = [];
  const pool: DbPool = { query: async () => [], serverVersion: () => '8.0', close: async () => { closed++; } };
  const w = createDbWiring({
    isEnabled: () => enabled,
    emitChanged: () => { emitted++; },
    driver: { openPool: async () => pool },
    resolve: (id) => (id === 'ds1' ? opts : null),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
  });
  return {
    w,
    setEnabled: (v: boolean) => { enabled = v; },
    emitted: () => emitted,
    closed: () => closed,
  };
}

test('tab and connection changes emit db:changed while the beta is on', async () => {
  const h = harness();
  await h.w.connections.acquire('ds1');
  assert.equal(h.emitted(), 1);
  await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  assert.equal(h.emitted(), 2);
  await h.w.connections.closeAll();
});

test('nothing is emitted while the beta is off', async () => {
  const h = harness();
  h.setEnabled(false);
  await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  await h.w.connections.acquire('ds1');
  await h.w.connections.closeAll();
  assert.equal(h.emitted(), 0);
});

test('turning the beta off closes every pool', async () => {
  const h = harness();
  await h.w.connections.acquire('ds1');
  h.w.applyBeta(); // still on: keeps the pool
  assert.equal(h.w.connections.state().length, 1);
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.deepEqual(h.w.connections.state(), []);
  assert.equal(h.closed(), 1);
});

test('notifyChanged emits db:changed only while the beta is on', () => {
  const h = harness();
  h.w.notifyChanged();
  assert.equal(h.emitted(), 1);
  h.setEnabled(false);
  h.w.notifyChanged();
  assert.equal(h.emitted(), 1);
});
