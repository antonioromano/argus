import { SquareTerminal, Table2 } from 'lucide-react';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { EmptyState, LoadingState } from '../../components/primitives/States.js';
import { Row, Text } from '../../components/primitives/Layout.js';
import { useOverlaySuppression } from '../../hooks/useOverlaySuppression.js';
import { DbTabStrip } from './DbTabStrip.js';
import { SchemaTree } from './SchemaTree.js';
import { effectiveTls } from './dataSourceForm.js';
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
  onSelectTab: (tab: DbTab) => void;
  onCloseTab: (tab: DbTab) => void;
  onOpenTable: (schema: string, table: string) => void;
  onNewConsole: () => void;
}

/**
 * Databases beta: the Database surface, laid over the still-mounted Sessions
 * surface. The tab strip on top, a breadcrumb for the active tab (tinted red
 * with PROD for a prod source), the schema tree beside the tab body, and a
 * status row. Native terminal overlays are hidden while it is mounted.
 */
export function DatabaseSurface({
  tabs, dataSources, activeTab, dataSource, connection, treeStore,
  onSelectTab, onCloseTab, onOpenTable, onNewConsole,
}: DatabaseSurfaceProps) {
  useOverlaySuppression('all');
  const prod = dataSource.color === 'prod';
  const isTable = activeTab.kind === 'table';
  const crumbs = isTable
    ? [dataSource.name, activeTab.schema ?? '', activeTab.table ?? activeTab.title]
    : [dataSource.name, activeTab.title];
  const selected = isTable && activeTab.schema ? { schema: activeTab.schema, table: activeTab.table } : undefined;
  const version = connection?.serverVersion;

  return (
    <div className="argus-db-surface" data-testid="database-surface">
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
          <SchemaTree
            dataSource={dataSource}
            store={treeStore}
            selected={selected}
            onOpenTable={onOpenTable}
            onNewConsole={onNewConsole}
          />
        </aside>
        <div className="argus-db-tab-body" role="tabpanel" aria-label={activeTab.title}>
          {isTable ? (
            <EmptyState icon={Table2} title="Table data isn’t here yet" hint="Rows and editing arrive in a later Databases beta update." />
          ) : (
            <EmptyState icon={SquareTerminal} title="Consoles aren’t here yet" hint="Running SQL arrives in a later Databases beta update." />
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
