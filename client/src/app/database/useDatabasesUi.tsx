import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Database, SquareTerminal } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  ClientToServerEvents, DataSourceInput, DataSourceView, DbOpenTabRequest, DbTab, ServerToClientEvents,
} from '@argus/shared';
import { useDataSources } from '../../hooks/useDataSources.js';
import { useDbWorkspace } from '../../hooks/useDbWorkspace.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { toastError } from '../../errors/toastError.js';
import { api } from '../../services/api.js';
import { SurfaceSwitch } from '../ui/SurfaceSwitch.js';
import { DatabasesSection } from './DatabasesSection.js';
import { DataSourceSheet } from './DataSourceSheet.js';
import { DataSourcePicker, DbTabPicker } from './DataSourcePicker.js';
import { DatabaseSurface, DatabaseSurfaceLoading } from './DatabaseSurface.js';
import { SchemaTreeStore } from './schemaTreeStore.js';
import { useDbSurface } from './useDbSurface.js';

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
 */
export function useDatabasesUi(
  enabled: boolean,
  socket: Socket<ServerToClientEvents, ClientToServerEvents>,
  options: { shortcut?: string } = {},
): DatabasesUi {
  const db = useDataSources(enabled, socket);
  const { dataSources, create, update, remove } = db;
  const ws = useDbWorkspace(enabled, socket);
  const { tabs, connections, openTab, closeTab, connect, disconnect } = ws;
  // `tabs` goes in as is: a copy per render makes useDbSurface re-render forever.
  const surface = useDbSurface(enabled, tabs, !ws.loading);
  const { showDatabase, showSessions } = surface;

  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [picking, setPicking] = useState<Picking>(null);
  const [pendingDelete, setPendingDelete] = useState<DataSourceView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [connecting, setConnecting] = useState<ReadonlySet<string>>(() => new Set());
  const [connectErrors, setConnectErrors] = useState<Readonly<Record<string, unknown>>>({});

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
    for (const id of wasConnected.current) if (!connected.has(id)) dropStore(id);
    wasConnected.current = connected;
  }, [connected, dropStore]);

  useEffect(() => {
    if (db.loading || db.error) return;
    const alive = new Set(dataSources.map((d) => d.id));
    for (const id of [...stores.current.keys()]) if (!alive.has(id)) dropStore(id);
  }, [dataSources, db.loading, db.error, dropStore]);

  useEffect(() => {
    if (enabled) return;
    stores.current.clear();
    setExpanded(new Set());
    setConnectErrors({});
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

  const closeDbTab = useCallback(async (tab: DbTab) => {
    // Moving off a closed active tab is useDbSurface's job (nextActiveTab).
    try { await closeTab(tab.id); } catch (err) { toastError(err, 'Couldn’t close the tab'); }
  }, [closeTab]);

  const disconnectSource = useCallback(async (ds: DataSourceView) => {
    try {
      await disconnect(ds.id);
      setExpanded((p) => withSet(p, ds.id, false));
      dropStore(ds.id);
    } catch (err) {
      toastError(err, 'Couldn’t disconnect');
    }
  }, [disconnect, dropStore]);

  const updateSource = useCallback(async (id: string, input: DataSourceInput) => {
    const ds = await update(id, input);
    dropStore(id);
    return ds;
  }, [update, dropStore]);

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
      setExpanded((p) => withSet(p, id, false));
      setConnectErrors((p) => without(p, id));
      pushToast(`Deleted ${pendingDelete.name}`, 'ok');
      setPendingDelete(null);
    } catch (err) {
      toastError(err, 'Couldn’t delete the data source');
    } finally {
      setDeleting(false);
    }
  };

  if (!enabled) return { section: null, overlays: null, surface, databaseView: null, switcher: null, available: false };

  const onDatabase = surface.surface === 'database';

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
      expanded={expanded}
      connectErrors={connectErrors}
      onToggleExpand={toggleExpand}
      onRetryConnect={(ds) => { void connectSource(ds.id); }}
      onOpenTab={(t) => showDatabase(t.id)}
      onCloseTab={(t) => { void closeDbTab(t); }}
      onNewConsole={(ds) => { void newConsole(ds); }}
      onDisconnect={(ds) => { void disconnectSource(ds); }}
    />
  );

  let databaseView: ReactNode = null;
  if (onDatabase) {
    const activeTab = tabs.find((t) => t.id === surface.activeTabId);
    const activeDs = activeTab && dataSources.find((d) => d.id === activeTab.dataSourceId);
    databaseView = activeTab && activeDs ? (
      <DatabaseSurface
        tabs={tabs}
        dataSources={dataSources}
        activeTab={activeTab}
        dataSource={activeDs}
        connection={connections.find((c) => c.dataSourceId === activeDs.id)}
        treeStore={storeOf(activeDs.id)}
        onSelectTab={(t) => showDatabase(t.id)}
        onCloseTab={(t) => { void closeDbTab(t); }}
        onOpenTable={(schema, table) => { void openAndShow({ dataSourceId: activeDs.id, kind: 'table', schema, table }); }}
        onNewConsole={() => { void newConsole(activeDs); }}
      />
    ) : (
      // The window restored the Database surface before its tabs or data sources loaded.
      <DatabaseSurfaceLoading />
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

  const overlays = (
    <>
      {sheet && (
        <DataSourceSheet
          // A new key per opening: the form starts from `initial` every time,
          // and Test Connection on the source already open runs the test again.
          key={`${sheet.initial?.id ?? 'new'}:${sheet.opening}`}
          initial={sheet.initial}
          autoTest={sheet.autoTest}
          create={create}
          update={updateSource}
          onClose={() => setSheet(null)}
          onSaved={() => setSheet(null)}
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
        message="Its saved password is removed from the Keychain too. This can’t be undone."
        confirmLabel="Delete"
        confirmDestructive
        confirmLoading={deleting}
        onConfirm={() => { void confirmDelete(); }}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );

  return { section, overlays, surface, databaseView, switcher, available: tabs.length > 0 };
}
