import type { DataSource } from '@argus/shared';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import { ConnectionManager } from './ConnectionManager.js';
import { DbTabService } from './DbTabService.js';
import { ConsoleService } from './ConsoleService.js';
import { ConsoleTextService } from './ConsoleTextService.js';
import { describeTable } from './introspect.js';
import { KILL_TIMEOUT_MS } from './limits.js';
import type { DbConnectOptions, DbDriver, DbPool } from './drivers/types.js';

export interface DbWiringDeps {
  /** The Databases beta flag, read live. */
  isEnabled: () => boolean;
  /** Payload-less `db:changed` to the local-only room. Never a broadcast. */
  emitChanged: () => void;
  driver: Pick<DbDriver, 'openPool' | 'openSession'>;
  resolve: (id: string) => DbConnectOptions | null;
  /** The saved data source (index.ts passes `dataSourceService.get`). */
  dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
  tabStore: DbTabStore;
  consoleStore: DbConsoleStore;
}

/**
 * The server's database state: pools, open tabs, console text and ownership,
 * and console sessions. A pool, tab or owner changing (or a saved data source
 * changing, via `notifyChanged`) emits `db:changed`, but only while the beta is
 * on. `applyBeta` runs on every config change: with the beta off, every pool and
 * every console session is closed at once instead of waiting for the idle timer.
 */
export function createDbWiring(deps: DbWiringDeps): {
  connections: ConnectionManager;
  tabs: DbTabService;
  consoleText: ConsoleTextService;
  consoles: ConsoleService;
  applyBeta: () => Promise<void>;
  /** `db:changed` for a data source create / update / delete; gated like the rest. */
  notifyChanged: () => void;
} {
  const changed = () => { if (deps.isEnabled()) deps.emitChanged(); };
  const connections = new ConnectionManager({ driver: deps.driver, resolve: deps.resolve, onChange: changed });
  const tabs = new DbTabService({ store: deps.tabStore, onChange: changed });
  const consoleText = new ConsoleTextService({ store: deps.consoleStore, onChange: changed, tabs });
  const consoles = new ConsoleService({
    driver: deps.driver,
    resolve: deps.resolve,
    dataSource: deps.dataSource,
    tab: (tabId) => tabs.list().find((t) => t.id === tabId),
    ownerOf: (tabId) => consoleText.ownerOf(tabId),
    primaryKey: (id, schema, table) => connections.use(id, async (pool) =>
      ((await describeTable(pool, schema, table))?.columns ?? []).filter((c) => c.primaryKey).map((c) => c.name)),
    // KILL QUERY goes over the side connection (the metadata pool), never the session itself.
    // A close path (Disconnect, beta off, quit) must never reopen that pool: there the kill
    // runs only on a pool that is still open, and fails otherwise so the session is destroyed.
    kill: async (id, threadId, mayOpen) => {
      const kill = async (pool: DbPool) => { await pool.query('KILL QUERY ?', [threadId], KILL_TIMEOUT_MS); return true; };
      if (mayOpen) await connections.use(id, kill);
      else if ((await connections.useIfOpen(id, kill)) === null) throw new Error('No open connection to send KILL QUERY on.');
    },
  });
  const applyBeta = async (): Promise<void> => {
    if (!deps.isEnabled()) await Promise.all([connections.closeAll(), consoles.closeAll()]);
  };
  return { connections, tabs, consoleText, consoles, applyBeta, notifyChanged: changed };
}
