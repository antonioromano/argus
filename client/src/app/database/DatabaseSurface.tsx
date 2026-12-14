import { useEffect, useRef } from 'react';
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
import type { SchemaTreeStore } from './schemaTreeStore.js';

interface DatabaseSurfaceProps {
  /** Every open tab, from every data source (the strip lists them all). */
  tabs: DbTab[];
  /** Names and prod tint for the strip. */
  dataSources: DataSourceView[];
  activeTab: DbTab;
  /** The active tab's data source. */
  dataSource: DataSourceView;
  /** Its live connection; the footer's server version stays blank without one. */
  connection?: DbConnectionState;
  /** The active data source's schema tree. */
  treeStore: SchemaTreeStore;
  /** The active tab's results (the window's DbRunRegistry keeps them across tab switches). */
  store: RunStore;
  /** The window that owns the active console (workspace `owners`), if any. */
  owner: string | undefined;
  /** This window's id. */
  windowId: string;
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
 * The tab body is keyed by the tab: switching tabs remounts only the body, and the results stay
 * in the run store. It is mounted only while this surface shows the tab, so the console's
 * visibility (its ownership claim, F14) is its mount.
 */
export function DatabaseSurface({
  tabs, dataSources, activeTab, dataSource, connection, treeStore, store, owner, windowId,
  onSelectTab, onCloseTab, onOpenTable, onNewConsole, tree = { state: 'live' },
}: DatabaseSurfaceProps) {
  useOverlaySuppression('all');
  const rootRef = useRef<HTMLDivElement>(null);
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
          {isTable ? (
            <TableTab key={activeTab.id} tab={activeTab} dataSource={dataSource} store={store} paused={tree.state === 'idle'} />
          ) : (
            <ConsoleTab key={activeTab.id} tab={activeTab} dataSource={dataSource} owner={owner} store={store} windowId={windowId} />
          )}
        </div>
      </div>
      <Row gap={2} className="argus-db-statusrow" data-testid="db-status">
        <Text size="caption" tone="muted" mono truncate>
          {`${dataSource.user}@${dataSource.host}:${dataSource.port} · ${version ? `MySQL ${version}` : 'MySQL'} · TLS ${effectiveTls(dataSource)}`}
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
