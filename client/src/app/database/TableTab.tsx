import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { RotateCw, Unplug } from 'lucide-react';
import type { DataSourceView, DbRunAck, DbTab } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { Row, Spacer } from '../../components/primitives/Layout.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/primitives/States.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { toastError } from '../../errors/toastError.js';
import { ResultsPanel, type ResultsEditing, type TableDetails } from './ResultsPanel.js';
import type { EditStore } from './editStore.js';
import type { RunStore } from './runStore.js';
import { pendingInRun, useDiscardGuard } from './useDiscardGuard.js';

/*
 * Databases beta: a table tab. A toolbar with Refresh, then the rows of the table in the
 * results grid (one result, so no result tabs), with Load more and the cell viewer.
 *
 * The server builds the query (first page of 500, then Load more). The tab runs it on first
 * show when its store holds no run yet; its results live in the window's DbRunRegistry, so
 * switching tabs and back shows them again without a new query. `paused` (the data source
 * shows Disconnected) holds that first run back: nothing reconnects behind the user's back.
 * Refresh replaces the rows and drops their grid changes: with changes pending it asks first.
 */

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

  /** Runs the page query; a refusal shows inline while there are no rows, else as a toast. */
  const start = useCallback(() => {
    void store.run().then((ack: DbRunAck) => {
      if (ack.ok || !('error' in ack)) return;
      if (store.getSnapshot().results.length > 0) toastError(new Error(ack.error), 'Couldn’t load the rows');
      else setRefused({ store, message: ack.error });
    });
  }, [store]);
  const { guard, sheet: discardSheet } = useDiscardGuard(() => pendingInRun(store, edits));
  const load = useCallback(() => guard(() => { setRefused(null); start(); }), [guard, start]);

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
    body = <ResultsPanel dataSource={dataSource} store={store} tree={tree} edit={editing} />;
  } else if (error !== null) {
    body = <ErrorState title="Couldn’t load the rows" detail={error} onRetry={load} />;
  } else if (paused) {
    body = <EmptyState icon={Unplug} title="Disconnected" hint={`Connect ${dataSource.name} to load the rows of ${tab.table ?? tab.title}.`} />;
  } else {
    body = <LoadingState label="Loading" />;
  }

  return (
    <div className="argus-db-table" data-testid="db-table">
      <Row gap={1} className="argus-db-console-toolbar">
        <Tooltip content="Reload rows" position="bottom">
          <Button size="sm" variant="ghost" icon={RotateCw} disabled={busy} loading={state.running} onClick={load}>Refresh</Button>
        </Tooltip>
        <Spacer />
      </Row>
      <div className="argus-db-console-results">{body}</div>
      {discardSheet}
    </div>
  );
}
