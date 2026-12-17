import { memo, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronRight, Database, Eye, Folder, KeyRound, Link2, ListTree, Plus, RefreshCw, Table2 } from 'lucide-react';
import type { DataSourceView, DbObjectInfo, DbObjectKind, DbTableDetail } from '@argus/shared';
import { IconButton } from '../../components/primitives/IconButton.js';
import { Icon } from '../../components/primitives/Icon.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import {
  ROOT_KEY, folderKey, foreignKeysKey, indexesKey, schemaKey, tableKey,
  type Paged, type SchemaTreeStore, type TreeLoad, type TreeNodeKey,
} from './schemaTreeStore.js';

interface SchemaTreeProps {
  dataSource: DataSourceView;
  store: SchemaTreeStore;
  /** The open tab's target, highlighted in the tree. */
  selected?: { schema: string; table?: string };
  onOpenTable: (schema: string, table: string) => void;
  onNewConsole: () => void;
}

const PAGE_LABEL = 'Show 500 more';
const EMPTY: ReadonlySet<TreeNodeKey> = new Set();

/** Stable callbacks shared by every row, so memoized rows skip re-rendering. */
interface TreeActions {
  toggle: (key: TreeNodeKey) => void;
  retry: (key: TreeNodeKey) => void;
  loadMore: (key: TreeNodeKey) => void;
  open: (schema: string, table: string) => void;
}

/**
 * Databases beta: the lazy schema tree of one data source. Schema → Tables /
 * Views → table → columns, Indexes (n), Foreign keys (n). Each level loads when
 * first expanded (SchemaTreeStore); a failed level shows its error and Retry in
 * place. Rows change background on hover only.
 */
export function SchemaTree({ dataSource, store, selected, onOpenTable, onNewConsole }: SchemaTreeProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);

  const openRef = useRef(onOpenTable);
  useLayoutEffect(() => { openRef.current = onOpenTable; });
  const actions = useMemo<TreeActions>(() => ({
    toggle: store.toggle,
    retry: (key) => { void store.retry(key); },
    loadMore: (key) => { void store.loadMore(key); },
    open: (schema, table) => openRef.current(schema, table),
  }), [store]);

  useEffect(() => {
    void store.loadRoot();
    if (dataSource.database) store.expand(schemaKey(dataSource.database));
  }, [store, dataSource.database]);

  const schemas = state.schemas;
  // User schemas first, system ones (muted) after; the sort is stable.
  const ordered = useMemo(
    () => [...(schemas.data?.items ?? [])].sort((a, b) => Number(a.system) - Number(b.system)),
    [schemas.data],
  );

  return (
    <section className="argus-db-tree" aria-label={`${dataSource.name} schemas`}>
      <Row gap={2} className="argus-db-head">
        <Text truncate className="eyebrow argus-db-name">{dataSource.name}</Text>
        <Spacer />
        <IconButton icon={RefreshCw} label="Refresh" size="sm" onClick={() => { void store.refresh(); }} />
        <IconButton icon={Plus} label="New console" size="sm" onClick={onNewConsole} />
      </Row>
      <div role="tree" aria-label={`${dataSource.name} schemas`}>
        <Level
          load={schemas}
          nodeKey={ROOT_KEY}
          fallbackTitle="Couldn’t load schemas"
          actions={actions}
        >
          {ordered.map((s) => {
            const open = state.expanded.has(schemaKey(s.name));
            return (
              <SchemaNode
                key={s.name}
                name={s.name}
                system={s.system}
                open={open}
                expanded={open ? state.expanded : EMPTY}
                tables={open ? state.objects[folderKey(s.name, 'table')] : undefined}
                views={open ? state.objects[folderKey(s.name, 'view')] : undefined}
                details={open ? state.tables : undefined}
                selectedTable={selected?.schema === s.name ? selected.table : undefined}
                actions={actions}
              />
            );
          })}
        </Level>
      </div>
    </section>
  );
}

