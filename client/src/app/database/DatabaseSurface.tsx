import { useEffect, useMemo, useRef, useState } from 'react';
import { Plug, Unplug } from 'lucide-react';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { EmptyState, ErrorState, InlineErrorState, LoadingState } from '../../components/primitives/States.js';
import { Button } from '../../components/primitives/Button.js';
import { Row, Stack, Text } from '../../components/primitives/Layout.js';
import { useOverlaySuppression } from '../../hooks/useOverlaySuppression.js';
import { ConsoleTab } from './ConsoleTab.js';
import { DbTabStrip } from './DbTabStrip.js';
import { SchemaTree } from './SchemaTree.js';
import { TableTab } from './TableTab.js';
import { effectiveTls } from './dataSourceForm.js';
import type { RunStore } from './runStore.js';
import type { EditStore } from './editStore.js';
import type { SchemaTreeStore } from './schemaTreeStore.js';
import type { DbTxRegistry } from './txStore.js';

interface DatabaseSurfaceProps {
  /** Every open tab, from every data source (the strip lists them all). */
  tabs: DbTab[];
  /** Names and prod tint for the strip. */
  dataSources: DataSourceView[];
  activeTab: DbTab;
  /** Tabs with unsaved grid changes (the window's DbRunRegistry `pendingTabs`): dots in the strip. */
  pendingTabIds: ReadonlySet<string>;
  /** The active tab's data source. */
  dataSource: DataSourceView;
  /** Its live connection; the footer's server version stays blank without one. */
  connection?: DbConnectionState;
  /** The active data source's schema tree. */
  treeStore: SchemaTreeStore;
  /** A tab's results (the window's DbRunRegistry keeps them across tab switches). */
  storeFor: (tabId: string) => RunStore;
  /** The pending grid changes of result `index` of a tab's run (bound to the tab's data source). */
  editsFor: (tabId: string, runId: string, index: number, dataSourceId: string) => EditStore;
  /** The window that owns each console (workspace `owners`). */
  owners: Readonly<Record<string, string>>;
  /** This window's id. */
  windowId: string;
  /** The window's console transactions (Commit / Roll back in each console's toolbar). */
  transactions?: DbTxRegistry;
  onSelectTab: (tab: DbTab) => void;
  onCloseTab: (tab: DbTab) => void;
  onOpenTable: (schema: string, table: string) => void;
  onNewConsole: () => void;
  /**
   * `idle`: the data source was disconnected; the tree waits for Connect
   * instead of loading (a load would quietly reconnect). Default: live.
   */
  tree?: TreeMode;
}

export type TreeMode =
  | { state: 'live' }
  | { state: 'idle'; onConnect: () => void; connecting?: boolean; error?: unknown };

/**
 * Databases beta: the Database surface, laid over the still-mounted Sessions
 * surface. The tab strip on top, a breadcrumb for the active tab (tinted red
 * with PROD for a prod source), the schema tree beside the tab body, and a
 * status row. Native terminal overlays are hidden while it is mounted.
 *
 * A table tab's body is keyed by the tab: switching remounts it, and its rows stay in the run
 * store. A console's body stays mounted once visited (DataGrip parity: the editor keeps its undo
 * history, cursor and scroll), hidden with visibility + inert like the Sessions surface; only the
 * active one is `visible` (it claims ownership, F14, and owns the palette commands). A closed
 * console's body is freed. Leaving the surface unmounts them all.
 */
