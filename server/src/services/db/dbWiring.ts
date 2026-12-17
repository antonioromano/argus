import type { DataSource, DbAgentActivity, DbTxEvent, DbTxLost, DbTxState, DbWriteApprovalRequest, DbWriteDecision } from '@argus/shared';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import type { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import type { DbTxMarker, DbTxMarkerStore } from '../../persistence/DbTxMarkerStore.js';
import { ConnectionManager } from './ConnectionManager.js';
import { DbTabService } from './DbTabService.js';
import { ConsoleService } from './ConsoleService.js';
import { ConsoleTextService } from './ConsoleTextService.js';
import { DbHistoryService } from './DbHistoryService.js';
import { describeTable } from './introspect.js';
import { fetchCellValue } from './cellValue.js';
import { KILL_TIMEOUT_MS } from './limits.js';
import { ExportService, type DbExportHost, type ExportServiceDeps } from './export/ExportService.js';
import { ChangesetService } from './ChangesetService.js';
import { AgentDbService } from './AgentDbService.js';
import type { DbConnectOptions, DbDriver, DbPool } from './drivers/types.js';
import { TunnelManager } from './ssh/TunnelManager.js';
import { withTunnel } from './ssh/withTunnel.js';
import type { SshTunnel, SshTunnelConfig } from './ssh/SshTunnel.js';
import type { SshTunnelError } from './ssh/errors.js';

/** Stands in for a data source's name when neither the saved source nor the open snapshot has one. */
export const UNKNOWN_DATA_SOURCE = 'a data source';

/** Quit waits at most this long for consoles, exports, changesets, agent statements and pools, together. */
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
  /** Agent statement history (`dbhistory.json`). */
  historyStore: DbHistoryStore;
  /** Every saved data source, read live (the MCP db tools check agent access on each call). */
  dataSources: () => DataSource[];
  /** Electron's DB write gate (`setMcpDbWriteHook`), read at call time; undefined → a prod write is refused. */
  requestWrite: () => ((req: DbWriteApprovalRequest, signal?: AbortSignal) => Promise<DbWriteDecision>) | undefined;
  /** An agent write that ran, or an approved one that didn't: index.ts emits `db:agent-activity` to the local-only room, beta on only. */
  onAgentWrite: (a: DbAgentActivity) => void;
  /** `db:tx` to the local-only room (a console tab's transaction state changed); called only while the beta is on. */
  emitTx: (e: DbTxEvent) => void;
  /** `db:tx-lost` to the local-only room (MySQL rolled a console's transaction back); called only while the beta is on. */
  emitTxLost: (e: DbTxLost) => void;
  /** Is this an open Argus window? A console owned by a closed one reports its loss to the main window (`windowId: null`). */
  isLiveWindow: (windowId: string) => boolean;
  /** `dbtx.json`: a marker per open console transaction, so the next launch can report what a crash lost. */
  txMarkerStore: DbTxMarkerStore;
  /** The save dialog and Reveal in Finder, injected by Electron main (`setDbExportHost`); undefined → 501. */
  exportHost?: () => DbExportHost | undefined;
  /** Tests only: the export file writer. */
  openWriter?: ExportServiceDeps['openWriter'];
  /** Tests only: moves the finished temp file over the target. */
  renameExport?: ExportServiceDeps['rename'];
  /** Tests only: opens an SSH tunnel (default: a real SshTunnel). */
  openTunnel?: (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void) => SshTunnel;
}

/**
 * The server's database state: pools, open tabs, console text and ownership,
 * console sessions, exports and grid changesets. A pool, tab or owner changing (or a saved data
 * source changing, via `notifyChanged`) emits `db:changed`, and a console transaction changing or
 * being lost emits `db:tx` / `db:tx-lost`, but only while the beta is on. `applyBeta` runs on
 * every config change: with the beta off, everything is closed at once (`closeAll`) instead of
 * waiting for the idle timer.
 *
 * The wiring owns the one TunnelManager, and every service gets the one tunnel-wrapped driver
 * (ruling G1): no service is handed `deps.driver`, so nothing reaches a database around the tunnel.
 */