/** A paged level's body: loading, error with Retry, None, or its rows plus Show more. */
function Level({ load, nodeKey, fallbackTitle, actions, children }: {
  load: TreeLoad<Paged<unknown>> | undefined;
  nodeKey: TreeNodeKey;
  fallbackTitle: string;
  actions: TreeActions;
  children: ReactNode;
}) {
  if (!load || load.status === 'idle' || load.status === 'loading') return <Status>Loading…</Status>;
  if (load.status === 'error') {
    return <InlineErrorState error={load.error} fallbackTitle={fallbackTitle} onRetry={() => actions.retry(nodeKey)} />;
  }
  const data = load.data;
  if (!data || data.items.length === 0) return <Status>None</Status>;
  return (
    <>
      {children}
      {load.loadingMore ? (
        <Status>Loading…</Status>
      ) : load.moreError !== undefined ? (
        <InlineErrorState error={load.moreError} fallbackTitle={fallbackTitle} onRetry={() => actions.loadMore(nodeKey)} />
      ) : data.hasMore ? (
        <button type="button" className="argus-db-row argus-db-pick argus-db-more" onClick={() => actions.loadMore(nodeKey)}>
          {PAGE_LABEL}
        </button>
      ) : null}
    </>
  );
}

function Status({ children }: { children: ReactNode }) {
  return <div className="argus-db-status">{children}</div>;
}

/** One expandable or activatable row. */
function NodeRow({ label, icon, open, muted, selected, node, onToggle, onActivate, children }: {
  label: string;
  icon: LucideIcon;
  /** undefined: not expandable. */
  open?: boolean;
  muted?: boolean;
  selected?: boolean;
  node: string;
  onToggle?: () => void;
  /** Double-click or Enter (tables and views). */
  onActivate?: () => void;
  children?: ReactNode;
}) {
  const onKeyDown = onActivate
    ? (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); onActivate(); } }
    : undefined;
  return (
    <button
      type="button"
      role="treeitem"
      aria-expanded={open}
      aria-selected={selected || undefined}
      data-label={label}
      data-node={node}
      data-system={muted || undefined}
      className="argus-db-row argus-db-pick argus-db-tree-row"
      onClick={onToggle}
      onDoubleClick={onActivate}
      onKeyDown={onKeyDown}
    >
      <span className="argus-db-chevron" data-open={open || undefined} data-hidden={open === undefined || undefined} aria-hidden="true">
        <Icon icon={ChevronRight} size="sm" />
      </span>
      <Icon icon={icon} size="sm" aria-hidden="true" />
      <Text truncate className="argus-db-name">{label}</Text>
      {children}
    </button>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return <div role="group" aria-label={label} className="argus-db-tree-group">{children}</div>;
}

const SchemaNode = memo(function SchemaNode({ name, system, open, expanded, tables, views, details, selectedTable, actions }: {
  name: string;
  system: boolean;
  open: boolean;
  expanded: ReadonlySet<TreeNodeKey>;
  tables: TreeLoad<Paged<DbObjectInfo>> | undefined;
  views: TreeLoad<Paged<DbObjectInfo>> | undefined;
  details: Readonly<Record<TreeNodeKey, TreeLoad<DbTableDetail>>> | undefined;
  selectedTable: string | undefined;
  actions: TreeActions;
}) {
  const key = schemaKey(name);
  return (
    <>
      <NodeRow label={name} icon={Database} node="schema" open={open} muted={system} onToggle={() => actions.toggle(key)} />
      {open && (
        <Group label={name}>
          {(['table', 'view'] as const).map((kind) => (
            <ObjectFolder
              key={kind}
              schema={name}
              kind={kind}
              load={kind === 'table' ? tables : views}
              expanded={expanded}
              details={details ?? {}}
              selectedTable={selectedTable}
              actions={actions}
            />
          ))}
        </Group>
      )}
    </>
  );
});

function ObjectFolder({ schema, kind, load, expanded, details, selectedTable, actions }: {
  schema: string;
  kind: DbObjectKind;
  load: TreeLoad<Paged<DbObjectInfo>> | undefined;
  expanded: ReadonlySet<TreeNodeKey>;
  details: Readonly<Record<TreeNodeKey, TreeLoad<DbTableDetail>>>;
  selectedTable: string | undefined;
  actions: TreeActions;
}) {
  const key = folderKey(schema, kind);
  const open = expanded.has(key);
  const label = kind === 'table' ? 'Tables' : 'Views';
  return (
    <>
      <NodeRow label={label} icon={Folder} node="folder" open={open} onToggle={() => actions.toggle(key)} />
      {open && (
        <Group label={`${schema} ${label}`}>
          <Level load={load} nodeKey={key} fallbackTitle={kind === 'table' ? 'Couldn’t load tables' : 'Couldn’t load views'} actions={actions}>
            {load?.data?.items.map((o) => {
              const tKey = tableKey(schema, o.name);
              const tOpen = expanded.has(tKey);
              return (
                <ObjectNode
                  key={o.name}
                  schema={schema}
                  name={o.name}
                  kind={o.kind}
                  open={tOpen}
                  load={tOpen ? details[tKey] : undefined}
                  indexesOpen={tOpen && expanded.has(indexesKey(schema, o.name))}
                  foreignKeysOpen={tOpen && expanded.has(foreignKeysKey(schema, o.name))}
                  selected={selectedTable === o.name}
                  actions={actions}
                />
              );
            })}
          </Level>
        </Group>
      )}
    </>
  );
}