export function DatabaseSurface({
  tabs, dataSources, activeTab, pendingTabIds, dataSource, connection, treeStore, storeFor, editsFor, owners, windowId, transactions,
  onSelectTab, onCloseTab, onOpenTable, onNewConsole, tree = { state: 'live' },
}: DatabaseSurfaceProps) {
  useOverlaySuppression('all');
  // Copy as SQL UPDATE reads table keys from the tree; a disconnected source's tree loads
  // nothing (a load would quietly reconnect).
  const detailTree = tree.state === 'live' ? treeStore : undefined;
  // Consoles visited while on this surface, in visit order; a closed one drops out.
  const [visited, setVisited] = useState<readonly string[]>([]);
  let mounted = visited.filter((id) => tabs.some((t) => t.id === id && t.kind === 'console'));
  if (activeTab.kind === 'console' && !mounted.includes(activeTab.id)) mounted = [...mounted, activeTab.id];
  if (mounted.length !== visited.length || mounted.some((id, i) => id !== visited[i])) setVisited(mounted);
  const rootRef = useRef<HTMLDivElement>(null);
  // One `edits` callback per tab, stable while the tab list and editsFor are (the parent
  // memoizes editsFor on its registry): the tabs memoize their editing on it.
  const editsByTab = useMemo(
    () => new Map(tabs.map((t) => [t.id, (runId: string, index: number): EditStore => editsFor(t.id, runId, index, t.dataSourceId)])),
    [tabs, editsFor],
  );
  // On the way in, focus lands on the active tab (or the tree without one).
  useEffect(() => {
    const el = rootRef.current;
    const target = el?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?? el?.querySelector<HTMLElement>('.argus-db-tree-pane button, .argus-db-tree-pane [tabindex="0"]');
    target?.focus();
  }, []);
  const prod = dataSource.color === 'prod';
  const isTable = activeTab.kind === 'table';
  const crumbs = (isTable
    ? [dataSource.name, activeTab.schema, activeTab.table ?? activeTab.title]
    : [dataSource.name, activeTab.title]).filter((c): c is string => !!c);
  const selected = isTable && activeTab.schema ? { schema: activeTab.schema, table: activeTab.table } : undefined;
  const version = connection?.serverVersion;

  return (
    <div className="argus-db-surface" data-testid="database-surface" ref={rootRef}>
      <DbTabStrip
        tabs={tabs}
        dataSources={dataSources}
        activeTabId={activeTab.id}
        pendingTabIds={pendingTabIds}
        onSelect={onSelectTab}
        onClose={onCloseTab}
      />
      <Row gap={2} className="argus-db-crumbs" data-testid="db-breadcrumb" data-prod={prod || undefined}>
        <Text truncate mono size="small">{crumbs.join(' › ')}</Text>
        {prod && <span className="argus-db-prod">PROD</span>}
      </Row>
      <div className="argus-db-body">
        <aside className="argus-db-tree-pane">
          {tree.state === 'idle' ? (
            <div className="argus-db-tree-idle">
              {tree.error !== undefined && tree.error !== null ? (
                <InlineErrorState error={tree.error} fallbackTitle="Couldn’t connect" onRetry={tree.onConnect} />
              ) : (
                <EmptyState
                  icon={Unplug}
                  title="Disconnected"
                  hint={`Connect to browse the schemas of ${dataSource.name}.`}
                  action={(
                    <Button variant="outline" size="sm" icon={Plug} loading={tree.connecting} onClick={tree.onConnect}>
                      Connect
                    </Button>
                  )}
                />
              )}
            </div>
          ) : (
            <SchemaTree
              dataSource={dataSource}
              store={treeStore}
              selected={selected}
              onOpenTable={onOpenTable}
              onNewConsole={onNewConsole}
            />
          )}
        </aside>
        <div className="argus-db-tab-body" role="tabpanel" aria-label={activeTab.title}>
          {isTable && (
            <TableTab
              key={activeTab.id} tab={activeTab} dataSource={dataSource} store={storeFor(activeTab.id)} paused={tree.state === 'idle'} tree={detailTree}
              edits={editsByTab.get(activeTab.id)}
            />
          )}
          {mounted.map((id) => {
            const tab = tabs.find((t) => t.id === id);
            const ds = tab && dataSources.find((d) => d.id === tab.dataSourceId);
            if (!tab || !ds) return null;
            const shown = id === activeTab.id;
            return (
              <div key={id} className="argus-db-console-slot" data-testid="db-console-slot" data-hidden={!shown || undefined} inert={!shown || undefined}>
                <ConsoleTab
                  tab={tab} dataSource={ds} owner={owners[id]} store={storeFor(id)} windowId={windowId} visible={shown}
                  edits={editsByTab.get(id)} transactions={transactions}
                  // treeStore is the active source's tree: a console of another source gets none.
                  tree={ds.id === dataSource.id ? detailTree : undefined}
                />
              </div>
            );
          })}
        </div>
      </div>
      <Row gap={2} className="argus-db-statusrow" data-testid="db-status">
        <Text size="caption" tone="muted" mono truncate>
          {`${dataSource.ssh ? `SSH ${dataSource.ssh.user}@${dataSource.ssh.host}:${dataSource.ssh.port} → ` : ''}${dataSource.user}@${dataSource.host}:${dataSource.port} · ${version ? `MySQL ${version}` : 'MySQL'} · TLS ${effectiveTls(dataSource)}`}
        </Text>
      </Row>
    </div>
  );
}

/** The Database surface while its tabs or data sources are still loading. */
export function DatabaseSurfaceLoading() {
  useOverlaySuppression('all');
  return (
    <div className="argus-db-surface" data-testid="database-surface">
      <LoadingState label="Loading" />
    </div>
  );
}

/** The Database surface when its tabs or data sources couldn’t load. */
export function DatabaseSurfaceError({ error, onRetry, onBack }: {
  error: unknown;
  onRetry: () => void;
  onBack: () => void;
}) {
  useOverlaySuppression('all');
  return (
    <div className="argus-db-surface" data-testid="database-surface">
      <Stack gap={3} align="center" grow className="argus-db-surface-error">
        <ErrorState error={error} fallbackTitle="Couldn’t load your databases" onRetry={onRetry} />
        <Button variant="ghost" size="sm" onClick={onBack}>Back to Sessions</Button>
      </Stack>
    </div>
  );
}