export function createDbWiring(deps: DbWiringDeps): {
  connections: ConnectionManager;
  tabs: DbTabService;
  consoleText: ConsoleTextService;
  consoles: ConsoleService;
  exports: ExportService;
  /** Grid edits (`POST /:id/changes`), one transaction per Submit, or into a console's open one. */
  changes: ChangesetService;
  /** Agent statement history, per data source (redacted, capped). */
  history: DbHistoryService;
  /** The MCP db tools: access checks, one session per statement, prod approval, history. */
  agent: AgentDbService;
  /** The SSH tunnels every service connects through. Only the wiring and the data source routes close them. */
  tunnels: TunnelManager;
  applyBeta: () => Promise<void>;
  /**
   * Beta off (G5): consoles, exports, changesets and agent statements stop together first, so their KILLs still find the pools
   * open (a close path never opens one, and a dropped socket is the backstop); then the pools
   * close, and the SSH tunnels last. A failing step is logged and the next one still runs. An open
   * console transaction is rolled back without a lost toast (as on quit).
   */
  closeAll: () => Promise<void>;
  /**
   * Quit: `closeAll` under one overall deadline (default 5 s). When the stops have not settled
   * by then, the pools and then the tunnels are closed anyway and quit goes on.
   */
  quit: (deadlineMs?: number) => Promise<void>;
  /** `db:changed` for a data source create / update / delete; gated like the rest. */
  notifyChanged: () => void;
  /**
   * Every console transaction still open, for the quit and window-close dialogs: its source's name
   * and owning window (null when unowned or the window is gone, F10). Empty while the beta is off (F16).
   */
  openTransactions: () => { dataSourceName: string; windowId: string | null }[];
  /**
   * The data source names of the transactions the last run left open (a crash or a kill: MySQL
   * rolled them back). Returned once, then always empty, so each is reported once.
   */
  takeLostAtStartup: () => string[];
} {
  const changed = () => { if (deps.isEnabled()) deps.emitChanged(); };
  // A tunnel whose one reconnect failed leaves its holders with errors until they close: close
  // that source's sessions, exports, changesets, agent statements and pool (in the data-source close order), then
  // tell the renderer.
  const tunnels = new TunnelManager({
    open: deps.openTunnel,
    onLost: (id) => { void closeSource(id).finally(changed); },
  });
  const driver = withTunnel(deps.driver, tunnels);
  const connections = new ConnectionManager({ driver, resolve: deps.resolve, onChange: changed });
  // KILL QUERY goes over the side connection (the metadata pool), never the session itself.
  // A close path (Disconnect, beta off, quit) must never reopen that pool: there the kill
  // runs only on a pool that is still open, and fails otherwise so the session is destroyed.
  const kill = async (id: string, threadId: number, mayOpen: boolean): Promise<void> => {
    const killOn = async (pool: DbPool) => { await pool.query('KILL QUERY ?', [threadId], KILL_TIMEOUT_MS); return true; };
    if (mayOpen) await connections.use(id, killOn);
    else if ((await connections.useIfOpen(id, killOn)) === null) throw new Error('No open connection to send KILL QUERY on.');
  };
  // One describe for table tabs and grid edits (G1): may open the pool (a user action).
  const describe = (id: string, schema: string, table: string) => connections.use(id, (pool) => describeTable(pool, schema, table));
  const tabs = new DbTabService({ store: deps.tabStore, onChange: changed });
  const consoleText = new ConsoleTextService({ store: deps.consoleStore, onChange: changed, tabs });
  const history = new DbHistoryService({ store: deps.historyStore });
  const tabOf = (tabId: string) => tabs.list().find((t) => t.id === tabId);
  /**
   * Per console tab with a transaction open: its source's name and owner when it opened (F9). A
   * delete removes the source before its sessions close, and a tab close drops the owner alongside,
   * so the lost toast falls back to these. Taken on every open state, dropped once the tab's
   * transaction is closed (after the loss, if any, was reported: retire reports it synchronously
   * right after the state change).
   */
  const txOpenedOn = new Map<string, { dataSourceName?: string; windowId?: string }>();
  /**
   * Crash markers (`dbtx.json`): one per open console transaction, added when it opens and
   * removed when it closes by any path. A clean quit or beta off clears them, so only markers a
   * crash (or a kill) left behind survive to the next launch. Writes are chained, so the file
   * always ends at the latest set.
   */
  const lostAtStartup = deps.txMarkerStore.load().map((m) => m.dataSourceName);
  const markers = new Map<string, DbTxMarker>();
  let markerWrites: Promise<void> = Promise.resolve();
  const saveMarkers = (): Promise<void> => {
    const snapshot = [...markers.values()];
    markerWrites = markerWrites
      .then(() => deps.txMarkerStore.save(snapshot))
      .catch((err) => { console.warn('[db] saving the transaction markers failed:', err); });
    return markerWrites;
  };
  const clearMarkers = (): Promise<void> => {
    markers.clear();
    return saveMarkers();
  };
  const dropMarker = (tabId: string): void => {
    if (markers.delete(tabId)) void saveMarkers();
  };
  // The leftovers are kept in memory (takeLostAtStartup) and the file is cleared at once.
  if (lostAtStartup.length > 0) void saveMarkers();
  const onTxState = (tabId: string, state: DbTxState): void => {
    if (state.open) {
      const tab = tabOf(tabId);
      const name = tab ? deps.dataSource(tab.dataSourceId)?.name : undefined;
      const prev = txOpenedOn.get(tabId);
      const opened = { dataSourceName: name ?? prev?.dataSourceName, windowId: consoleText.ownerOf(tabId) ?? prev?.windowId };
      txOpenedOn.set(tabId, opened);
      // A new transaction, or one restarted while open (BEGIN, … AND CHAIN): its own since.
      const since = state.since ?? markers.get(tabId)?.since ?? Date.now();
      if (markers.get(tabId)?.since !== since) {
        markers.set(tabId, { tabId, dataSourceName: opened.dataSourceName ?? UNKNOWN_DATA_SOURCE, since });
        void saveMarkers();
      }
    } else {
      dropMarker(tabId);
      queueMicrotask(() => { if (!consoles.txState(tabId).open) txOpenedOn.delete(tabId); });
    }
    if (deps.isEnabled()) deps.emitTx({ tabId, state });
  };
  const onTxLost = (tabId: string, dataSourceId: string, opts?: { duringCommit?: boolean }): void => {
    dropMarker(tabId);
    const opened = txOpenedOn.get(tabId);
    txOpenedOn.delete(tabId);
    if (!deps.isEnabled()) return;
    const dataSourceName = deps.dataSource(dataSourceId)?.name ?? opened?.dataSourceName;
    if (dataSourceName === undefined) {
      console.warn('[db] a console transaction was rolled back, but its data source is unknown');
      return;
    }
    // F10: a closed window's console is told in the main window.
    const owner = consoleText.ownerOf(tabId) ?? opened?.windowId;
    deps.emitTxLost({
      tabId, dataSourceName, windowId: owner !== undefined && deps.isLiveWindow(owner) ? owner : null,
      ...(opts?.duringCommit ? { duringCommit: true as const } : {}),
    });
  };
  const consoles = new ConsoleService({
    driver,
    resolve: deps.resolve,
    dataSource: deps.dataSource,
    tab: tabOf,
    ownerOf: (tabId) => consoleText.ownerOf(tabId),
    describe,
    kill,
    onTxState,
    onTxLost,
  });
  const exports = new ExportService({
    driver,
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
  // Grid edits: a fresh writable session per Submit, with the consoles' describe. Its KILL (on
  // timeout or a close path) only ever runs on a pool that is already open. A Submit from a console
  // result whose tab has an open transaction goes into it instead, on that console's session.
  const changes = new ChangesetService({
    driver,
    resolve: deps.resolve,
    dataSource: deps.dataSource,
    describe,
    kill: (id, threadId) => kill(id, threadId, false),
    intoTransaction: (tabId, id, plan) => consoles.applyInTransaction(tabId, id, plan),
  });
  // The MCP db tools: their own session per statement, over the same tunnel-wrapped driver (G1). A
  // stop on a close path (beta off, quit, the source changed or went) never reopens the pool (F2).
  const agent = new AgentDbService({
    isEnabled: deps.isEnabled,
    dataSources: deps.dataSources,
    resolve: deps.resolve,
    driver,
    connections,
    kill,
    history,
    requestWrite: deps.requestWrite,
    onWrite: deps.onAgentWrite,
  });
  const logged = (what: string, close: () => Promise<void>) => async (): Promise<void> => {
    try {
      await close();
    } catch (err) {
      console.error(`[db] closing ${what} failed:`, err);
    }
  };
  // Beta off and quit: consoles roll back without a lost toast (quit asked first; beta off is a residual).
  const stopAll = () => Promise.all([
    logged('consoles', () => consoles.closeAll({ quiet: true }))(),
    logged('exports', () => exports.closeAll())(),
    logged('changesets', () => changes.closeAll())(),
    logged('agent statements', () => agent.closeAll())(),
  ]);
  const closePools = logged('connections', () => connections.closeAll());
  const closeTunnels = logged('tunnels', () => tunnels.closeAll());
  // A quiet close is an orderly rollback, not a crash: whatever the consoles reported, no marker stays.
  const closeAll = async (): Promise<void> => {
    await stopAll();
    await clearMarkers();
    await closePools();
    await closeTunnels();
  };
  /**
   * One source after its tunnel was lost: the same order as the data source routes' close. Its
   * other tunnels are detached before the first await (a use() meanwhile dials afresh) and end last.
   */
  const closeSource = async (id: string): Promise<void> => {
    const detached = tunnels.detach(id);
    await Promise.all([
      logged('consoles', () => consoles.closeForDataSource(id))(),
      logged('exports', () => exports.closeForDataSource(id))(),
      logged('changesets', () => changes.closeForDataSource(id))(),
      logged('agent statements', () => agent.closeForDataSource(id))(),
    ]);
    await logged('connections', () => connections.close(id))();
    await logged('tunnels', () => detached.close())();
  };
  const quit = async (deadlineMs = QUIT_DEADLINE_MS): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finalClosing: Promise<void> | null = null;
    // Pools, then tunnels: once only, whether the stops settle first or the deadline does.
    const final = () => (finalClosing ??= closePools().then(closeTunnels));
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[db] quit: closing took over ${deadlineMs} ms; closing the pools and tunnels anyway`);
        void final();
        resolve();
      }, deadlineMs);
      timer.unref?.();
    });
    // The markers go first: quit asked already, and a stop that outlives the deadline must not leave one.
    await Promise.race([Promise.all([clearMarkers(), stopAll().then(final)]), deadline]);
    clearTimeout(timer);
  };
  const applyBeta = async (): Promise<void> => {
    if (!deps.isEnabled()) await closeAll();
  };
  // The live name and owner first, the snapshot taken when it opened after a delete or tab close (F9).
  const openTransactions = (): { dataSourceName: string; windowId: string | null }[] => {
    if (!deps.isEnabled()) return [];
    const out: { dataSourceName: string; windowId: string | null }[] = [];
    for (const { tabId, dataSourceId } of consoles.openTransactions()) {
      const opened = txOpenedOn.get(tabId);
      // Never dropped: quit must still warn about a transaction it can't name.
      const dataSourceName = deps.dataSource(dataSourceId)?.name ?? opened?.dataSourceName ?? UNKNOWN_DATA_SOURCE;
      const owner = consoleText.ownerOf(tabId) ?? opened?.windowId;
      out.push({ dataSourceName, windowId: owner !== undefined && deps.isLiveWindow(owner) ? owner : null });
    }
    return out;
  };
  const takeLostAtStartup = (): string[] => lostAtStartup.splice(0);
  return {
    connections, tabs, consoleText, history, consoles, exports, changes, agent, tunnels, applyBeta, closeAll, quit,
    notifyChanged: changed, openTransactions, takeLostAtStartup,
  };
}
