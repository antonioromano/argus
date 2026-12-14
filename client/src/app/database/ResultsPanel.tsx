import { useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ChevronDown, ClipboardCopy, Rows3 } from 'lucide-react';
import type { DbResultColumn } from '@argus/shared';
import { api } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { Button } from '../../components/primitives/Button.js';
import { ContextMenu, type ContextMenuEntry } from '../../components/primitives/ContextMenu.js';
import { EmptyState, LoadingState } from '../../components/primitives/States.js';
import { Row, Spacer, Stack, Text } from '../../components/primitives/Layout.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { CellViewer } from './CellViewer.js';
import { ResultGrid } from './ResultGrid.js';
import { copyCells, copyTextNow, selectedData, type CopyCellsInput } from './copyCells.js';
import { canCopyAsUpdate, columnNames, formatCopy, type CopyFormat } from './copyFormats.js';
import { fullValueRequest } from './fullValue.js';
import type { GridSelection } from './gridSelection.js';
import type { RunStore, StatementResult } from './runStore.js';
import { COPY_FORMATS, useCopyPrefs } from './useCopyPrefs.js';

/*
 * Databases beta: the results of a tab's last run. One tab per statement (`Result 1`, …, `Error`
 * in the danger tone, or `N rows affected`); a single statement shows no tab bar. A rowset is a
 * ResultGrid with the cell viewer beside it; a write says how many rows it changed; an error
 * shows the server's message.
 *
 * A rowset has a toolbar with the Copy as menu (format and "Copy with headers", kept by
 * useCopyPrefs) and owns the grid's selection. Copying maps the selection's view rows back
 * through the grid's sort to loaded rows (G14) and formats them; a value cut at 64 KB is
 * fetched in full first, then written with navigator.clipboard. SQL is never written with a
 * value still cut short. Only a `visible` panel contributes its palette commands: hidden
 * consoles stay mounted.
 */

const affected = (n: number) => `${n} ${n === 1 ? 'row' : 'rows'} affected`;

function tabLabel(r: StatementResult, i: number): string {
  if (r.status === 'error') return 'Error';
  if (r.status === 'ok') return affected(r.affectedRows ?? 0);
  return `Result ${i + 1}`;
}

/** The open cell: which result, and where in its (unsorted) rows. */
interface Open { runId: string | null; index: number; row: number; col: number }

