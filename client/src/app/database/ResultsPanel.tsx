import { useCallback, useState, useSyncExternalStore } from 'react';
import { CheckCircle2, Rows3 } from 'lucide-react';
import { api } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { EmptyState, LoadingState } from '../../components/primitives/States.js';
import { Stack, Text } from '../../components/primitives/Layout.js';
import { CellViewer } from './CellViewer.js';
import { ResultGrid } from './ResultGrid.js';
import { fullValueRequest } from './fullValue.js';
import type { RunStore, StatementResult } from './runStore.js';

/*
 * Databases beta: the results of a tab's last run. One tab per statement (`Result 1`, …, `Error`
 * in the danger tone, or `N rows affected`); a single statement shows no tab bar. A rowset is a
 * ResultGrid with the cell viewer beside it; a write says how many rows it changed; an error
 * shows the server's message.
 */

const affected = (n: number) => `${n} ${n === 1 ? 'row' : 'rows'} affected`;

function tabLabel(r: StatementResult, i: number): string {
  if (r.status === 'error') return 'Error';
  if (r.status === 'ok') return affected(r.affectedRows ?? 0);
  return `Result ${i + 1}`;
}

/** The open cell: which result, and where in its (unsorted) rows. */
interface Open { runId: string | null; index: number; row: number; col: number }

export function ResultsPanel({ dataSourceId, store }: { dataSourceId: string; store: RunStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { results, runId } = state;
  // The selected result and the open cell belong to the run they were picked in.
  const [picked, setPicked] = useState<{ runId: string | null; pos: number }>({ runId, pos: 0 });
  const [open, setOpen] = useState<Open | null>(null);
  const pos = picked.runId === runId ? Math.min(picked.pos, Math.max(results.length - 1, 0)) : 0;
  const current = results[pos];
  const viewer = open && open.runId === runId && current && open.index === current.index ? open : null;

  const loadMore = useCallback((index: number) => {
    void store.fetchMore(index).then((ack) => {
      if (!ack.ok) toastError(new Error(ack.error), 'Couldn’t load more rows');
    });
  }, [store]);

  if (results.length === 0) {
    return (
      <div className="argus-db-results" data-testid="db-results">
        {state.running
          ? <LoadingState label="Running" />
          : <EmptyState icon={Rows3} title="No results yet" hint="Run a statement to see its results here." />}
      </div>
    );
  }

  return (
    <div className="argus-db-results" data-testid="db-results">
      {results.length > 1 && (
        <div className="argus-db-results-tabs" role="tablist" aria-label="Results">
          {results.map((r, i) => (
            <button
              key={r.index}
              type="button"
              role="tab"
              className="argus-db-results-tab"
              aria-selected={i === pos}
              tabIndex={i === pos ? 0 : -1}
              data-tone={r.status === 'error' ? 'danger' : undefined}
              onClick={() => setPicked({ runId, pos: i })}
              onKeyDown={(e) => {
                const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                if (!step) return;
                e.preventDefault();
                const next = (i + step + results.length) % results.length;
                setPicked({ runId, pos: next });
                const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]');
                tabs?.[next]?.focus();
              }}
            >
              {tabLabel(r, i)}
            </button>
          ))}
        </div>
      )}
      {current && (
        <div className="argus-db-results-body" role={results.length > 1 ? 'tabpanel' : undefined}>
          <ResultBody
            key={`${runId}:${current.index}`}
            result={current}
            onLoadMore={loadMore}
            onOpenCell={(row, col) => setOpen({ runId, index: current.index, row, col })}
          />
          {viewer && current.columns[viewer.col] && current.rows[viewer.row] && (
            <div className="argus-db-results-viewer">
              <CellViewer
                column={current.columns[viewer.col]}
                cell={current.rows[viewer.row][viewer.col] ?? null}
                canFetchFull={fullValueRequest(current.columns, current.rows[viewer.row], viewer.col) !== null}
                onFetchFull={() => {
                  const req = fullValueRequest(current.columns, current.rows[viewer.row], viewer.col);
                  return req ? api.fetchDbCell(dataSourceId, req) : Promise.reject(new Error('This value has no primary key to load it by.'));
                }}
                onClose={() => setOpen(null)}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ResultBody({ result: r, onLoadMore, onOpenCell }: {
  result: StatementResult;
  onLoadMore(index: number): void;
  onOpenCell(row: number, col: number): void;
}) {
  if (r.status === 'error') {
    return (
      <Stack className="argus-db-results-message">
        {/* The server's message is the whole explanation: shown once, not re-described as an error. */}
        <div className="argus-inline-surface-error" role="alert">
          <div className="argus-inline-surface-error-title">The statement failed</div>
          <div className="argus-error-cause">{r.message}</div>
        </div>
        <Text size="caption" tone="faint" mono truncate>{r.sql}</Text>
      </Stack>
    );
  }
  if (r.status === 'ok') {
    return (
      <EmptyState icon={CheckCircle2} title={affected(r.affectedRows ?? 0)} hint={r.info || undefined} />
    );
  }
  if (r.status === 'running' && r.columns.length === 0) return <LoadingState label="Running" />;
  return (
    <ResultGrid
      columns={r.columns}
      rows={r.rows}
      hasMore={r.hasMore}
      loadingMore={r.loadingMore}
      onLoadMore={() => onLoadMore(r.index)}
      onOpenCell={onOpenCell}
      footerNote={r.status === 'rows' ? r.message : undefined}
    />
  );
}
