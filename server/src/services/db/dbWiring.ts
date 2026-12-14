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
import { ChangesetService } from './ChangesetService.js';
import type { DbConnectOptions, DbDriver, DbPool } from './drivers/types.js';

/** Quit waits at most this long for consoles, exports, changesets and pools, together. */
export const QUIT_DEADLINE_MS = 5000;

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
  /** Tests only: moves the finished temp file over the target. */
  renameExport?: ExportServiceDeps['rename'];
}

/**
 * The server's database state: pools, open tabs, console text and ownership,
 * console sessions, exports and grid changesets. A pool, tab or owner changing (or a saved data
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
  /** Grid edits (`POST /:id/changes`), one transaction per Submit. */
  changes: ChangesetService;
  applyBeta: () => Promise<void>;
  /**
   * Beta off (G5): consoles, exports and changesets stop together first, so their KILLs still find the pools
   * open (a close path never opens one, and a dropped socket is the backstop); then the pools
   * close. A failing step is logged and the next one still runs.
   */
  closeAll: () => Promise<void>;
  /**
   * Quit: `closeAll` under one overall deadline (default 5 s). When the stops have not settled
   * by then, the pools are closed anyway and quit goes on.
   */
  quit: (deadlineMs?: number) => Promise<void>;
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
    // A truncated cell of the rows sent: its full value by primary key, on the metadata pool. The
    // export describes each table once (its own cache) and passes the detail in. Once the export
    // is stopped (mayOpen false) only a pool that is still open serves either (G5).
    describe: (id, schema, table, mayOpen) => {
      const read = (pool: DbPool) => describeTable(pool, schema, table);
      return mayOpen ? connections.use(id, read) : connections.useIfOpen(id, read);
    },
    fetchCell: async (id, req, detail, mayOpen) => {
      const read = async (pool: DbPool) => {
        const r = await fetchCellValue(pool, req, detail);
        return typeof r === 'string' ? null : r;
      };
      return mayOpen ? connections.use(id, read) : connections.useIfOpen(id, read);
    },
    kill,
    openWriter: deps.openWriter,
    rename: deps.renameExport,
  });
  // Grid edits: a fresh writable session per Submit. Its describe may open the pool (a user action);
  // its KILL (on timeout or a close path) only ever runs on a pool that is already open.
  const changes = new ChangesetService({
    driver: deps.driver,
    resolve: deps.resolve,
    dataSource: deps.dataSource,
    describe: (id, schema, table) => connections.use(id, (pool) => describeTable(pool, schema, table)),
    kill: (id, threadId) => kill(id, threadId, false),
  });
  const logged = (what: string, close: () => Promise<void>) => async (): Promise<void> => {
    try {
      await close();
    } catch (err) {
      console.error(`[db] closing ${what} failed:`, err);
    }
  };
  const stopAll = () => Promise.all([
    logged('consoles', () => consoles.closeAll())(),
    logged('exports', () => exports.closeAll())(),
    logged('changesets', () => changes.closeAll())(),
  ]);
  const closePools = logged('connections', () => connections.closeAll());
  const closeAll = async (): Promise<void> => {
    await stopAll();
    await closePools();
  };
  const quit = async (deadlineMs = QUIT_DEADLINE_MS): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poolsClosing: Promise<void> | null = null;
    const pools = () => (poolsClosing ??= closePools());
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[db] quit: closing took over ${deadlineMs} ms; closing the pools anyway`);
        void pools();
        resolve();
      }, deadlineMs);
      timer.unref?.();
    });
    await Promise.race([stopAll().then(pools), deadline]);
    clearTimeout(timer);
  };
  const applyBeta = async (): Promise<void> => {
    if (!deps.isEnabled()) await closeAll();
  };
  return { connections, tabs, consoleText, consoles, exports, changes, applyBeta, closeAll, quit, notifyChanged: changed };
}
