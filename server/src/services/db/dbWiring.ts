import type { DataSource } from '@argus/shared';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import { ConnectionManager } from './ConnectionManager.js';
import { DbTabService } from './DbTabService.js';
import { ConsoleService } from './ConsoleService.js';
import { ConsoleTextService } from './ConsoleTextService.js';
import { describeTable } from './introspect.js';
import { fetchCellValue } from './cellValue.js';
import { KILL_TIMEOUT_MS } from './limits.js';
import { ExportService, type DbExportHost, type ExportServiceDeps } from './export/ExportService.js';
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
  /** The save dialog and Reveal in Finder, injected by Electron main (`setDbExportHost`); undefined → 501. */
  exportHost?: () => DbExportHost | undefined;
  /** Tests only: the export file writer. */
  openWriter?: ExportServiceDeps['openWriter'];
}

/**
 * The server's database state: pools, open tabs, console text and ownership,
 * console sessions and exports. A pool, tab or owner changing (or a saved data
 * source changing, via `notifyChanged`) emits `db:changed`, but only while the
 * beta is on. `applyBeta` runs on every config change: with the beta off,
 * everything is closed at once (`closeAll`) instead of waiting for the idle timer.
 *
 * Every service gets the one `deps.driver` (G1: Plan 5 wraps that driver in an SSH
 * tunnel, so nothing may reach a database around it).
 */
export function createDbWiring(deps: DbWiringDeps): {
  connections: ConnectionManager;
  tabs: DbTabService;
  consoleText: ConsoleTextService;
  consoles: ConsoleService;
  exports: ExportService;
  applyBeta: () => Promise<void>;
  /**
   * Beta off and quit (G5): consoles first (their KILLs still find the pools open), then the
   * pools, then the exports, whose KILL then finds no pool and destroys the session instead:
   * a close path never opens a pool. A failing step is logged and the next one still runs.
   */
  closeAll: () => Promise<void>;
  /** `db:changed` for a data source create / update / delete; gated like the rest. */
  notifyChanged: () => void;
} {
  const changed = () => { if (deps.isEnabled()) deps.emitChanged(); };
  const connections = new ConnectionManager({ driver: deps.driver, resolve: deps.resolve, onChange: changed });
  // KILL QUERY goes over the side connection (the metadata pool), never the session itself.
  // A close path (Disconnect, beta off, quit) must never reopen that pool: there the kill
  // runs only on a pool that is still open, and fails otherwise so the session is destroyed.
  const kill = async (id: string, threadId: number, mayOpen: boolean): Promise<void> => {
    const killOn = async (pool: DbPool) => { await pool.query('KILL QUERY ?', [threadId], KILL_TIMEOUT_MS); return true; };
    if (mayOpen) await connections.use(id, killOn);
    else if ((await connections.useIfOpen(id, killOn)) === null) throw new Error('No open connection to send KILL QUERY on.');
  };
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
    kill,
  });
  const exports = new ExportService({
    driver: deps.driver,
    resolve: deps.resolve,
    dataSource: deps.dataSource,
    host: () => deps.exportHost?.(),
    statementOf: (tabId, runId, index) => consoles.statementOf(tabId, runId, index),
    // A truncated cell of the rows sent: its full value by primary key, on the metadata pool.
    fetchCell: (id, req) => connections.use(id, async (pool) => {
      const detail = await describeTable(pool, req.schema, req.table);
      const r = detail ? await fetchCellValue(pool, req, detail) : null;
      return r === null || typeof r === 'string' ? null : r;
    }),
    kill,
    openWriter: deps.openWriter,
  });
  const closeAll = async (): Promise<void> => {
    for (const [what, close] of [
      ['consoles', () => consoles.closeAll()],
      ['connections', () => connections.closeAll()],
      ['exports', () => exports.closeAll()],
    ] as const) {
      try {
        await close();
      } catch (err) {
        console.error(`[db] closing ${what} failed:`, err);
      }
    }
  };
  const applyBeta = async (): Promise<void> => {
    if (!deps.isEnabled()) await closeAll();
  };
  return { connections, tabs, consoleText, consoles, exports, applyBeta, closeAll, notifyChanged: changed };
}