export function ResultsPanel({ dataSourceId, store, visible = true }: { dataSourceId: string; store: RunStore; visible?: boolean }) {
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
            dataSourceId={dataSourceId}
            visible={visible}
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

function ResultBody({ result: r, dataSourceId, visible, onLoadMore, onOpenCell }: {
  result: StatementResult;
  dataSourceId: string;
  visible: boolean;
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
  return <RowsView result={r} dataSourceId={dataSourceId} visible={visible} onLoadMore={onLoadMore} onOpenCell={onOpenCell} />;
}

const FORMAT_LABEL: Record<CopyFormat, string> = {
  tsv: 'TSV', csv: 'CSV', json: 'JSON', markdown: 'Markdown',
  'sql-insert': 'SQL INSERT', 'sql-update': 'SQL UPDATE', lines: 'One Row per Line',
};
const isSql = (f: CopyFormat) => f === 'sql-insert' || f === 'sql-update';

const CUT_TOAST = 'Some values were copied cut at 64 KB: they can’t be looked up without a primary key.';
const SQL_CUT_TOAST = 'Not copied: some values are cut at 64 KB and can’t be looked up, so the SQL would be wrong. Copy as TSV or JSON instead.';
const UPDATE_REFUSED_TOAST = 'Not copied: SQL UPDATE needs the table’s primary key and a column to set in the selection.';
const UPDATE_TIP = 'Needs the table’s primary key in the result';
const INSERT_TIP = 'A column name is empty or longer than 64 characters';

const NO_COMMANDS: readonly Command[] = [];

function writeClipboard(text: string, failTitle: string) {
  const clip = navigator.clipboard;
  if (!clip) { toastError(new Error('The clipboard isn’t available.'), failTitle); return Promise.resolve(); }
  return clip.writeText(text).catch((err: unknown) => { toastError(err, failTitle); });
}

/** Whether SQL INSERT can name these columns (quoteIdent refuses an empty or over-long name). */
function insertNamesOk(columns: DbResultColumn[]): boolean {
  try { formatCopy('sql-insert', { columns, rows: [], headers: false }); return true; } catch { return false; }
}

/** A rowset: the toolbar with Copy as, and the grid with its selection and copy. */
function RowsView({ result: r, dataSourceId, visible, onLoadMore, onOpenCell }: {
  result: StatementResult;
  dataSourceId: string;
  visible: boolean;
  onLoadMore(index: number): void;
  onOpenCell(row: number, col: number): void;
}) {
  const { format, headers, setFormat, setHeaders } = useCopyPrefs();
  const [selection, setSelection] = useState<GridSelection | null>(null);
  const [order, setOrder] = useState<readonly number[] | null>(null);
  const [copying, setCopying] = useState(0);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const menuButton = useRef<HTMLSpanElement>(null);
  const commandKey = useId();

  /** The columns a copy would take: the selection's, else every column. */
  const targetCols = useMemo(() => {
    if (!selection) return r.columns;
    return selectedData(selection, null, r.rows.length, r.columns.length).cols.map((c) => r.columns[c]!);
  }, [selection, r.columns, r.rows.length]);
  const canUpdate = canCopyAsUpdate(targetCols);
  const canInsert = insertNamesOk(targetCols);

  const finishLater = useCallback(async (input: CopyCellsInput) => {
    setCopying((n) => n + 1);
    try {
      const { text, unfetched } = await copyCells(input);
      if (unfetched > 0 && isSql(input.format)) { pushToast(SQL_CUT_TOAST, 'warn'); return; }
      await writeClipboard(text, 'Couldn’t copy');
      if (unfetched > 0) pushToast(CUT_TOAST, 'warn');
    } catch (err) {
      toastError(err, `Couldn’t copy as ${FORMAT_LABEL[input.format]}`);
    } finally {
      setCopying((n) => n - 1);
    }
  }, []);

  /** The copy text now, or null when it is written later (a value is fetched) or refused. */
  const copy = useCallback((sel: GridSelection): string | null => {
    const { rows, cols } = selectedData(sel, order, r.rows.length, r.columns.length);
    if (rows.length === 0 || cols.length === 0) return null;
    if (format === 'sql-update' && !canCopyAsUpdate(cols.map((c) => r.columns[c]!))) {
      pushToast(UPDATE_REFUSED_TOAST, 'warn');
      return null;
    }
    const input: CopyCellsInput = { dataSourceId, columns: r.columns, rows: rows.map((d) => r.rows[d]!), cols, format, headers };
    let now: string | null;
    try {
      now = copyTextNow(input);
    } catch (err) {
      toastError(err, `Couldn’t copy as ${FORMAT_LABEL[format]}`);
      return null;
    }
    if (now === null) void finishLater(input);
    return now;
  }, [order, r.rows, r.columns, format, headers, dataSourceId, finishLater]);

  const copyNames = useCallback((cols: number[]) => {
    void writeClipboard(columnNames(cols.map((c) => r.columns[c]!)), 'Couldn’t copy');
  }, [r.columns]);

  const commands = useMemo<Command[]>(() => [
    {
      id: 'database:copy-selection', title: 'Copy selection', category: 'Beta', keywords: 'database grid rows cells clipboard',
      shortcut: 'mod+c', icon: ClipboardCopy, source: 'database', when: selection !== null,
      run: () => {
        if (!selection) return;
        const text = copy(selection);
        if (text !== null) void writeClipboard(text, 'Couldn’t copy');
      },
    },
    {
      id: 'database:select-all-rows', title: 'Select all rows', category: 'Beta', keywords: 'database grid selection',
      shortcut: 'mod+a', source: 'database', when: r.rows.length > 0, run: () => setSelection({ kind: 'all' }),
    },
    ...COPY_FORMATS.map((f): Command => ({
      id: `database:copy-format:${f}`, title: `Copy as ${FORMAT_LABEL[f]}`, category: 'Beta',
      keywords: 'database grid clipboard format', source: 'database', checked: format === f,
      when: (f !== 'sql-update' || canUpdate) && (f !== 'sql-insert' || canInsert), run: () => setFormat(f),
    })),
    {
      id: 'database:copy-headers', title: 'Copy with headers', category: 'Beta', keywords: 'database grid clipboard column names',
      source: 'database', checked: headers, run: () => setHeaders(!headers),
    },
  ], [selection, copy, r.rows.length, format, headers, canUpdate, canInsert, setFormat, setHeaders]);
  // One key per grid: a hidden console's grid contributes nothing.
  useRegisterCommands(`database-grid:${commandKey}`, visible ? commands : NO_COMMANDS);

  const menuItems: ContextMenuEntry[] = [
    ...COPY_FORMATS.map((f): ContextMenuEntry => {
      const off = (f === 'sql-update' && !canUpdate) || (f === 'sql-insert' && !canInsert);
      return {
        id: `format-${f}`, label: FORMAT_LABEL[f], checked: format === f, disabled: off,
        tooltip: off ? (f === 'sql-update' ? UPDATE_TIP : INSERT_TIP) : undefined,
        onClick: () => setFormat(f),
      };
    }),
    { separator: true },
    { id: 'headers', label: 'Copy with Headers', checked: headers, onClick: () => setHeaders(!headers) },
  ];

  return (
    <div className="argus-db-results-grid">
      <Row gap={1} className="argus-db-results-toolbar">
        <Spacer />
        <span ref={menuButton}>
          <Button
            size="sm"
            variant="ghost"
            icon={ClipboardCopy}
            iconRight={ChevronDown}
            onClick={() => {
              if (menuAt) { setMenuAt(null); return; }
              const rect = menuButton.current?.getBoundingClientRect();
              setMenuAt({ x: rect?.left ?? 0, y: rect?.bottom ?? 0 });
            }}
          >
            {`Copy as ${FORMAT_LABEL[format]}`}
          </Button>
        </span>
      </Row>
      <ResultGrid
        columns={r.columns}
        rows={r.rows}
        hasMore={r.hasMore}
        loadingMore={r.loadingMore}
        onLoadMore={() => onLoadMore(r.index)}
        onOpenCell={onOpenCell}
        onSortChange={setOrder}
        footerNote={r.status === 'rows' ? r.message : undefined}
        selection={selection}
        onSelectionChange={setSelection}
        onCopy={copy}
        onCopyColumnNames={copyNames}
        copying={copying > 0}
      />
      {menuAt && createPortal(
        <ContextMenu x={menuAt.x} y={menuAt.y} items={menuItems} onClose={() => setMenuAt(null)} anchor={menuButton} />,
        document.body,
      )}
    </div>
  );
}
