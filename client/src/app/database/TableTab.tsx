import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { RotateCw, Unplug, X } from 'lucide-react';
import type { DataSourceView, DbRunAck, DbTab, DbTableQuery } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { IconButton } from '../../components/primitives/IconButton.js';
import { Row } from '../../components/primitives/Layout.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/primitives/States.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { toastError } from '../../errors/toastError.js';
import { ResultsPanel, type ResultsEditing, type TableDetails } from './ResultsPanel.js';
import type { EditStore } from './editStore.js';
import type { ServerSort } from './ResultGrid.js';
import { FILTER_MAX_CHARS, type RunStore } from './runStore.js';
import type { SortDir } from './gridSort.js';
import { pendingInRun, submittingInRun, useDiscardGuard, type GuardOptions } from './useDiscardGuard.js';

/*
 * Databases beta: a table tab. A toolbar with the WHERE filter and Refresh, then the rows of the
 * table in the results grid (one result, so no result tabs), with Load more and the cell viewer.
 *
 * The server builds the query (first page of 500, then Load more) from the filter and the sort
 * (a header click: ORDER BY on the server, never a local sort of the loaded page). The store
 * remembers the last query, so Refresh and the reload after a Submit keep both. The tab runs it
 * on first show when its store holds no run yet; its results live in the window's
 * DbRunRegistry, so switching tabs and back shows them again without a new query. `paused` (the
 * data source shows Disconnected) holds that first run back: nothing reconnects behind the
 * user's back.
 * Refresh, a filter and a sort replace the rows and drop their grid changes: with changes
 * pending they ask first.
 */

const FILTER_PLACEHOLDER = 'id > 100 AND status = \'active\'';

/** `q` with its filter replaced (blank → none). */
function withFilter(q: DbTableQuery, text: string): DbTableQuery {
  const next: DbTableQuery = { ...q };
  if (text.trim() !== '') next.filter = text;
  else delete next.filter;
  return next;
}

interface TableTabProps {
  tab: DbTab;
  dataSource: DataSourceView;
  store: RunStore;
  /** The data source shows Disconnected: don't run the query until it connects again. */
  paused?: boolean;
  /** The data source's schema tree: Copy as SQL UPDATE reads table keys from it. */
  tree?: TableDetails;
  /** The pending grid changes of a result of the tab's run; absent → read-only rows. */
  edits?: (runId: string, index: number) => EditStore;
}

const ran = (s: ReturnType<RunStore['getSnapshot']>) => s.runId !== null || s.running || s.results.length > 0;

export function TableTab({ tab, dataSource, store, paused = false, tree, edits }: TableTabProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const busy = state.running || state.results.some((r) => r.loadingMore);
  /** Why the last run was refused, shown while there are no rows to show instead. */
  const [refused, setRefused] = useState<{ store: RunStore; message: string } | null>(null);

  /**
   * Runs the page query (default: the last one sent, so Refresh and the reload after a Submit
   * keep the filter and sort); a refusal shows inline while there are no rows, else as a toast.
   */
  const start = useCallback((query?: DbTableQuery) => {
    void store.runTable(query ?? store.lastTable()).then((ack: DbRunAck) => {
      if (ack.ok || !('error' in ack)) return;
      if (store.getSnapshot().results.length > 0) toastError(new Error(ack.error), 'Couldn’t load the rows');
      else setRefused({ store, message: ack.error });
    });
  }, [store]);
  const { guard, sheet: discardSheet } = useDiscardGuard(
    () => pendingInRun(store, edits),
    () => submittingInRun(store, edits),
  );
  const load = useCallback((query?: DbTableQuery, options?: GuardOptions) => {
    guard(() => { setRefused(null); start(query); }, options);
  }, [guard, start]);

  // The applied query is the store's (it changes only with a run, which also notifies).
  const applied = store.lastTable();
  const appliedFilter = applied.filter ?? '';
  const [draftFor, setDraft] = useState<{ store: RunStore; text: string } | null>(null);
  const draft = draftFor?.store === store ? draftFor.text : appliedFilter;
  const filterId = useId();
  const applyFilter = (text: string) => {
    if (busy) return;
    // Cancelled (changes kept): the field shows the filter that is still applied.
    load(withFilter(store.lastTable(), text), { onCancel: () => setDraft(null) });
  };
  const clearFilter = () => {
    setDraft({ store, text: '' });
    if (appliedFilter !== '') applyFilter('');
  };

  const orderColumn = applied.orderBy?.column ?? null;
  const orderDir = applied.orderBy?.dir ?? null;
  const serverSort = useMemo<ServerSort>(() => ({
    column: orderColumn,
    dir: orderDir,
    onSort: (column: string, dir: SortDir | null) => {
      const next: DbTableQuery = { ...store.lastTable() };
      if (dir) next.orderBy = { column, dir };
      else delete next.orderBy;
      load(next);
    },
  }), [orderColumn, orderDir, store, load]);

  // First show: run once. A remount with results (or a run in flight) keeps them.
  useEffect(() => {
    if (paused || ran(store.getSnapshot())) return;
    start();
  }, [store, paused, start]);

  // After a Submit the page query runs again, so the rows are the table's as saved.
  const editing = useMemo<ResultsEditing | undefined>(
    () => (edits ? { storeFor: edits, reload: () => { start(); return true; } } : undefined),
    [edits, start],
  );

  const error = refused?.store === store ? refused.message : null;
  let body;
  if (state.results.length > 0 || state.running) {
    body = <ResultsPanel dataSource={dataSource} store={store} tree={tree} edit={editing} serverSort={serverSort} />;
  } else if (error !== null) {
    body = <ErrorState title="Couldn’t load the rows" detail={error} onRetry={() => load()} />;
  } else if (paused) {
    body = <EmptyState icon={Unplug} title="Disconnected" hint={`Connect ${dataSource.name} to load the rows of ${tab.table ?? tab.title}.`} />;
  } else {
    body = <LoadingState label="Loading" />;
  }

  return (
    <div className="argus-db-table" data-testid="db-table">
      <Row gap={1} className="argus-db-console-toolbar">
        <div className="argus-db-filter">
          <label htmlFor={filterId} className="argus-db-filter-label">WHERE</label>
          <input
            id={filterId}
            className="argus-db-filter-input"
            type="text"
            value={draft}
            maxLength={FILTER_MAX_CHARS}
            placeholder={FILTER_PLACEHOLDER}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            onChange={(e) => setDraft({ store, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                applyFilter(draft);
              } else if (e.key === 'Escape' && (draft !== '' || appliedFilter !== '')) {
                e.preventDefault();
                e.stopPropagation();
                clearFilter();
              }
            }}
          />
          {appliedFilter !== '' && (
            <IconButton icon={X} label="Clear filter" size="sm" disabled={busy} onClick={clearFilter} />
          )}
        </div>
        <Tooltip content="Reload rows" position="bottom">
          <Button size="sm" variant="ghost" icon={RotateCw} disabled={busy} loading={state.running} onClick={() => load()}>Refresh</Button>
        </Tooltip>
      </Row>
      <div className="argus-db-console-results">{body}</div>
      {discardSheet}
    </div>
  );
}
