import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ChevronRight, Pencil, Plug, Plus, SquareTerminal, Table2, Trash2, Unplug, X } from 'lucide-react';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { IconButton } from '../../components/primitives/IconButton.js';
import { Icon } from '../../components/primitives/Icon.js';
import { ContextMenu, type ContextMenuEntry } from '../../components/primitives/ContextMenu.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { UnsavedDot } from './UnsavedDot.js';

interface DatabasesSectionProps {
  dataSources: DataSourceView[];
  /** The last failed load, if any (rendered through describeError). */
  error?: unknown;
  onRetry?: () => void;
  /** Live connections: a source listed here gets the green dot and Disconnect. */
  connections: DbConnectionState[];
  /** Every open database tab; each source lists its own under it. */
  tabs: DbTab[];
  /** Highlighted only while the surface is Database (the caller passes null otherwise). */
  activeTabId: string | null;
  /** Tabs with unsaved grid changes: their rows get a dot after the title. */
  pendingTabIds: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  /** The last failed connect per data source id (rendered through describeError). */
  connectErrors: Readonly<Record<string, unknown>>;
  onNew: () => void;
  onEdit: (ds: DataSourceView) => void;
  onTest: (ds: DataSourceView) => void;
  onDelete: (ds: DataSourceView) => void;
  /** Expanding a disconnected source connects it (the caller does it). */
  onToggleExpand: (ds: DataSourceView) => void;
  /** Retry after a failed connect; without it Retry goes through onToggleExpand. */
  onRetryConnect?: (ds: DataSourceView) => void;
  onOpenTab: (tab: DbTab) => void;
  onCloseTab: (tab: DbTab) => void;
  onNewConsole: (ds: DataSourceView) => void;
  onDisconnect: (ds: DataSourceView) => void;
}

/** Enter / Space activate a `role="button"` row, like a click. */
const activateOnKey = (run: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run(); }
};

/**
 * Databases beta: the sidebar section listing saved data sources. A row click
 * expands the source to its open tabs and a New console row. Rows change
 * background on hover only; hover-revealed controls (the header ＋, a tab's ×)
 * are always laid out and only fade in, and a tab's unsaved-changes dot has its
 * slot on every row, so nothing reflows.
 */
export function DatabasesSection({
  dataSources, error, onRetry, connections, tabs, activeTabId, pendingTabIds, expanded, connectErrors,
  onNew, onEdit, onTest, onDelete, onToggleExpand, onRetryConnect, onOpenTab, onCloseTab, onNewConsole, onDisconnect,
}: DatabasesSectionProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; ds: DataSourceView } | null>(null);
  const connected = new Set(connections.map((c) => c.dataSourceId));

  const menuItems = (ds: DataSourceView): ContextMenuEntry[] => [
    { id: 'edit', label: 'Edit…', icon: Pencil, onClick: () => onEdit(ds) },
    { id: 'test', label: 'Test Connection', icon: Plug, onClick: () => onTest(ds) },
    { id: 'new-console', label: 'New Console', icon: SquareTerminal, onClick: () => onNewConsole(ds) },
    ...(connected.has(ds.id) ? [{ id: 'disconnect', label: 'Disconnect', icon: Unplug, onClick: () => onDisconnect(ds) }] : []),
    { separator: true },
    { id: 'delete', label: 'Delete', icon: Trash2, danger: true, onClick: () => onDelete(ds) },
  ];

  const renderChildren = (ds: DataSourceView) => {
    const connectError = connectErrors[ds.id];
    if (connectError !== undefined && connectError !== null) {
      return (
        <div className="argus-db-children">
          <InlineErrorState error={connectError} fallbackTitle="Couldn’t connect" onRetry={() => (onRetryConnect ?? onToggleExpand)(ds)} />
        </div>
      );
    }
    if (!connected.has(ds.id)) {
      return <div className="argus-db-children"><div className="argus-db-status">Connecting…</div></div>;
    }
    return (
      <div className="argus-db-children" role="group" aria-label={`${ds.name} tabs`}>
        {tabs.filter((t) => t.dataSourceId === ds.id).map((t) => (
          <div
            key={t.id}
            role="button"
            tabIndex={0}
            data-testid="db-tab-row"
            aria-current={t.id === activeTabId || undefined}
            className="argus-db-row argus-db-tab"
            onClick={() => onOpenTab(t)}
            onKeyDown={activateOnKey(() => onOpenTab(t))}
          >
            <Icon icon={t.kind === 'console' ? SquareTerminal : Table2} size="sm" aria-hidden="true" />
            <Text truncate className="argus-db-name">{t.title}</Text>
            <UnsavedDot pending={pendingTabIds.has(t.id)} />
            <IconButton
              icon={X}
              label={`Close ${t.title}`}
              size="sm"
              tooltip={false}
              className="argus-db-tab-close"
              onClick={(e) => { e.stopPropagation(); onCloseTab(t); }}
            />
          </div>
        ))}
        <button type="button" className="argus-db-row argus-db-pick argus-db-new-console" onClick={() => onNewConsole(ds)}>
          <Icon icon={Plus} size="sm" aria-hidden="true" />
          <Text truncate className="argus-db-name">New console</Text>
        </button>
      </div>
    );
  };

  return (
    <section className="argus-db-section" aria-label="Databases">
      <Row gap={2} className="argus-db-head">
        <span className="eyebrow">Databases</span>
        <Spacer />
        <IconButton icon={Plus} label="New data source" size="sm" className="argus-db-add" onClick={onNew} />
      </Row>

      {error !== null && error !== undefined ? (
        <InlineErrorState error={error} fallbackTitle="Couldn’t load data sources" onRetry={onRetry} />
      ) : dataSources.length === 0 ? (
        <div className="argus-tree-empty">
          <span>No data sources yet</span>
          <button type="button" className="argus-tree-empty-action" onClick={onNew}>New data source…</button>
        </div>
      ) : (
        dataSources.map((ds) => {
          const prod = ds.color === 'prod';
          const isOpen = expanded.has(ds.id);
          const isConnected = connected.has(ds.id);
          return (
            <div key={ds.id}>
              <Tooltip content={`${ds.user}@${ds.host}:${ds.port}`} position="right">
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={isOpen}
                  data-testid="datasource-row"
                  data-prod={prod || undefined}
                  className="argus-db-row"
                  onClick={() => onToggleExpand(ds)}
                  onKeyDown={activateOnKey(() => onToggleExpand(ds))}
                  onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, ds }); }}
                >
                  <span className="argus-db-chevron" data-open={isOpen || undefined} aria-hidden="true">
                    <Icon icon={ChevronRight} size="sm" />
                  </span>
                  <span className="argus-db-engine" aria-label="MySQL">My</span>
                  <Text truncate className="argus-db-name">{ds.name}</Text>
                  {prod && <span className="argus-db-prod">PROD</span>}
                  <span
                    className="argus-db-dot"
                    data-connected={isConnected || undefined}
                    role="img"
                    aria-label={isConnected ? 'Connected' : 'Not connected'}
                  />
                </div>
              </Tooltip>
              {isOpen && renderChildren(ds)}
            </div>
          );
        })
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={menuItems(menu.ds)} />}
    </section>
  );
}
