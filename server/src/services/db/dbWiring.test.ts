import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbTab } from '@argus/shared';
import { createDbWiring } from './dbWiring.js';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import type { DbConnectOptions, DbPool } from './drivers/types.js';

const opts: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: null, tls: 'off', connectTimeoutMs: 1000 };

function harness() {
  let enabled = true;
  let emitted = 0;
  let closed = 0;
  let saved: DbTab[] = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool: DbPool = { query: async (sql, params) => { queries.push({ sql, params }); return []; }, serverVersion: () => '8.0', close: async () => { closed++; } };
  const w = createDbWiring({
    isEnabled: () => enabled,
    emitChanged: () => { emitted++; },
    driver: { openPool: async () => pool, openSession: async () => { throw new Error('no sessions here'); } },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
  });
  return {
    w,
    setEnabled: (v: boolean) => { enabled = v; },
    emitted: () => emitted,
    closed: () => closed,
    queries,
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

test('console ownership changes emit db:changed, gated like the rest', async () => {
  const h = harness();
  h.w.consoleText.claim('t1', 'w1');
  assert.equal(h.emitted(), 1);
  assert.equal(h.w.consoleText.ownerOf('t1'), 'w1');
  h.setEnabled(false);
  h.w.consoleText.claim('t1', 'w2');
  assert.equal(h.emitted(), 1);
});

test('console kill goes over the metadata pool as KILL QUERY ?', async () => {
  const h = harness();
  // The wiring's kill is private to ConsoleService; reach it through the deps it was built with.
  const deps = (h.w.consoles as unknown as { deps: { kill: (id: string, t: number) => Promise<void> } }).deps;
  await deps.kill('ds1', 42);
  assert.deepEqual(h.queries, [{ sql: 'KILL QUERY ?', params: [42] }]);
  await h.w.connections.closeAll();
});

test('wiring: turning the beta off closes every console', async () => {
  const h = harness();
  let closedConsoles = 0;
  h.w.consoles.closeAll = async () => { closedConsoles++; };
  await h.w.applyBeta();
  assert.equal(closedConsoles, 0, 'beta on keeps consoles');
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.equal(closedConsoles, 1);
});
