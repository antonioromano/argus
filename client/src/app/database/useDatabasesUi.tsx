import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Database, SquareTerminal } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  ClientToServerEvents, DataSourceInput, DataSourceView, DbAgentActivity, DbOpenTabRequest, DbTab, ServerToClientEvents,
} from '@argus/shared';
import { useDataSources } from '../../hooks/useDataSources.js';
import { useDbWorkspace } from '../../hooks/useDbWorkspace.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { toastError } from '../../errors/toastError.js';
import { api } from '../../services/api.js';
import { myWindowId } from '../../utils/windowId.js';
import { SurfaceSwitch } from '../ui/SurfaceSwitch.js';
import { DatabasesSection } from './DatabasesSection.js';
import { DataSourceSheet } from './DataSourceSheet.js';
import { DataSourcePicker, DbTabPicker } from './DataSourcePicker.js';
import { DatabaseSurface, DatabaseSurfaceError, DatabaseSurfaceLoading } from './DatabaseSurface.js';
import type { EditStore } from './editStore.js';
import { DbRunRegistry } from './runStore.js';
import { SchemaTreeStore } from './schemaTreeStore.js';
import { DbTxRegistry, txLostMessage, useTx } from './txStore.js';
import { useDbSurface } from './useDbSurface.js';
import { BETA_OFF_MESSAGE, CLOSE_TAB_MESSAGE, DISCONNECT_MESSAGE, RECONNECT_MESSAGE, useDiscardGuard } from './useDiscardGuard.js';
import { saveReconnects } from './dataSourceForm.js';
import { SAVING_MESSAGE } from './useGridEdits.js';

/** `opening` counts openings, so reopening the same source (Test Connection again) remounts the sheet. */
type SheetState = { initial?: DataSourceView; autoTest?: boolean; opening: number };
type Picking = null | 'edit' | 'console' | 'tab';

export interface DatabasesUi {
  /** The sidebar's Databases section. */
  section: ReactNode;
  /** Sheets and pickers. */
  overlays: ReactNode;
  /** Which surface this window shows (Sessions while the beta is off). */
  surface: ReturnType<typeof useDbSurface>;
  /** The Database surface, laid over Sessions; null while Sessions shows. */
  databaseView: ReactNode | null;
  /** The title bar's Sessions | Database switch; null while the beta is off. */
  switcher: ReactNode | null;
  /** Beta on and a tab open: ⌘⇧D and its palette command can act. */
  available: boolean;
  /**
   * While the Database view shows a tab: opens its data source's sheet (details + edit).
   * ⌘I calls it there instead of toggling the Session Inspector. Null elsewhere.
   */
  showActiveSource: (() => void) | null;
  /** The window's console transaction states; null while the beta is off. */
  txRegistry: DbTxRegistry | null;
  /**
   * Before turning the beta off: true when no grid change is pending or the user chose to
   * discard them, false on Cancel.
   */
  confirmDiscardAll(): Promise<boolean>;
}

const without = <T,>(r: Readonly<Record<string, T>>, id: string): Record<string, T> => {
  if (!(id in r)) return r as Record<string, T>;
  const next = { ...r };
  delete next[id];
  return next;
};
const withSet = (s: ReadonlySet<string>, id: string, on: boolean): Set<string> => {
  if (s.has(id) === on) return s as Set<string>;
  const next = new Set(s);
  if (on) next.add(id); else next.delete(id);
  return next;
};

const NO_PENDING_TABS: ReadonlySet<string> = new Set();
const noPendingTabs = () => NO_PENDING_TABS;

const treeStoreFor = (id: string) => new SchemaTreeStore({
  schemas: (offset) => api.listDbSchemas(id, offset),
  objects: (schema, kind, offset) => api.listDbObjects(id, schema, kind, offset),
  table: (schema, table) => api.describeDbTable(id, schema, table),
});

/**
 * Databases beta wiring for the app shell: the sidebar section, the Database
 * surface and its title-bar switch, the data source sheet, the pickers, the
 * delete confirmation and the ⌘K commands. While `enabled` is false nothing is
 * fetched, nothing renders, the surface is Sessions and no command is registered.
 *
 * Each data source gets one SchemaTreeStore, dropped when the source is
 * deleted, edited or disconnected. The store cannot abort its loads, so a
 * response still in flight lands in the dropped store and is never seen.
 *
 * Runs: one DbRunRegistry per window while the beta is on (the `db:result` listener and a
 * RunStore per tab, kept across tab switches). A tab's store is dropped when the tab closes,
 * here or in another window, when its data source is deleted or disconnected; the registry is
 * disposed when the beta goes off, on unmount and when the page goes away. A dropped store
 * cancels its run and ignores every late event. The registry also holds each result's pending
 * grid edits (dropped with the tab's runs); its `pendingTabs` puts a dot on those tabs.
 * Closing a tab, Disconnect and turning the beta off ask first while those tabs hold changes;
 * the delete confirmation says how many are lost.
 *
 * Transactions: one DbTxRegistry per window while the beta is on, with the same lifetime as the
 * run registry. Each workspace load seeds it (a new `transactions` object per load); the
 * registry keeps the higher seq per tab, so a load racing a `db:tx` event never goes back.
 */
