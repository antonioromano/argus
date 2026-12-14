import type { DbTabStore } from '../../persistence/DbTabStore.js';
import { ConnectionManager } from './ConnectionManager.js';
import { DbTabService } from './DbTabService.js';
import type { DbConnectOptions, DbDriver } from './drivers/types.js';

export interface DbWiringDeps {
  /** The Databases beta flag, read live. */
  isEnabled: () => boolean;
  /** Payload-less `db:changed` to the local-only room. Never a broadcast. */
  emitChanged: () => void;
  driver: Pick<DbDriver, 'openPool'>;
  resolve: (id: string) => DbConnectOptions | null;
  tabStore: DbTabStore;
}

/**
 * The server's database explorer state: pools and open tabs. Either changing
 * (or a saved data source changing, via `notifyChanged`) emits `db:changed`, but only while the beta is on. `applyBeta` runs on every
 * config change: with the beta off, every pool is closed at once instead of
 * waiting for the idle timer.
 */
export function createDbWiring(deps: DbWiringDeps): {
  connections: ConnectionManager;
  tabs: DbTabService;
  applyBeta: () => Promise<void>;
  /** `db:changed` for a data source create / update / delete; gated like the rest. */
  notifyChanged: () => void;
} {
  const changed = () => { if (deps.isEnabled()) deps.emitChanged(); };
  const connections = new ConnectionManager({ driver: deps.driver, resolve: deps.resolve, onChange: changed });
  const tabs = new DbTabService({ store: deps.tabStore, onChange: changed });
  const applyBeta = async (): Promise<void> => {
    if (!deps.isEnabled()) await connections.closeAll();
  };
  return { connections, tabs, applyBeta, notifyChanged: changed };
}
