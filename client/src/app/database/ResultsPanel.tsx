import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ChevronDown, ClipboardCopy, Download, Rows3 } from 'lucide-react';
import type { DataSourceView, DbExportRequest, DbResultColumn, DbTableDetail } from '@argus/shared';
import { api } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { Button } from '../../components/primitives/Button.js';
import { ContextMenu, type ContextMenuEntry } from '../../components/primitives/ContextMenu.js';
import { EmptyState, LoadingState } from '../../components/primitives/States.js';
import { Row, Spacer, Stack, Text } from '../../components/primitives/Layout.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { CellViewer } from './CellViewer.js';
import { ExportSheet } from './ExportSheet.js';
import { ResultGrid } from './ResultGrid.js';
import { copyCells, copyTextNow, selectedData, type CopyCellsInput } from './copyCells.js';
import { canCopyAsUpdate, columnNames, formatCopy, notCopiedAsUpdate, PRIMARY_KEY_NOT_LOADED, type CopyFormat, type UpdatePlan } from './copyFormats.js';
import { fullValueRequest } from './fullValue.js';
import type { GridSelection } from './gridSelection.js';
import type { RunStore, StatementResult } from './runStore.js';
import { tableKey, type SchemaTreeStore, type TreeLoad } from './schemaTreeStore.js';
import { COPY_FORMATS, useCopyPrefs } from './useCopyPrefs.js';
import { buildExportRequest, exportName, exportSentColumns, rowsTooLarge, useDbExport, type DbExportHandle, type ExportChoice } from './useDbExport.js';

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
 *
 * Export… (toolbar, header menu, palette) opens the export sheet; one export at a time per
 * panel. The window's export tracker follows it (closing the tab doesn't cancel it, and its toast
 * still comes); the panel reads its progress by run store into the footer, with Cancel. Rows
 * too large for the request body leave only Whole result. A whole export from a prod data
 * source asks first.
 */

const affected = (n: number) => `${n} ${n === 1 ? 'row' : 'rows'} affected`;

function tabLabel(r: StatementResult, i: number): string {
  if (r.status === 'error') return 'Error';
  if (r.status === 'ok') return affected(r.affectedRows ?? 0);
  return `Result ${i + 1}`;
}

/** The open cell: which result, and where in its (unsorted) rows. */
interface Open { runId: string | null; index: number; row: number; col: number }

/** Where Copy as SQL UPDATE finds a table's primary key: the data source's schema tree. */
export type TableDetails = Pick<SchemaTreeStore, 'getSnapshot' | 'subscribe' | 'describe'>;

export function ResultsPanel({ dataSource, store, visible = true, tree }: {
  dataSource: DataSourceView;
  store: RunStore;
  visible?: boolean;
  /** The schema tree of this result's data source; without it SQL UPDATE stays off. */
  tree?: TableDetails;
}) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { results, runId } = state;
  // The selected result and the open cell belong to the run they were picked in.
  const [picked, setPicked] = useState<{ runId: string | null; pos: number }>({ runId, pos: 0 });
  const [open, setOpen] = useState<Open | null>(null);
  const pos = picked.runId === runId ? Math.min(picked.pos, Math.max(results.length - 1, 0)) : 0;
  const current = results[pos];
  const viewer = open && open.runId === runId && current && open.index === current.index ? open : null;
  const exporter = useDbExport(dataSource, { key: store, paused: !visible });
  const dataSourceId = dataSource.id;
  // A question the server asked about the last run's result doesn't carry over to a new run.
  const { dismissConfirm } = exporter;
  useEffect(() => { dismissConfirm(); }, [runId, dismissConfirm]);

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
            dataSource={dataSource}
            tabId={store.tabId}
            runId={runId}
            exporter={exporter}
            visible={visible}
            tree={tree}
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

/** What a rowset needs to export: its data source, where the server finds the run, and the export. */
interface ExportProps {
  dataSource: DataSourceView;
  tabId: string;
  runId: string | null;
  exporter: DbExportHandle;
}