/** A save the client didn't expect to reconnect did: the changes it dropped weren't asked about. */
const discardedMessage = (n: number): string =>
  (n === 1 ? '1 unsaved change was discarded' : `${n} unsaved changes were discarded`) + ' because the connection changed.';

export function useDatabasesUi(
  enabled: boolean,
  socket: Socket<ServerToClientEvents, ClientToServerEvents>,
  options: { shortcut?: string; windowId?: string; mcpServerEnabled?: boolean; onEnableMcp?: () => void } = {},
): DatabasesUi {
  const windowId = options.windowId ?? myWindowId;
  const db = useDataSources(enabled, socket);
  const { dataSources, create, update, remove } = db;
  const ws = useDbWorkspace(enabled, socket);
  const { tabs: wsTabs, connections, owners, transactions, openTab, closeTab, connect, disconnect } = ws;
  // Tabs whose data source is gone are dropped here, not when the workspace
  // reloads: a delete (here or in another window) updates the source list
  // first, and useDbSurface must move to a neighbour before `orphaned` sends
  // the window to Sessions. Skipped while the source list is loading or failed
  // (its contents can't be trusted then). Memoized, and the workspace's own
  // array when nothing is dropped: a copy per render makes useDbSurface
  // re-render forever.
  const sourcesKnown = !db.loading && (db.error === null || db.error === undefined);
  const tabs = useMemo(() => {
    if (!sourcesKnown) return wsTabs;
    const ids = new Set(dataSources.map((d) => d.id));
    return wsTabs.every((t) => ids.has(t.dataSourceId)) ? wsTabs : wsTabs.filter((t) => ids.has(t.dataSourceId));
  }, [wsTabs, dataSources, sourcesKnown]);
  const baseSurface = useDbSurface(enabled, tabs, !ws.loading);
  const { showSessions } = baseSurface;

  // Focus: entering the Database surface remembers what had focus (the
  // surface then focuses its active tab); leaving gives it back if still there.
  const surfaceNow = useRef(baseSurface.surface);
  useEffect(() => { surfaceNow.current = baseSurface.surface; });
  const focusBack = useRef<HTMLElement | null>(null);
  const rememberFocus = useCallback(() => {
    if (surfaceNow.current === 'database') return;
    const el = document.activeElement;
    focusBack.current = el instanceof HTMLElement && el !== document.body ? el : null;
  }, []);
  const { showDatabase: baseShowDatabase, toggle: baseToggle } = baseSurface;
  const showDatabase = useCallback((tabId?: string) => { rememberFocus(); baseShowDatabase(tabId); }, [rememberFocus, baseShowDatabase]);
  const toggle = useCallback(() => { rememberFocus(); baseToggle(); }, [rememberFocus, baseToggle]);
  useEffect(() => {
    if (baseSurface.surface === 'database') return;
    const el = focusBack.current;
    focusBack.current = null;
    if (el?.isConnected) el.focus();
  }, [baseSurface.surface]);
  const surface = { ...baseSurface, showDatabase, toggle };

  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [picking, setPicking] = useState<Picking>(null);
  const [pendingDelete, setPendingDelete] = useState<DataSourceView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [connecting, setConnecting] = useState<ReadonlySet<string>>(() => new Set());
  const [connectErrors, setConnectErrors] = useState<Readonly<Record<string, unknown>>>({});
  /** Sources that lost their connection: their tree waits for Connect instead of reconnecting by loading. */
  const [idle, setIdle] = useState<ReadonlySet<string>>(() => new Set());

  const connected = useMemo(() => new Set(connections.map((c) => c.dataSourceId)), [connections]);
  const connectedRef = useRef(connected);
  useEffect(() => { connectedRef.current = connected; });

  // ---- schema tree stores, one per data source ----
  const stores = useRef(new Map<string, SchemaTreeStore>());
  const [, storesChanged] = useReducer((n: number) => n + 1, 0);
  const dropStore = useCallback((id: string) => {
    if (stores.current.delete(id)) storesChanged();
  }, []);
  const storeOf = (id: string): SchemaTreeStore => {
    let s = stores.current.get(id);
    if (!s) { s = treeStoreFor(id); stores.current.set(id, s); }
    return s;
  };

  // A source that was connected and no longer is (Disconnect, idle close, an
  // edit or delete anywhere) gets a fresh tree next time.
  const wasConnected = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const lost = [...wasConnected.current].filter((id) => !connected.has(id));
    for (const id of lost) dropStore(id);
    wasConnected.current = connected;
    setIdle((prev) => {
      let next = prev;
      for (const id of lost) next = withSet(next, id, true);
      for (const id of prev) if (connected.has(id)) next = withSet(next, id, false);
      return next;
    });
  }, [connected, dropStore]);

  useEffect(() => {
    if (db.loading || db.error) return;
    const alive = new Set(dataSources.map((d) => d.id));
    for (const id of [...stores.current.keys()]) if (!alive.has(id)) dropStore(id);
  }, [dataSources, db.loading, db.error, dropStore]);

  useEffect(() => {
    if (enabled) return;
    stores.current.clear();
    wasConnected.current = new Set();
    setExpanded(new Set());
    setConnectErrors({});
    setIdle(new Set());
  }, [enabled]);

  // An expanded source that is neither connected, connecting nor failed would
  // read "Connecting…" forever: collapse it.
  useEffect(() => {
    setExpanded((prev) => {
      const stale = [...prev].filter((id) => !connected.has(id) && !connecting.has(id) && connectErrors[id] === undefined);
      if (stale.length === 0) return prev;
      const next = new Set(prev);
      for (const id of stale) next.delete(id);
      return next;
    });
  }, [connected, connecting, connectErrors]);

  // An agent's write that ran (MCP db_execute): one toast per write; an approved prod write that
  // didn't run after all gets a warning, since its card vanished as if it ran. Listening only
  // while the beta is on; the server emits nothing while it is off either.
  useEffect(() => {
    if (!enabled) return;
    const onActivity = (a: DbAgentActivity) => {
      pushToast(agentActivityMessage(a), a.notRun !== undefined ? 'warn' : 'ok');
    };
    socket.on('db:agent-activity', onActivity);
    return () => { socket.off('db:agent-activity', onActivity); };
  }, [enabled, socket]);

  // ---- run stores, one registry per window while enabled ----
  const [registry, setRegistry] = useState<DbRunRegistry | null>(null);
  const tabsRef = useRef(tabs);
  useEffect(() => { tabsRef.current = tabs; });
  useEffect(() => {
    if (!enabled) return;
    // A console write or DDL (an `ok` statement) may change a table's primary key: its source's
    // tree forgets the table details, so Copy as SQL UPDATE describes the table again.
    // A grid Submit names its data source itself: its tab may be closed by the time it applies.
    const r = new DbRunRegistry(socket, windowId, (tabId, dataSourceId) => {
      const id = dataSourceId ?? tabsRef.current.find((t) => t.id === tabId)?.dataSourceId;
      if (id) stores.current.get(id)?.forgetTables();
    });
    setRegistry(r);
    // A new socket or window id rebuilds the registry: every run and pending grid edit of the
    // old one is disposed without asking (it is the app's wiring changing, not a user action).
    // Closing the window cancels what its tabs are running.
    const onPageHide = () => r.dispose();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      r.dispose();
      setRegistry((cur) => (cur === r ? null : cur));
    };
  }, [enabled, socket, windowId]);

  // ---- console transactions, one registry per window while enabled ----
  const [txRegistry, setTxRegistry] = useState<DbTxRegistry | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const r = new DbTxRegistry(socket, windowId);
    setTxRegistry(r);
    // Like the run registry: a closing window stops listening and settles its in-flight acks.
    const onPageHide = () => r.dispose();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      r.dispose();
      setTxRegistry((cur) => (cur === r ? null : cur));
    };
  }, [enabled, socket, windowId]);
  useEffect(() => { txRegistry?.seed(transactions); }, [txRegistry, transactions]);
  // Transactions a crash lost: the server hands them to one workspace load only; each list is toasted once.
  const { lostTransactions } = ws;
  const toastedLost = useRef<string[] | undefined>(undefined);
  useEffect(() => {
    if (!lostTransactions || toastedLost.current === lostTransactions) return;
    toastedLost.current = lostTransactions;
    for (const name of lostTransactions) pushToast(txLostMessage(name), 'warn');
  }, [lostTransactions]);

  // Tabs with unsaved grid changes (dots in the strip and the sidebar).
  const subscribePending = useCallback((fn: () => void) => registry?.subscribePending(fn) ?? (() => {}), [registry]);
  const pendingTabIds = useSyncExternalStore(subscribePending, registry?.pendingTabs ?? noPendingTabs);
  // Stable per registry: each tab's `edits` callback (and its results' editing) stays the same.
  const editsFor = useCallback(
    (tabId: string, runId: string, index: number, dataSourceId: string): EditStore => {
      if (!registry) throw new Error('The run registry is gone.');
      return registry.editsFor(tabId, runId, index, dataSourceId);
    },
    [registry],
  );
  const registryRef = useRef(registry);
  useEffect(() => { registryRef.current = registry; });
  /**
   * Frees the run stores of tabs that are closed or whose results can't load more (Disconnect):
   * their runs are cancelled and their listeners removed. A later storeFor starts a fresh store.
   */
  const dropRuns = useCallback((tabIds: readonly string[]) => {
    const r = registryRef.current;
    if (r) for (const id of tabIds) r.drop(id);
  }, []);
  const sourceTabIds = useCallback(
    (dataSourceId: string) => tabsRef.current.filter((t) => t.dataSourceId === dataSourceId).map((t) => t.id),
    [],
  );
  const dropSourceRuns = useCallback((dataSourceId: string) => {
    dropRuns(sourceTabIds(dataSourceId));
  }, [dropRuns, sourceTabIds]);
  /** The pending grid changes of these tabs (every tab when none are given). */
  const pendingOf = useCallback((tabIds?: readonly string[]) => registryRef.current?.pendingCount(tabIds) ?? 0, []);
  /** A Submit of one of these tabs (every tab when none are given) is in flight. */
  const submittingOf = useCallback((tabIds?: readonly string[]) => registryRef.current?.submitting(tabIds) ?? false, []);
  /** The guard's scope for some tabs: their pending count and Submits, read when asked and on Discard. */
  const scopeOf = useCallback((tabIds: () => readonly string[] | undefined) => ({
    count: () => pendingOf(tabIds()),
    submitting: () => submittingOf(tabIds()),
  }), [pendingOf, submittingOf]);
  const { guard, sheet: discardSheet } = useDiscardGuard(() => 0);
  // A tab that left the list (closed in another window, its source deleted) drops its runs, and
  // its pending grid edits, without asking: nothing in this window closed it.
  const listedTabs = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const now = new Set(tabs.map((t) => t.id));
    dropRuns([...listedTabs.current].filter((id) => !now.has(id)));
    listedTabs.current = now;
  }, [tabs, dropRuns]);

  // ---- actions ----
  const connectSource = useCallback(async (id: string): Promise<boolean> => {
    setConnectErrors((p) => without(p, id));
    setConnecting((p) => withSet(p, id, true));
    try {
      await connect(id);
      return true;
    } catch (err) {
      setConnectErrors((p) => ({ ...p, [id]: err }));
      return false;
    } finally {
      setConnecting((p) => withSet(p, id, false));
    }
  }, [connect]);

  const toggleExpand = useCallback((ds: DataSourceView) => {
    if (expanded.has(ds.id)) {
      setExpanded((p) => withSet(p, ds.id, false));
      setConnectErrors((p) => without(p, ds.id));
      return;
    }
    setExpanded((p) => withSet(p, ds.id, true));
    if (!connectedRef.current.has(ds.id)) void connectSource(ds.id);
  }, [expanded, connectSource]);

  const openAndShow = useCallback(async (r: DbOpenTabRequest) => {
    try {
      const tab = await openTab(r);
      showDatabase(tab.id);
    } catch (err) {
      toastError(err, r.kind === 'console' ? 'Couldn’t open a console' : 'Couldn’t open the table');
    }
  }, [openTab, showDatabase]);

  const newConsole = useCallback(async (ds: DataSourceView) => {
    if (!connectedRef.current.has(ds.id)) {
      // Connect first; a failure shows under the expanded source with Retry.
      if (!(await connectSource(ds.id))) {
        setExpanded((p) => withSet(p, ds.id, true));
        return;
      }
    }
    await openAndShow({ dataSourceId: ds.id, kind: 'console' });
  }, [connectSource, openAndShow]);

  const closeNow = useCallback((tab: DbTab) => {
    // Moving off a closed active tab is useDbSurface's job (nextActiveTab).
    closeTab(tab.id).then(() => dropRuns([tab.id]), (err: unknown) => toastError(err, 'Couldn’t close the tab'));
  }, [closeTab, dropRuns]);

  // Closing a console whose transaction is open asks Commit / Roll back / Cancel (after the
  // pending-changes question). The question belongs to the transaction it was asked about (its
  // `since`): if that one ends some other way (the toolbar, a lost connection), the sheet goes
  // and the tab closes as if nothing had been open. Only an ok answer closes the tab.
  // `elsewhere`: the console belongs to another window, so only that window can end its transaction (Minor 3).
  const [txClose, setTxClose] = useState<{ tab: DbTab; since: number | null; elsewhere?: boolean } | null>(null);
  /** The end in flight, if any. */
  const [txEnding, setTxEnding] = useState<'commit' | 'rollback' | null>(null);
  // Read by the sheet's handlers in the same click (the alt button calls onCancel right after).
  const txEndingRef = useRef(false);
  const txRegistryRef = useRef(txRegistry);
  useEffect(() => { txRegistryRef.current = txRegistry; });
  const askedTx = useTx(txRegistry, txClose?.tab.id ?? '');
  useEffect(() => {
    if (!txClose || txEnding) return;
    // The beta went off or the tab left the list (closed elsewhere, its source deleted): just drop the question.
    if (!txRegistry || !tabs.some((t) => t.id === txClose.tab.id)) { setTxClose(null); return; }
    if (askedTx.open && askedTx.since === txClose.since) return;
    setTxClose(null);
    if (!askedTx.open) closeNow(txClose.tab);
  }, [txClose, txEnding, txRegistry, tabs, askedTx, closeNow]);

  const ownersRef = useRef(owners);
  useEffect(() => { ownersRef.current = owners; });
  const closeDbTab = useCallback((tab: DbTab) => guard(() => {
    const tx = txRegistryRef.current?.get(tab.id);
    const owner = ownersRef.current[tab.id];
    if (tab.kind === 'console' && tx?.open) setTxClose({ tab, since: tx.since, ...(owner !== undefined && owner !== windowId ? { elsewhere: true } : {}) });
    else closeNow(tab);
  }, { ...scopeOf(() => [tab.id]), message: CLOSE_TAB_MESSAGE }), [guard, scopeOf, closeNow, windowId]);

  const endAndClose = useCallback((action: 'commit' | 'rollback') => {
    const r = txRegistryRef.current;
    if (!txClose || !r || txEndingRef.current) return;
    const { tab, since } = txClose;
    // The answer is about the transaction asked about: if it is no longer the open one, send nothing.
    const cur = r.get(tab.id);
    if (!cur.open || cur.since !== since) { setTxClose(null); return; }
    txEndingRef.current = true;
    setTxEnding(action);
    // The sheet is the prod confirmation: Commit goes out confirmed. The server checks `since` too.
    void r.end(tab.id, action, { confirmed: action === 'commit' ? true : undefined, since }).then((a) => {
      txEndingRef.current = false;
      setTxEnding(null);
      setTxClose(null);
      if (a.ok) closeNow(tab);
      else toastError(new Error('error' in a ? a.error : ''), action === 'commit' ? 'Couldn’t commit the transaction' : 'Couldn’t roll back the transaction');
    });
  }, [txClose, closeNow]);
  const cancelTxClose = useCallback(() => { if (!txEndingRef.current) setTxClose(null); }, []);

  // Turning the beta off rolls back every open console transaction (I3): asked in one sheet with
  // the pending grid changes, if any. A Submit in flight still refuses (the guard says why).
  const [betaOffAsk, setBetaOffAsk] = useState<{ tx: number; changes: number } | null>(null);
  /** The pending answer of the open beta-off question; settled once. */
  const betaOffResolve = useRef<((ok: boolean) => void) | null>(null);
  const settleBetaOff = useCallback((ok: boolean) => {
    const resolve = betaOffResolve.current;
    betaOffResolve.current = null;
    setBetaOffAsk(null);
    resolve?.(ok);
  }, []);
  const confirmDiscardAll = useCallback((): Promise<boolean> => new Promise((resolve) => {
    const scope = scopeOf(() => undefined);
    const tx = txRegistryRef.current?.openCount() ?? 0;
    if (tx === 0 || scope.submitting()) {
      guard(() => resolve(true), { ...scope, message: BETA_OFF_MESSAGE, onCancel: () => resolve(false) });
      return;
    }
    // One question at a time: an earlier one still open counts as cancelled.
    settleBetaOff(false);
    betaOffResolve.current = resolve;
    setBetaOffAsk({ tx, changes: scope.count() });
  }), [guard, scopeOf, settleBetaOff]);
  // The beta went off some other way (another window): the question is moot.
  useEffect(() => { if (!enabled) settleBetaOff(false); }, [enabled, settleBetaOff]);
  const answerBetaOff = useCallback((ok: boolean) => {
    // A Submit that started while asking: its answer decides what is left.
    if (ok && submittingOf(undefined)) { pushToast(SAVING_MESSAGE, 'warn'); settleBetaOff(false); return; }
    settleBetaOff(ok);
  }, [submittingOf, settleBetaOff]);

  const doDisconnect = useCallback(async (ds: DataSourceView) => {
    try {
      await disconnect(ds.id);
      setExpanded((p) => withSet(p, ds.id, false));
      setIdle((p) => withSet(p, ds.id, true));
      dropStore(ds.id);
      // The server closed the sessions: their results can't load more.
      dropSourceRuns(ds.id);
    } catch (err) {
      toastError(err, 'Couldn’t disconnect');
    }
  }, [disconnect, dropStore, dropSourceRuns]);
  const disconnectSource = useCallback((ds: DataSourceView) => guard(
    () => { void doDisconnect(ds); },
    { ...scopeOf(() => sourceTabIds(ds.id)), message: DISCONNECT_MESSAGE },
  ), [guard, scopeOf, sourceTabIds, doDisconnect]);

  // A save the server will reconnect for (needsReconnect, mirrored) drops the source's runs and
  // grid edits: it asks first. The PUT's `reconnected` decides what is actually dropped.
  // null: the user kept the changes, so nothing was saved and the sheet stays open.
  const sourcesRef = useRef(dataSources);
  useEffect(() => { sourcesRef.current = dataSources; });
  const updateSource = useCallback((id: string, input: DataSourceInput) => new Promise<DataSourceView | null>((resolve, reject) => {
    const before = sourcesRef.current.find((d) => d.id === id);
    /** `asked`: the user agreed to lose the changes first; otherwise a reconnect is said after. */
    const save = async (asked: boolean) => {
      const { reconnected, ...ds } = await update(id, input);
      dropStore(id);
      if (reconnected) {
        const lost = asked ? 0 : pendingOf(sourceTabIds(id));
        dropSourceRuns(id);
        if (lost > 0) pushToast(discardedMessage(lost), 'warn');
      }
      return ds;
    };
    if (before && !saveReconnects(before, input)) { save(false).then(resolve, reject); return; }
    guard(() => { save(true).then(resolve, reject); }, {
      ...scopeOf(() => sourceTabIds(id)),
      message: RECONNECT_MESSAGE,
      onCancel: () => resolve(null),
    });
  }), [update, dropStore, dropSourceRuns, pendingOf, guard, scopeOf, sourceTabIds]);

  const openNew = useCallback(() => setSheet((p) => ({ opening: (p?.opening ?? 0) + 1 })), []);
  const openEdit = useCallback((ds: DataSourceView) => setSheet((p) => ({ initial: ds, opening: (p?.opening ?? 0) + 1 })), []);
  const openTest = useCallback(
    (ds: DataSourceView) => setSheet((p) => ({ initial: ds, autoTest: true, opening: (p?.opening ?? 0) + 1 })),
    [],
  );

  const commands = useMemo<readonly Command[]>(() => (enabled ? [
    {
      id: 'database:new',
      title: 'New data source…',
      category: 'Beta',
      keywords: 'database mysql connection add data source',
      icon: Database,
      source: 'database',
      run: openNew,
    },
    {
      id: 'database:edit',
      title: 'Edit data source…',
      category: 'Beta',
      keywords: 'database mysql connection change data source',
      icon: Database,
      source: 'database',
      when: dataSources.length > 0,
      run: () => {
        if (dataSources.length === 1) openEdit(dataSources[0]);
        else setPicking('edit');
      },
    },
    {
      id: 'database:switch',
      title: 'Switch to database tab…',
      category: 'Beta',
      keywords: 'database mysql tab table console go',
      icon: Database,
      source: 'database',
      when: tabs.length > 0,
      run: () => {
        if (tabs.length === 1) showDatabase(tabs[0].id);
        else setPicking('tab');
      },
    },
    {
      id: 'database:new-console',
      title: 'New console…',
      category: 'Beta',
      keywords: 'database mysql sql query console open',
      icon: SquareTerminal,
      source: 'database',
      when: dataSources.length > 0,
      run: () => {
        if (dataSources.length === 1) void newConsole(dataSources[0]);
        else setPicking('console');
      },
    },
  ] : []), [enabled, dataSources, tabs, openNew, openEdit, showDatabase, newConsole]);
  useRegisterCommands('database', commands);

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    setDeleting(true);
    try {
      await remove(id);
      dropStore(id);
      dropSourceRuns(id);
      setExpanded((p) => withSet(p, id, false));
      setConnectErrors((p) => without(p, id));
      setIdle((p) => withSet(p, id, false));
      pushToast(`Deleted ${pendingDelete.name}`, 'ok');
      setPendingDelete(null);
    } catch (err) {
      toastError(err, 'Couldn’t delete the data source');
    } finally {
      setDeleting(false);
    }
  };

  const onDatabase = surface.surface === 'database';
  const activeTab = onDatabase ? tabs.find((t) => t.id === surface.activeTabId) : undefined;
  const activeDs = activeTab && dataSources.find((d) => d.id === activeTab.dataSourceId);
  const listsLoading = db.loading || ws.loading;
  const listsError = db.error ?? ws.error;
  // Both lists loaded and the tab's data source isn't there: nothing to show.
  const orphaned = onDatabase && !activeDs && !listsLoading && (listsError === null || listsError === undefined);
  useEffect(() => { if (orphaned) showSessions(); }, [orphaned, showSessions]);

  if (!enabled) return { section: null, overlays: null, surface, databaseView: null, switcher: null, available: false, showActiveSource: null, confirmDiscardAll, txRegistry: null };

  const section = (
    <DatabasesSection
      dataSources={dataSources}
      error={db.error}
      onRetry={() => { void db.reload(); }}
      onNew={openNew}
      onEdit={openEdit}
      onTest={openTest}
      onDelete={setPendingDelete}
      connections={connections}
      tabs={tabs}
      activeTabId={onDatabase ? surface.activeTabId : null}
      pendingTabIds={pendingTabIds}
      expanded={expanded}
      connectErrors={connectErrors}
      onToggleExpand={toggleExpand}
      onRetryConnect={(ds) => { void connectSource(ds.id); }}
      onOpenTab={(t) => showDatabase(t.id)}
      onCloseTab={closeDbTab}
      onNewConsole={(ds) => { void newConsole(ds); }}
      onDisconnect={disconnectSource}
    />
  );

  let databaseView: ReactNode = null;
  if (activeTab && activeDs && registry) {
    const dsId = activeDs.id;
    databaseView = (
      <DatabaseSurface
        tabs={tabs}
        dataSources={dataSources}
        activeTab={activeTab}
        pendingTabIds={pendingTabIds}
        dataSource={activeDs}
        connection={connections.find((c) => c.dataSourceId === activeDs.id)}
        treeStore={storeOf(activeDs.id)}
        // storeFor in render only looks up (or creates once) a tab's store; dropRuns frees it.
        storeFor={(tabId) => registry.storeFor(tabId)}
        editsFor={editsFor}
        owners={owners}
        windowId={windowId}
        transactions={txRegistry ?? undefined}
        onSelectTab={(t) => showDatabase(t.id)}
        onCloseTab={closeDbTab}
        onOpenTable={(schema, table) => { void openAndShow({ dataSourceId: activeDs.id, kind: 'table', schema, table }); }}
        onNewConsole={() => { void newConsole(activeDs); }}
        tree={idle.has(dsId) ? {
          state: 'idle',
          onConnect: () => { void connectSource(dsId); },
          connecting: connecting.has(dsId),
          error: connectErrors[dsId],
        } : undefined}
      />
    );
  } else if (onDatabase && (listsLoading || (activeTab && activeDs))) {
    // The window restored the Database surface before its tabs or data sources loaded
    // (or, for one render, before its run registry exists).
    databaseView = <DatabaseSurfaceLoading />;
  } else if (onDatabase && listsError !== null && listsError !== undefined) {
    databaseView = (
      <DatabaseSurfaceError
        error={listsError}
        onRetry={() => { void db.reload(); void ws.reload(); }}
        onBack={showSessions}
      />
    );
  }

  const switcher = (
    <SurfaceSwitch
      surface={surface.surface}
      tabCount={tabs.length}
      onSessions={showSessions}
      onDatabase={() => showDatabase()}
      shortcut={options.shortcut}
    />
  );

  // The confirmation is modal: nothing changes the count while it is open.
  const deleteLost = pendingDelete ? pendingOf(sourceTabIds(pendingDelete.id)) : 0;
  const deleteMessage = deleteLost > 0
    ? `Its saved password is removed from the Keychain, and ${deleteLost} unsaved ${deleteLost === 1 ? 'change' : 'changes'} in its tabs are lost too. This can’t be undone.`
    : 'Its saved password is removed from the Keychain too. This can’t be undone.';

  const txCloseDs = txClose ? dataSources.find((d) => d.id === txClose.tab.dataSourceId) : undefined;

  const overlays = (
    <>
      {sheet && (
        <DataSourceSheet
          // A new key per opening: the form starts from `initial` every time,
          // and Test Connection on the source already open runs the test again.
          key={`${sheet.initial?.id ?? 'new'}:${sheet.opening}`}
          initial={sheet.initial}
          autoTest={sheet.autoTest}
          mcpServerEnabled={options.mcpServerEnabled === true}
          onEnableMcp={options.onEnableMcp}
          create={create}
          update={updateSource}
          onClose={() => setSheet(null)}
          // A new Argus-key source reopens in edit mode: its public key (made by the save) shows
          // with Copy, ready for the bastion. Every other save closes the sheet.
          onSaved={(ds) => setSheet((p) => (p && !p.initial && ds.ssh?.keySource === 'argus'
            ? { initial: ds, opening: p.opening + 1 }
            : null))}
        />
      )}
      {(picking === 'edit' || picking === 'console') && (
        <DataSourcePicker
          dataSources={dataSources}
          title={picking === 'edit' ? 'Edit data source' : 'New console'}
          onClose={() => setPicking(null)}
          onPick={(ds) => {
            setPicking(null);
            if (picking === 'edit') openEdit(ds);
            else void newConsole(ds);
          }}
        />
      )}
      {picking === 'tab' && (
        <DbTabPicker
          tabs={tabs}
          dataSources={dataSources}
          onClose={() => setPicking(null)}
          onPick={(t) => { setPicking(null); showDatabase(t.id); }}
        />
      )}
      <AlertSheet
        isOpen={!!pendingDelete}
        title={`Delete “${pendingDelete?.name ?? ''}”?`}
        message={deleteMessage}
        confirmLabel="Delete"
        confirmDestructive
        confirmLoading={deleting}
        focusCancel={deleteLost > 0}
        onConfirm={() => { void confirmDelete(); }}
        onCancel={() => setPendingDelete(null)}
      />
      {discardSheet}
      <AlertSheet
        isOpen={!!betaOffAsk}
        title="Turn off the Databases beta?"
        message={betaOffAsk ? betaOffMessage(betaOffAsk.tx, betaOffAsk.changes) : ''}
        confirmLabel="Roll back and turn off"
        confirmDestructive
        focusCancel
        onConfirm={() => answerBetaOff(true)}
        onCancel={() => answerBetaOff(false)}
      />
      <AlertSheet
        isOpen={!!txClose}
        title={`Close “${txClose?.tab.title ?? ''}”?`}
        message={txClose?.elsewhere
          ? `A transaction on ${txCloseDs?.name ?? ''} is still open. Commit or roll back from the window that has this console.`
          : `A transaction on ${txCloseDs?.name ?? ''} is still open. Commit it or roll it back to close the console.`}
        acknowledgeOnly={txClose?.elsewhere === true}
        confirmLabel="Commit and close"
        confirmDestructive={txCloseDs?.color === 'prod'}
        confirmLoading={txEnding === 'commit'}
        altLoading={txEnding === 'rollback'}
        focusCancel
        onConfirm={() => endAndClose('commit')}
        altAction={{ label: 'Roll back and close', onClick: () => endAndClose('rollback') }}
        onCancel={cancelTxClose}
      />
    </>
  );

  const showActiveSource = activeDs ? () => openEdit(activeDs) : null;

  return { section, overlays, surface, databaseView, switcher, available: tabs.length > 0, showActiveSource, confirmDiscardAll, txRegistry };
}

/** The beta-off question when console transactions are open (I3), with the grid changes lost too, if any. */
export function betaOffMessage(tx: number, changes: number): string {
  const txs = tx === 1 ? '1 open transaction' : `${tx} open transactions`;
  const lost = changes > 0 ? ` and loses ${changes === 1 ? '1 unsaved change' : `${changes} unsaved changes`}` : '';
  return `Turning off the Databases beta rolls back ${txs}${lost}.`;
}

/** The toast for a `db:agent-activity` event. DDL and the like report 0 rows: say it ran. */
export function agentActivityMessage(a: DbAgentActivity): string {
  if (a.notRun !== undefined) return `${a.sessionName}’s approved write to ${a.dataSourceName} didn’t run: ${a.notRun}`;
  if (a.affectedRows === 0) return `${a.sessionName} ran a write on ${a.dataSourceName}`;
  return `${a.sessionName} changed ${a.affectedRows === 1 ? '1 row' : `${a.affectedRows} rows`} in ${a.dataSourceName}`;
}