const ObjectNode = memo(function ObjectNode({ schema, name, kind, open, load, indexesOpen, foreignKeysOpen, selected, actions }: {
  schema: string;
  name: string;
  kind: DbObjectKind;
  open: boolean;
  load: TreeLoad<DbTableDetail> | undefined;
  indexesOpen: boolean;
  foreignKeysOpen: boolean;
  selected: boolean;
  actions: TreeActions;
}) {
  const key = tableKey(schema, name);
  return (
    <>
      <NodeRow
        label={name}
        icon={kind === 'view' ? Eye : Table2}
        node={kind}
        open={open}
        selected={selected}
        onToggle={() => actions.toggle(key)}
        onActivate={() => actions.open(schema, name)}
      />
      {open && (
        <Group label={name}>
          {!load || load.status === 'idle' || load.status === 'loading' ? (
            <Status>Loading…</Status>
          ) : load.status === 'error' ? (
            <InlineErrorState error={load.error} fallbackTitle="Couldn’t load columns" onRetry={() => actions.retry(key)} />
          ) : load.data ? (
            <TableDetail schema={schema} table={name} detail={load.data} indexesOpen={indexesOpen} foreignKeysOpen={foreignKeysOpen} actions={actions} />
          ) : null}
        </Group>
      )}
    </>
  );
});

function TableDetail({ schema, table, detail, indexesOpen, foreignKeysOpen, actions }: {
  schema: string;
  table: string;
  detail: DbTableDetail;
  indexesOpen: boolean;
  foreignKeysOpen: boolean;
  actions: TreeActions;
}) {
  const iKey = indexesKey(schema, table);
  const kKey = foreignKeysKey(schema, table);
  return (
    <>
      {detail.columns.length === 0 && <Status>None</Status>}
      {detail.columns.map((c) => (
        <div key={c.name} role="treeitem" data-label={c.name} className="argus-db-row argus-db-leaf">
          <span className="argus-db-leaf-icon">
            {c.primaryKey && <Icon icon={KeyRound} size="sm" role="img" aria-label="Primary key" />}
          </span>
          <Text truncate className="argus-db-name">{c.name}</Text>
          <Text size="caption" tone="faint" mono truncate>{c.type}</Text>
          {c.nullable && <Text size="caption" tone="faint" mono aria-label="Nullable">?</Text>}
        </div>
      ))}
      {detail.indexes.length > 0 && (
        <>
          <NodeRow label={`Indexes (${detail.indexes.length})`} icon={ListTree} node="indexes" open={indexesOpen} onToggle={() => actions.toggle(iKey)} />
          {indexesOpen && (
            <Group label={`${table} indexes`}>
              {detail.indexes.map((ix) => (
                <Leaf key={ix.name} label={ix.name} detail={`${ix.unique ? 'unique ' : ''}(${ix.columns.join(', ')})`} />
              ))}
            </Group>
          )}
        </>
      )}
      {detail.foreignKeys.length > 0 && (
        <>
          <NodeRow label={`Foreign keys (${detail.foreignKeys.length})`} icon={Link2} node="foreign-keys" open={foreignKeysOpen} onToggle={() => actions.toggle(kKey)} />
          {foreignKeysOpen && (
            <Group label={`${table} foreign keys`}>
              {detail.foreignKeys.map((fk) => (
                <Leaf
                  key={fk.name}
                  label={fk.name}
                  detail={`(${fk.columns.join(', ')}) → ${fk.refSchema === schema ? '' : `${fk.refSchema}.`}${fk.refTable}(${fk.refColumns.join(', ')})`}
                />
              ))}
            </Group>
          )}
        </>
      )}
    </>
  );
}

function Leaf({ label, detail }: { label: string; detail: string }) {
  return (
    <div role="treeitem" data-label={label} className="argus-db-row argus-db-leaf">
      <span className="argus-db-leaf-icon" />
      <Text truncate className="argus-db-name">{label}</Text>
      <Text size="caption" tone="faint" mono truncate>{detail}</Text>
    </div>
  );
}