function ResultBody({ result: r, visible, tree, onLoadMore, onOpenCell, ...exp }: ExportProps & {
  result: StatementResult;
  visible: boolean;
  tree: TableDetails | undefined;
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
  return <RowsView result={r} visible={visible} tree={tree} onLoadMore={onLoadMore} onOpenCell={onOpenCell} {...exp} />;
}

const FORMAT_LABEL: Record<CopyFormat, string> = {
  tsv: 'TSV', csv: 'CSV', json: 'JSON', markdown: 'Markdown',
  'sql-insert': 'SQL INSERT', 'sql-update': 'SQL UPDATE', lines: 'One Row per Line',
};
const isSql = (f: CopyFormat) => f === 'sql-insert' || f === 'sql-update';

const CUT_TOAST = 'Some values were copied cut at 64 KB: they can’t be looked up without a primary key.';
const SQL_CUT_TOAST = 'Not copied: some values are cut at 64 KB and can’t be looked up, so the SQL would be wrong. Copy as TSV or JSON instead.';
const INSERT_TIP = 'A column, table or schema name is empty or longer than 64 characters';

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

const noSubscribe = () => () => {};

/**
 * The table's full primary key from its cached detail, or null with why not: SQL UPDATE must
 * never be written with a WHERE that misses part of a composite key (the result's own
 * primaryKey flags can't prove the key is whole).
 */
function primaryKeyOf(
  loadOf: ((key: string) => TreeLoad<DbTableDetail> | undefined) | null, col: DbResultColumn | undefined,
): { key: string[] } | { key: null; why: string } {
  if (!loadOf || !col?.table) return { key: null, why: PRIMARY_KEY_NOT_LOADED };
  const load = loadOf(tableKey(col.schema, col.table));
  if (load?.status === 'ready' && load.data) return { key: load.data.columns.filter((c) => c.primaryKey).map((c) => c.name) };
  if (load?.status === 'error') return { key: null, why: 'Couldn’t load the table’s primary key' };
  return { key: null, why: 'Loading the table’s primary key' };
}

/** A rowset: the toolbar with Copy as, and the grid with its selection and copy. */
function RowsView({ result: r, visible, tree, onLoadMore, onOpenCell, dataSource, tabId, runId, exporter }: ExportProps & {
  result: StatementResult;
  visible: boolean;
  tree: TableDetails | undefined;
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
  const dataSourceId = dataSource.id;
  const [exportOpen, setExportOpen] = useState(false);
  /** A whole export from a prod source, waiting on the question. */
  const [asking, setAsking] = useState<DbExportRequest | null>(null);
  const exporting = exporter.exporting;
  const confirming = asking ?? exporter.needsConfirm;
  const openExport = useCallback(() => { if (!exporting) setExportOpen(true); }, [exporting]);

  // Rows sent in the request body must fit the route's limit; past it only Whole result is left.
  const tooLarge = useMemo(() => {
    if (!exportOpen) return { selection: false, loaded: false };
    const all = r.columns.map((_, i) => i);
    const picked = selection ? selectedData(selection, order, r.rows.length, r.columns.length) : null;
    return {
      // A selection's body also carries the key columns that complete its cut values.
      selection: picked ? rowsTooLarge(picked.rows.map((d) => r.rows[d]!), exportSentColumns(r.columns, picked.cols)) : false,
      loaded: rowsTooLarge(r.rows, all),
    };
  }, [exportOpen, r.columns, r.rows, selection, order]);

  const onExport = useCallback((choice: ExportChoice) => {
    setExportOpen(false);
    if (exporter.exporting) return;
    const req = buildExportRequest(choice, {
      name: exportName(r.columns), columns: r.columns, rows: r.rows, order, selection,
      source: { tabId, runId: runId ?? '', index: r.index },
    });
    if (req.scope === 'whole' && dataSource.color === 'prod') { setAsking(req); return; }
    void exporter.start(req);
  }, [r.columns, r.rows, r.index, order, selection, tabId, runId, dataSource.color, exporter]);

  /** The column indexes a copy would take: the selection's, else every column. */
  const targetIdx = useMemo(() => {
    if (!selection) return r.columns.map((_, i) => i);
    return selectedData(selection, null, r.rows.length, r.columns.length).cols;
  }, [selection, r.columns, r.rows.length]);
  const targetCols = useMemo(() => targetIdx.map((c) => r.columns[c]!), [targetIdx, r.columns]);
  // The first target column's table: its detail holds the primary key SQL UPDATE needs. Only that
  // table's entry is subscribed to, so a change elsewhere in the tree doesn't re-render the grid.
  const srcSchema = targetCols[0]?.schema ?? '';
  const srcTable = targetCols[0]?.table ?? '';
  const srcKey = srcTable ? tableKey(srcSchema, srcTable) : null;
  const srcLoadNow = useCallback(() => (tree && srcKey ? tree.getSnapshot().tables[srcKey] : undefined), [tree, srcKey]);
  const srcLoad = useSyncExternalStore(tree?.subscribe ?? noSubscribe, srcLoadNow);

  /** Copy as SQL UPDATE for these columns: the columns to copy, or why it can't be. */
  const updatePlan = useCallback((cols: readonly number[]): UpdatePlan & { primaryKey?: string[] } => {
    const col = r.columns[cols[0] ?? -1];
    // Another table than the subscribed one (a copy of a selection not yet in state) reads the tree as it is now.
    const loadOf = (key: string) => (key === srcKey ? srcLoad : tree?.getSnapshot().tables[key]);
    const pk = primaryKeyOf(tree ? loadOf : null, col);
    const plan = canCopyAsUpdate(r.columns, cols, pk.key);
    if (plan.ok) {
      // One dummy row through the formatter: a name quoteIdent refuses disables the item.
      const columns = plan.cols.map((c) => r.columns[c]!);
      try {
        formatCopy('sql-update', { columns, rows: [columns.map(() => null)], headers: false, primaryKey: pk.key! });
      } catch {
        return { ok: false, reason: INSERT_TIP };
      }
      return { ...plan, primaryKey: pk.key! };
    }
    return pk.key === null && plan.reason === PRIMARY_KEY_NOT_LOADED ? { ok: false, reason: pk.why } : plan;
  }, [tree, srcKey, srcLoad, r.columns]);

  // Asked for only once SQL UPDATE may be wanted (the Copy as menu is open or it is the format),
  // and again when the detail is dropped (a console write or DDL made the tree forget it).
  const wantKey = format === 'sql-update' || menuAt !== null;
  const srcMissing = srcLoad === undefined;
  useEffect(() => {
    if (tree && wantKey && srcTable) void tree.describe(srcSchema, srcTable);
  }, [tree, wantKey, srcSchema, srcTable, srcMissing]);

  const update = useMemo(() => updatePlan(targetIdx), [updatePlan, targetIdx]);
  const canUpdate = update.ok;
  const updateTip = update.ok ? undefined : update.reason;
  const canInsert = insertNamesOk(targetCols);

  // Each copy gets a number; starting one aborts the fetches of the one before, and a copy
  // that is no longer the latest writes nothing. Unmounting (the tab closed) aborts too.
  const lastCopy = useRef<{ seq: number; ctrl: AbortController | null }>({ seq: 0, ctrl: null });
  const beginCopy = useCallback(() => {
    lastCopy.current.ctrl?.abort();
    lastCopy.current = { seq: lastCopy.current.seq + 1, ctrl: null };
    return lastCopy.current.seq;
  }, []);
  useEffect(() => () => { lastCopy.current.ctrl?.abort(); lastCopy.current.seq++; }, []);

  const finishLater = useCallback(async (input: CopyCellsInput, seq: number) => {
    const ctrl = new AbortController();
    lastCopy.current.ctrl = ctrl;
    const current = () => lastCopy.current.seq === seq && !ctrl.signal.aborted;
    setCopying((n) => n + 1);
    try {
      const { text, unfetched } = await copyCells(input, undefined, ctrl.signal);
      if (!current()) return;
      if (unfetched > 0 && isSql(input.format)) { pushToast(SQL_CUT_TOAST, 'warn'); return; }
      await writeClipboard(text, 'Couldn’t copy');
      if (unfetched > 0) pushToast(CUT_TOAST, 'warn');
    } catch (err) {
      if (current()) toastError(err, `Couldn’t copy as ${FORMAT_LABEL[input.format]}`);
    } finally {
      setCopying((n) => n - 1);
    }
  }, []);

  /** The copy text now, or null when it is written later (a value is fetched) or refused. */
  const copy = useCallback((sel: GridSelection): string | null => {
    const seq = beginCopy();
    const { rows, cols } = selectedData(sel, order, r.rows.length, r.columns.length);
    if (rows.length === 0 || cols.length === 0) return null;
    let copyCols: readonly number[] = cols;
    let primaryKey: string[] | undefined;
    if (format === 'sql-update') {
      const plan = updatePlan(cols);
      if (!plan.ok) { pushToast(`${notCopiedAsUpdate(plan.reason)}.`, 'warn'); return null; }
      copyCols = plan.cols;
      primaryKey = plan.primaryKey;
    }
    const input: CopyCellsInput = { dataSourceId, columns: r.columns, rows: rows.map((d) => r.rows[d]!), cols: copyCols, format, headers, primaryKey };
    let now: string | null;
    try {
      now = copyTextNow(input);
    } catch (err) {
      toastError(err, `Couldn’t copy as ${FORMAT_LABEL[format]}`);
      return null;
    }
    if (now === null) void finishLater(input, seq);
    return now;
  }, [order, r.rows, r.columns, format, headers, dataSourceId, finishLater, updatePlan, beginCopy]);

  const copyNames = useCallback((cols: number[]) => {
    beginCopy();
    void writeClipboard(columnNames(cols.map((c) => r.columns[c]!)), 'Couldn’t copy');
  }, [r.columns, beginCopy]);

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
    {
      id: 'database:export', title: 'Export results…', category: 'Beta', keywords: 'database grid save file csv json xlsx sql',
      icon: Download, source: 'database', when: !exporting, run: openExport,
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
  ], [selection, copy, r.rows.length, format, headers, canUpdate, canInsert, setFormat, setHeaders, exporting, openExport]);
  // One key per grid: a hidden console's grid contributes nothing.
  useRegisterCommands(`database-grid:${commandKey}`, visible ? commands : NO_COMMANDS);

  const menuItems: ContextMenuEntry[] = [
    ...COPY_FORMATS.map((f): ContextMenuEntry => {
      const off = (f === 'sql-update' && !canUpdate) || (f === 'sql-insert' && !canInsert);
      return {
        id: `format-${f}`, label: FORMAT_LABEL[f], checked: format === f, disabled: off,
        tooltip: off ? (f === 'sql-update' ? updateTip : INSERT_TIP) : undefined,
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
        <Button size="sm" variant="ghost" icon={Download} disabled={exporting} onClick={openExport}>Export…</Button>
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
        onExport={exporting ? undefined : openExport}
        footerStatus={exporter.active && (
          <Row gap={1}>
            <Text size="caption" tone="muted" role="status">{`Exporting… ${exporter.active.rows.toLocaleString()} ${exporter.active.rows === 1 ? 'row' : 'rows'}`}</Text>
            <Button size="sm" variant="ghost" onClick={() => { void exporter.cancel(); }}>Cancel</Button>
          </Row>
        )}
      />
      <ExportSheet
        isOpen={exportOpen && visible}
        hasSelection={selection !== null}
        loadedRows={r.rows.length}
        prod={dataSource.color === 'prod'}
        tooLarge={tooLarge}
        canWhole={runId !== null}
        onExport={onExport}
        onCancel={() => setExportOpen(false)}
      />
      <AlertSheet
        isOpen={confirming !== null && visible}
        title={`Export the whole result from ${dataSource.name}?`}
        message={`This runs the statement again on ${dataSource.name}, which can be a heavy query.`}
        confirmLabel="Export"
        onConfirm={() => {
          const req = confirming;
          setAsking(null);
          exporter.dismissConfirm();
          if (req) void exporter.start({ ...req, confirmed: true });
        }}
        onCancel={() => { setAsking(null); exporter.dismissConfirm(); }}
      />
      {menuAt && createPortal(
        <ContextMenu x={menuAt.x} y={menuAt.y} items={menuItems} onClose={() => setMenuAt(null)} anchor={menuButton} />,
        document.body,
      )}
    </div>
  );
}
