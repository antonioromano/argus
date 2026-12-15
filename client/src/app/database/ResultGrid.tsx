import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, MutableRefObject, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Rows3 } from 'lucide-react';
import Papa from 'papaparse';
import type { DbCell, DbEditValue, DbResultColumn } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { ContextMenu, type ContextMenuEntry } from '../../components/primitives/ContextMenu.js';
import { Icon } from '../../components/primitives/Icon.js';
import { EmptyState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { useDensity } from '../../context/density-context.js';
import { CellEditor, type EditMove } from './CellEditor.js';
import { isBinaryType, type Editability } from './editability.js';
import { changesetConflict, editRefusal, pasteTargets, type AddedRow, type PendingEdits } from './editModel.js';
import { selectedBlock, type GridSelection } from './gridSelection.js';
import { cellText, sortOrder, type SortDir } from './gridSort.js';

/*
 * Databases beta: the read-only result grid, DataGrip style.
 *
 * Rows are virtualized (only the visible ones plus overscan are in the DOM) and each row is
 * memoized on its own cell array: the run store appends a chunk by copying the outer array
 * only, so rows already loaded do not render again. Columns are keyed by index, since a result
 * can repeat a name (`SELECT a.id, b.id`).
 *
 * Sorting is local to the loaded rows and lives here (ruling F18); `onSortChange` reports the
 * view → data row mapping so copy and export can follow it. With `serverSort` (a table tab) a
 * header click asks for a new server order instead: rows stay as sent, the arrow shows the
 * server's order, and `onSortChange` reports identity (null), so view rows are data rows (G14).
 * The active cell is kept on its data row; `onOpenCell` gets the index into `rows`. ArrowUp from
 * the first row reaches the header, where Enter or Space sorts: the grid stays one tab stop.
 *
 * Selection (controlled by the parent) is in view rows: a click or a plain move selects the
 * active cell, shift extends the range, the gutter selects rows, the header context menu a
 * column; sorting drops it. Copy and Select All arrive as DOM events, not keydown (ruling G7):
 * the Edit menu's `copy` / `selectAll` roles own ⌘C / ⌘A in Electron and run the editor
 * command on the focused element. So while the grid has focus it takes the document's
 * `beforecopy` (cancelling it is what enables Copy with no text selected), `copy`, and a
 * `selectstart` / `selectionchange` not caused by a mouse press, which becomes Select All.
 *
 * Editing (Plan 4) comes with the optional `edit` prop; without it the grid is read-only exactly
 * as before. Added rows render after the loaded rows (gutter `+`) and are known by id; pending
 * edits are keyed by data row, so a sort or a Load more never moves them. Enter, F2 or a
 * double-click edits an editable cell (a read-only one opens the cell viewer as before): inline
 * in a CellEditor, or in the cell viewer for long, multi-line and JSON values; a truncated cell
 * is loaded in full first. Paste arrives as the DOM `paste` event (the Edit menu's `paste` role
 * owns ⌘V, ruling G7), ⌫ / Delete delete rows, ⌥⌘N adds one, ⌘S submits. Every refused edit
 * says why. While the cell editor has focus, the grid's clipboard and Select All handlers stand
 * aside so the input behaves natively.
 */

export interface GridEditProps {
  editability: Extract<Editability, { editable: true }>;
  pending: PendingEdits;
  /** Highlight for the failed change's row. */
  failed: { kind: 'row'; row: number } | { kind: 'added'; id: string } | null;
  /** Why it failed: announced on the row (`Failed: <reason>`). */
  failedReason?: string | null;
  /** Data row indexes. */
  onEdit(edits: { row: number; col: number; value: DbEditValue }[]): void;
  onEditAdded(id: string, col: number, value: DbEditValue): void;
  onAddRow(): void;
  onDelete(rows: number[], addedIds: string[]): void;
  onRevert(rows: number[], addedIds: string[]): void;
  /** Full text of a truncated cell before editing; rejects when it can't be fetched. */
  loadFull(row: number, col: number): Promise<string>;
  /** Opens the cell viewer in edit mode (long / multi-line / JSON values). */
  onEditLong(target: { row: number; col: number } | { id: string; col: number }, value: DbEditValue): void;
  /** ⌘S. */
  onSubmit(): void;
  /** Cells a paste or Set to NULL skipped because they can't be edited (called only when > 0). */
  onPasteSkipped(count: number): void;
}

interface ResultGridProps {
  columns: DbResultColumn[];
  rows: DbCell[][];
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore(): void;
  /** `rowIndex` is the index in `rows` (unsorted). */
  onOpenCell(rowIndex: number, colIndex: number): void;
  /** The data row index of each view row, or null when unsorted. Called when it changes. */
  onSortChange?(order: readonly number[] | null): void;
  /** Shown beside Load more: why the last Load more failed. */
  footerNote?: string;
  /** View-row coordinates; null when nothing is selected. */
  selection: GridSelection | null;
  onSelectionChange(s: GridSelection | null): void;
  /**
   * Copy `sel` (the selection, else the active cell). Returns the text to put on the clipboard
   * in the copy event, or null when the caller writes it later itself (or refuses the copy).
   */
  onCopy(sel: GridSelection): string | null;
  /** The header context menu's Copy Column Name(s). */
  onCopyColumnNames(cols: number[]): void;
  /** Full values are being fetched for a copy: the footer says so. */
  copying?: boolean;
  /** The header context menu's Export… (opens the export sheet); absent hides the item. */
  onExport?(): void;
  /** Shown in the footer after the row count: an export's progress and its Cancel. */
  footerStatus?: ReactNode;
  /** Editing; absent → a read-only grid. */
  edit?: GridEditProps;
  /** The server sorts (a table tab's ORDER BY): header clicks go to `onSort`, never a local sort. */
  serverSort?: ServerSort;
  /** Filled by the grid while `edit` is set: the palette's row actions, on the selection or the active cell. */
  editActions?: MutableRefObject<GridEditActions | null>;
}

/** A server-side order: the column and direction now applied, and how to ask for another. */
export interface ServerSort {
  column: string | null;
  dir: SortDir | null;
  /** asc → desc → none on the same column; another column starts at asc. `dir` null: no order. */
  onSort(column: string, dir: SortDir | null): void;
}

/** What the palette can ask an editable grid to do (the same as its keys and context menu). */
export interface GridEditActions { addRow(): void; deleteRows(): void; setNull(): void }

interface Sort { columns: DbResultColumn[]; col: number; dir: SortDir }
/** The active cell, on a data row (index into `rows`, so it follows its record through a sort
 *  or a Load more), on the header (`data: -1`) or on an added row (`added`, its id). */
interface Active { columns: DbResultColumn[]; data: number; col: number; added?: string }

/** A cell being edited: a loaded row by data index, or an added row by id. */
type EditTarget = { kind: 'row'; data: number; col: number } | { kind: 'added'; id: string; col: number };
interface Editing { columns: DbResultColumn[]; target: EditTarget; state: 'loading' | 'open'; initial: string | null; seq: number }
/** A view row resolved: a loaded row (data index) or an added row. */
type RowRef = { kind: 'row'; data: number } | { kind: 'added'; id: string };

/** Values from here on edit in the cell viewer instead of inline. */
const LONG_EDIT = 1000;
const NO_ADDED: readonly AddedRow[] = [];
const LOAD_FULL_FAILED = 'This value can’t be edited because it can’t be loaded in full.';
const isJsonType = (c: DbResultColumn | undefined) => !!c && /^json\b/i.test(c.type);
/** The editor's accessible name. */
const editLabel = (c: DbResultColumn | undefined) => `Edit ${c?.name ?? 'value'}`;

/** Longest text a cell renders; the CSS ellipsis hides the rest anyway. */
const CELL_TEXT_MAX = 1000;
/** Rows sampled to size the columns. */
const WIDTH_SAMPLE = 50;
const MIN_CH = 4;
const MAX_CH = 40;

function columnWidths(columns: DbResultColumn[], rows: DbCell[][]): number[] {
  const sample = rows.slice(0, WIDTH_SAMPLE);
  return columns.map((c, i) => {
    let w = c.name.length + 3; // room for the sort arrow
    for (const r of sample) {
      const t = cellText(r[i] ?? null);
      w = Math.max(w, t === null ? 4 : t.length + 1);
      if (w >= MAX_CH) break;
    }
    return Math.min(MAX_CH, Math.max(MIN_CH, w));
  });
}

function renderCell(c: DbCell | undefined): ReactNode {
  if (c === undefined) return '';
  if (c === null) return <span className="argus-db-null">NULL</span>;
  if (typeof c === 'number') return String(c);
  if (typeof c === 'string') return c.length > CELL_TEXT_MAX ? c.slice(0, CELL_TEXT_MAX) : c;
  return (
    <>
      {c.preview.length > CELL_TEXT_MAX ? c.preview.slice(0, CELL_TEXT_MAX) : c.preview}
      {c.truncated && <span className="argus-db-trunc">…</span>}
    </>
  );
}

const NO_CELLS: DbCell[] = [];
/** A cell's pending state in words: the tints are not the only cue. */
const EDIT_DESCRIPTION = { added: 'New', deleted: 'Will be deleted', modified: 'Changed' } as const;
const PASTE_PAST_END = 'Load all rows before pasting past the end.';
const leftOut = (n: number) => (n === 1
  ? '1 pasted cell was left out because it falls outside the grid.'
  : `${n} pasted cells were left out because they fall outside the grid.`);

/**
 * The clipboard text as rows of cells (TSV, quotes as spreadsheets write them). Trailing line
 * breaks are dropped. A text papaparse can't read (an unclosed quote) is split plainly on line
 * breaks and tabs instead, so a stray quote stays part of the value.
 */
function parseTsv(text: string): string[][] {
  const body = text.replace(/[\r\n]+$/, '');
  if (body === '') return [];
  const parsed = Papa.parse<string[]>(body, { delimiter: '\t' });
  if (parsed.errors.length === 0) return parsed.data;
  return body.split(/\r\n|\r|\n/).map((line) => line.split('\t'));
}

const cellId = (prefix: string, row: number, col: number) => `${prefix}-r${row}-c${col}`;

/** The selection's rectangle in view rows and columns (inclusive), or null for none. */
interface Bounds { r0: number; r1: number; c0: number; c1: number; wholeRows: boolean; wholeCols: boolean }
function boundsOf(sel: GridSelection | null, rowCount: number, colCount: number): Bounds | null {
  if (!sel) return null;
  const all = { r0: 0, r1: rowCount - 1, c0: 0, c1: colCount - 1 };
  switch (sel.kind) {
    case 'cells': return {
      r0: Math.min(sel.anchor.row, sel.focus.row), r1: Math.max(sel.anchor.row, sel.focus.row),
      c0: Math.min(sel.anchor.col, sel.focus.col), c1: Math.max(sel.anchor.col, sel.focus.col),
      wholeRows: false, wholeCols: false,
    };
    case 'rows': return { ...all, r0: Math.min(sel.from, sel.to), r1: Math.max(sel.from, sel.to), wholeRows: true, wholeCols: false };
    case 'columns': return { ...all, c0: Math.min(sel.from, sel.to), c1: Math.max(sel.from, sel.to), wholeRows: false, wholeCols: true };
    case 'all': return { ...all, wholeRows: true, wholeCols: true };
  }
}

const single = (row: number, col: number): GridSelection => ({ kind: 'cells', anchor: { row, col }, focus: { row, col } });

interface GridRowProps {
  row: DbCell[];
  viewIndex: number;
  top: number;
  height: number;
  template: string;
  numeric: readonly boolean[];
  /** The active column when the active cell is in this row, else -1. */
  activeCol: number;
  /** The selected columns of this row (inclusive), or -1 / -1. */
  selFrom: number;
  selTo: number;
  /** The whole row is selected (gutter or Select All). */
  rowSelected: boolean;
  idPrefix: string;
  /** Pending values of this row's cells (an added row's values), by column. */
  edits?: ReadonlyMap<number, DbEditValue>;
  /** The row's pending state; `failed` wins over the others. */
  rowEdit?: 'added' | 'deleted' | 'failed';
  /** A loaded row marked deleted (its cells keep the strike even when the row failed). */
  deleted?: boolean;
  /** Announced on the row: a failure's reason. */
  rowDescription?: string;
  /** An added row: its unset cells are left empty (the database fills them). */
  added?: boolean;
  /** Rendered in place of one cell's value: the cell editor, or Loading…. */
  overlay?: { col: number; node: ReactNode };
}

const GridRow = memo(function GridRow({
  row, viewIndex, top, height, template, numeric, activeCol, selFrom, selTo, rowSelected, idPrefix, edits, rowEdit, deleted, rowDescription, added, overlay,
}: GridRowProps) {
  return (
    <div
      role="row"
      aria-rowindex={viewIndex + 2}
      className="argus-db-grid-row"
      data-view={viewIndex}
      data-active={activeCol >= 0 || undefined}
      data-selected={rowSelected || undefined}
      data-edit={rowEdit}
      aria-description={rowDescription}
      style={{ top, height, gridTemplateColumns: template }}
    >
      <div role="rowheader" aria-colindex={1} className="argus-db-grid-gutter" aria-label={added ? 'New row' : undefined}>
        {added ? '+' : viewIndex + 1}
      </div>
      {numeric.map((num, c) => {
        const edited = edits?.has(c) ?? false;
        const cellEdit = added ? 'added' : deleted ? 'deleted' : edited ? 'modified' : undefined;
        return (
          <div
            key={c}
            id={cellId(idPrefix, viewIndex, c)}
            role="gridcell"
            aria-colindex={c + 2}
            aria-selected={c === activeCol || undefined}
            className="argus-db-grid-cell"
            data-col={c}
            data-numeric={num || undefined}
            data-selected={(c >= selFrom && c <= selTo) || undefined}
            data-edit={cellEdit}
            aria-description={cellEdit ? EDIT_DESCRIPTION[cellEdit] : undefined}
            data-editing={overlay?.col === c || undefined}
          >
            {overlay?.col === c ? overlay.node : renderCell(edited ? edits!.get(c) : added ? undefined : row[c] ?? null)}
          </div>
        );
      })}
    </div>
  );
});

export function ResultGrid({
  columns, rows, hasMore, loadingMore, onLoadMore, onOpenCell, onSortChange, footerNote,
  selection, onSelectionChange, onCopy, onCopyColumnNames, copying = false, onExport, footerStatus, edit, editActions, serverSort,
}: ResultGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const idPrefix = useId();
  const { csvRowH: rowHeight } = useDensity();

  // Sort and active cell belong to the result they were set on: a new result starts fresh.
  const [sortFor, setSort] = useState<Sort | null>(null);
  // A server order leaves no local one: rows are shown as sent.
  const sort = !serverSort && sortFor?.columns === columns ? sortFor : null;
  const added = edit?.pending.added ?? NO_ADDED;
  const loadedCount = rows.length;
  /** View rows: the loaded rows, then the added ones. */
  const total = loadedCount + added.length;
  const addedIndex = (id: string) => added.findIndex((r) => r.id === id);
  const [activeFor, setActive] = useState<Active | null>(null);
  const active = activeFor?.columns === columns && activeFor.col < columns.length
    && (activeFor.added !== undefined ? addedIndex(activeFor.added) >= 0 : activeFor.data < rows.length)
    ? activeFor : null;

  const order = useMemo(
    () => (sort ? sortOrder(rows, sort.col, sort.dir, columns[sort.col]?.numeric ?? false) : null),
    [rows, sort, columns],
  );
  const dataIndex = (view: number) => (order ? order[view] ?? view : view);
  const viewOf = useMemo(() => {
    if (!order) return null;
    const inv = new Array<number>(order.length);
    order.forEach((d, v) => { inv[d] = v; });
    return inv;
  }, [order]);
  const viewOfData = (data: number) => (viewOf ? viewOf[data] ?? data : data);
  /** The active cell's view row: -1 on the header, null when nothing is active. */
  const activeRow = active
    ? active.added !== undefined ? loadedCount + addedIndex(active.added) : active.data < 0 ? -1 : viewOfData(active.data)
    : null;
  /** The loaded or added row at a view position, or null past the end. */
  const rowAt = (view: number): RowRef | null => {
    if (view < 0) return null;
    if (view < loadedCount) return { kind: 'row', data: dataIndex(view) };
    const a = added[view - loadedCount];
    return a ? { kind: 'added', id: a.id } : null;
  };

  const reported = useRef<readonly number[] | null>(null);
  const onSortChangeRef = useRef(onSortChange);
  useEffect(() => { onSortChangeRef.current = onSortChange; });
  // A new order under the same sort (Load more while sorted) moves records between view rows:
  // the selection, kept in view rows, would then cover other records, so it is dropped. The
  // active cell stays on its record, so a copy then takes that record.
  const clearSelection = useRef(() => {});
  useEffect(() => { clearSelection.current = () => { if (selection) onSelectionChange(null); }; });
  useEffect(() => {
    if (reported.current === order) return;
    const before = reported.current;
    reported.current = order;
    onSortChangeRef.current?.(order);
    if (before && order) clearSelection.current();
  }, [order]);

  const widths = useMemo(() => columnWidths(columns, rows), [columns, rows]);
  const gutterCh = Math.max(4, String(total).length + 1);
  const gutter = `calc(${gutterCh}ch + var(--s-3))`;
  const template = useMemo(
    () => [gutter, ...widths.map((w) => `calc(${w}ch + var(--s-4))`)].join(' '),
    [gutter, widths],
  );
  const numeric = useMemo(() => columns.map((c) => c.numeric), [columns]);

  // The row being edited stays rendered while it is scrolled away, so its input keeps its text.
  const [editingFor, setEditing] = useState<Editing | null>(null);
  const editing = edit && editingFor?.columns === columns ? editingFor : null;
  const editingView = (() => {
    if (!editing) return null;
    const t = editing.target;
    if (t.kind === 'row') return t.data < rows.length ? viewOfData(t.data) : null;
    const i = addedIndex(t.id);
    return i < 0 ? null : loadedCount + i;
  })();
  const keepIndex = useRef<number | null>(null);
  keepIndex.current = editingView;

  // eslint-disable-next-line react-hooks/incompatible-library -- @tanstack/react-virtual is not React-Compiler-compatible
  const virtualizer = useVirtualizer({
    count: total,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
    rangeExtractor: (range) => {
      const out = defaultRangeExtractor(range);
      const keep = keepIndex.current;
      if (keep === null || keep >= range.count || out.includes(keep)) return out;
      return [...out, keep].sort((a, b) => a - b);
    },
    // The sticky header takes the first row's height above the body.
    paddingStart: rowHeight,
    scrollPaddingStart: rowHeight,
  });
  // Rows are estimate-sized only, so a density change must drop the cached sizes.
  useEffect(() => { virtualizer.measure(); }, [virtualizer, rowHeight]);

  // Bring the active cell into view after a keyboard move or a click, never because rows
  // arrived: a record that a Load more moves under a sort does not drag the viewport along.
  const [moves, setMoves] = useState(0);
  const latest = useRef<{ row: number | null; col: number }>({ row: null, col: 0 });
  useEffect(() => { latest.current = { row: activeRow, col: active?.col ?? 0 }; });
  useEffect(() => {
    const { row, col } = latest.current;
    if (moves === 0 || row === null) return;
    if (row >= 0) virtualizer.scrollToIndex(row, { align: 'auto' });
    const el = document.getElementById(cellId(idPrefix, row, col));
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [moves, virtualizer, idPrefix]);
  const activate = (row: number, col: number) => {
    const ref = rowAt(row);
    setActive(ref?.kind === 'added' ? { columns, data: -2, col, added: ref.id } : { columns, data: row < 0 ? -1 : dataIndex(row), col });
    setMoves((m) => m + 1);
  };
  /** Where a shift-extended range starts: the range's anchor, else the active cell. */
  const anchorFor = (fallback: { row: number; col: number }) => {
    if (selection?.kind === 'cells') return selection.anchor;
    if (active && activeRow !== null && activeRow >= 0) return { row: activeRow, col: active.col };
    return fallback;
  };
  /** Moves the active cell; the selection follows it, or grows from its anchor with shift. */
  const moveTo = (row: number, col: number, extend = false) => {
    activate(row, col);
    if (row < 0) { if (selection) onSelectionChange(null); return; }
    onSelectionChange(extend ? { kind: 'cells', anchor: anchorFor({ row, col }), focus: { row, col } } : single(row, col));
  };

  const cycleSort = (col: number) => {
    if (serverSort) {
      const name = columns[col]?.name;
      if (name === undefined) return;
      const cur = serverSort.column === name ? serverSort.dir : null;
      // A new order is a new run: the result (and its selection) is replaced once it comes back.
      serverSort.onSort(name, cur === null ? 'asc' : cur === 'asc' ? 'desc' : null);
      return;
    }
    if (!sort || sort.col !== col) setSort({ columns, col, dir: 'asc' });
    else if (sort.dir === 'asc') setSort({ columns, col, dir: 'desc' });
    else setSort(null);
    // The selection is in view rows: under a new order it would cover other records.
    if (selection) onSelectionChange(null);
  };

  const cellAt = (target: EventTarget): { row: number; col: number } | null => {
    const cell = (target as HTMLElement).closest?.<HTMLElement>('[data-col]');
    const row = cell?.closest<HTMLElement>('[data-view]');
    if (!cell || !row) return null;
    return { row: Number(row.dataset.view), col: Number(cell.dataset.col) };
  };

  /** A mouse button is down in the grid: a selectstart now is a drag, not Select All. */
  const pointerDown = useRef(false);
  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    pointerDown.current = true;
    const gutter = (e.target as HTMLElement).closest?.<HTMLElement>('.argus-db-grid-gutter');
    const gutterRow = gutter?.closest<HTMLElement>('[data-view]');
    if (gutterRow) {
      const v = Number(gutterRow.dataset.view);
      let from = v;
      if (e.shiftKey) {
        if (selection?.kind === 'rows') from = selection.from;
        else if (active && activeRow !== null && activeRow >= 0) from = activeRow;
      }
      activate(v, active?.col ?? 0);
      onSelectionChange({ kind: 'rows', from, to: v });
      return;
    }
    const at = cellAt(e.target);
    if (at) moveTo(at.row, at.col, e.shiftKey);
  };
  const onDoubleClick = (e: MouseEvent) => {
    const at = cellAt(e.target);
    if (!at || startEdit(at.row, at.col)) return;
    if (at.row < loadedCount) onOpenCell(dataIndex(at.row), at.col);
  };

  const selectAll = () => { if (total > 0) onSelectionChange({ kind: 'all' }); };

  // ---- Editing ----------------------------------------------------------------------------

  const warn = (reason: string | null) => { if (reason) pushToast(reason, 'warn'); };
  const loadedCell = (data: number, col: number): DbCell => rows[data]?.[col] ?? null;
  const focusGrid = () => scrollRef.current?.focus({ preventScroll: true });
  const editSeq = useRef(0);
  const latestEditing = useRef<Editing | null>(null);
  useEffect(() => { latestEditing.current = editing; });

  /** Opens the editor on `value` (inline, or in the cell viewer when it is long). */
  const openEditor = (target: EditTarget, value: string | null, seq: number) => {
    if (!edit) return;
    const long = isJsonType(columns[target.col]) || (value !== null && (value.includes('\n') || value.length > LONG_EDIT));
    if (long) {
      setEditing(null);
      edit.onEditLong(target.kind === 'row' ? { row: target.data, col: target.col } : { id: target.id, col: target.col }, value);
      return;
    }
    setEditing({ columns, target, state: 'open', initial: value, seq });
  };

  /**
   * Starts editing the cell at a view position. False when the grid doesn't edit it (no `edit`,
   * or a read-only cell of a loaded row: the caller opens the cell viewer as before); true when
   * it was handled, including a refusal said in a toast.
   */
  const startEdit = (view: number, col: number): boolean => {
    if (!edit) return false;
    const e = edit.editability;
    const p = edit.pending;
    const ref = rowAt(view);
    if (!ref || col < 0 || col >= columns.length) return false;
    if (!e.cellEditable[col]) {
      if (ref.kind === 'row') return false;
      warn(e.cellReason[col] ?? 'This column can’t be edited.');
      return true;
    }
    const seq = ++editSeq.current;
    if (ref.kind === 'added') {
      const values = added.find((r) => r.id === ref.id)?.values;
      openEditor({ kind: 'added', id: ref.id, col }, values?.get(col) ?? null, seq);
      return true;
    }
    const target: EditTarget = { kind: 'row', data: ref.data, col };
    const loaded = loadedCell(ref.data, col);
    if (p.deleted.has(ref.data) || (loaded !== null && typeof loaded === 'object' && loaded.kind === 'binary')) {
      warn(editRefusal(p, ref.data, col, '', loaded, e));
      return true;
    }
    const cols = p.updates.get(ref.data);
    if (cols?.has(col)) { openEditor(target, cols.get(col) ?? null, seq); return true; }
    if (loaded === null || typeof loaded !== 'object') {
      openEditor(target, loaded === null ? null : String(loaded), seq);
      return true;
    }
    const full = p.full.get(`${ref.data}:${col}`);
    if (full !== undefined) { openEditor(target, full, seq); return true; }
    // A long text cell edits only once its full value is known (it is the change's original).
    setEditing({ columns, target, state: 'loading', initial: null, seq });
    edit.loadFull(ref.data, col).then(
      (text) => { if (latestEditing.current?.seq === seq) openEditor(target, text, seq); },
      () => {
        if (latestEditing.current?.seq !== seq) return;
        setEditing(null);
        pushToast(LOAD_FULL_FAILED, 'danger');
      },
    );
    return true;
  };

  /**
   * Sends values to cells (view positions): loaded rows in one onEdit, added rows one by one.
   * Returns the refusals, one reason per refused cell.
   */
  const applyValues = (cells: { view: number; col: number; value: DbEditValue }[]): string[] => {
    if (!edit) return [];
    const e = edit.editability;
    const p = edit.pending;
    const loaded: { row: number; col: number; value: DbEditValue }[] = [];
    const toAdded: { id: string; col: number; value: DbEditValue }[] = [];
    const refused: string[] = [];
    for (const c of cells) {
      const ref = rowAt(c.view);
      if (!ref || c.col >= columns.length) continue;
      const reason = ref.kind === 'row'
        ? editRefusal(p, ref.data, c.col, c.value, loadedCell(ref.data, c.col), e)
        : editRefusal(p, null, c.col, c.value, null, e);
      if (reason) refused.push(reason);
      else if (ref.kind === 'row') loaded.push({ row: ref.data, col: c.col, value: c.value });
      else toAdded.push({ id: ref.id, col: c.col, value: c.value });
    }
    if (loaded.length > 0) edit.onEdit(loaded);
    for (const a of toAdded) edit.onEditAdded(a.id, a.col, a.value);
    return refused;
  };

  const commitEdit = (value: DbEditValue, move: EditMove) => {
    const cur = editing;
    if (!cur || cur.state !== 'open') return;
    // A key in the editor (not a blur elsewhere) brings the focus back to the grid.
    const fromKey = (document.activeElement as HTMLElement | null)?.classList.contains('argus-db-cell-editor') ?? false;
    const view = editingView;
    setEditing(null);
    if (fromKey) focusGrid();
    if (value !== cur.initial && view !== null) warn(applyValues([{ view, col: cur.target.col, value }])[0] ?? null);
    if (view === null) return;
    if (move === 'down') moveTo(Math.min(total - 1, view + 1), cur.target.col);
    else if (move === 'right') moveTo(view, Math.min(columns.length - 1, cur.target.col + 1));
  };
  const cancelEdit = () => {
    const fromKey = (document.activeElement as HTMLElement | null)?.classList.contains('argus-db-cell-editor') ?? false;
    setEditing(null);
    if (fromKey) focusGrid();
  };

  /** The rows an action takes: the selection's, else the active cell's. */
  const targetRows = (views?: number[]): { rows: number[]; addedIds: string[] } => {
    const picked = views
      ?? (selection ? selectedBlock(selection, total, columns.length).rows : activeRow !== null && activeRow >= 0 ? [activeRow] : []);
    const out = { rows: [] as number[], addedIds: [] as string[] };
    for (const v of picked) {
      const ref = rowAt(v);
      if (ref?.kind === 'row') out.rows.push(ref.data);
      else if (ref) out.addedIds.push(ref.id);
    }
    return out;
  };
  const deleteTargets = (views?: number[]) => {
    if (!edit) return;
    const t = targetRows(views);
    if (t.rows.length > 0 || t.addedIds.length > 0) edit.onDelete(t.rows, t.addedIds);
  };

  // ⌥⌘N: the new row becomes active once the parent has added it.
  const wantNewRow = useRef<{ count: number; col: number } | null>(null);
  const addRowHere = () => {
    if (!edit) return;
    wantNewRow.current = { count: added.length, col: active?.col ?? 0 };
    edit.onAddRow();
  };
  useEffect(() => {
    const want = wantNewRow.current;
    if (!want || added.length <= want.count) return;
    wantNewRow.current = null;
    const view = loadedCount + added.length - 1;
    moveTo(view, Math.min(want.col, columns.length - 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the added rows change
  }, [added]);

  /** A paste: TSV from the clipboard over the selection (or the active cell), editable cells only. */
  const pasteText = (text: string) => {
    if (!edit) return;
    const matrix = parseTsv(text);
    if (matrix.length === 0) return;
    const block = currentBlock();
    if (!block) return;
    const targets = pasteTargets(matrix, block);
    // Past the block and the last loaded row while more can load: the rows it would fill aren't
    // here yet (and the added rows below aren't them).
    const inBlock = new Set(block.rows);
    if (hasMore && targets.some((t) => t.row >= loadedCount && !inBlock.has(t.row))) {
      pushToast(PASTE_PAST_END, 'warn');
      return;
    }
    const inside = targets.filter((t) => t.row < total && t.col < columns.length);
    const dropped = targets.length - inside.length;
    const refused = applyValues(inside.map((t) => ({ view: t.row, col: t.col, value: t.value }))).length;
    if (refused > 0) edit.onPasteSkipped(refused);
    if (dropped > 0) pushToast(leftOut(dropped), 'warn');
  };

  // Two touched rows naming one table row can't be submitted: say so before Submit does.
  // Keyed on the values, not the `edit` object, so a new props object alone doesn't recompute it.
  const editPending = edit?.pending;
  const editEditability = edit?.editability;
  const conflict = useMemo(
    () => (editPending && editEditability ? changesetConflict(editPending, rows, editEditability) : null),
    [editPending, editEditability, rows],
  );
  const conflictNote = conflict
    ? (() => {
      const [a, b] = [viewOfData(conflict.other) + 1, viewOfData(conflict.row) + 1].sort((x, y) => x - y);
      return `Rows ${a} and ${b} have the same primary key, so they can’t both be changed.`;
    })()
    : null;

  const onKeyDown = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      selectAll();
      return;
    }
    if (edit) {
      // ⌥ turns the key into a symbol on macOS: the physical key decides.
      if (mod && e.altKey && !e.shiftKey && (e.code === 'KeyN' || e.key.toLowerCase() === 'n')) {
        e.preventDefault();
        addRowHere();
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        edit.onSubmit();
        return;
      }
      if (!mod && !e.altKey && (e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        deleteTargets();
        return;
      }
      if (e.key === 'F2' && active && activeRow !== null && activeRow >= 0) {
        e.preventDefault();
        // A read-only loaded cell: F2 is only an edit key, so it says why instead.
        if (!startEdit(activeRow, active.col)) warn(edit.editability.cellReason[active.col] ?? 'This column can’t be edited.');
        return;
      }
    }
    if (total === 0 || columns.length === 0) return;
    const lastRow = total - 1;
    const lastCol = columns.length - 1;
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 0) / rowHeight) - 1);
    const cur = active && activeRow !== null ? { row: activeRow, col: active.col } : { row: 0, col: 0 };
    const onHeader = cur.row < 0;
    const jump = e.metaKey || e.ctrlKey;
    let next: { row: number; col: number } | null = null;
    switch (e.key) {
      case 'ArrowDown': next = { row: jump ? lastRow : Math.min(lastRow, cur.row + (active ? 1 : 0)), col: cur.col }; break;
      case 'ArrowUp': next = { row: jump ? 0 : Math.max(-1, cur.row - 1), col: cur.col }; break;
      case 'ArrowRight': next = { row: cur.row, col: jump ? lastCol : Math.min(lastCol, cur.col + (active ? 1 : 0)) }; break;
      case 'ArrowLeft': next = { row: cur.row, col: jump ? 0 : Math.max(0, cur.col - 1) }; break;
      case 'Home': next = { row: jump ? 0 : cur.row, col: 0 }; break;
      case 'End': next = { row: jump ? lastRow : cur.row, col: lastCol }; break;
      case 'PageDown': next = { row: Math.min(lastRow, Math.max(0, cur.row) + page), col: cur.col }; break;
      case 'PageUp': next = { row: Math.max(0, cur.row - page), col: cur.col }; break;
      case 'Enter':
      case ' ':
        // Space never scrolls the grid: it sorts on the header and does nothing on a body cell.
        if (e.key === ' ') e.preventDefault();
        if (!active) return;
        if (onHeader) {
          e.preventDefault();
          cycleSort(cur.col);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (startEdit(cur.row, cur.col)) return;
          if (active.added === undefined) onOpenCell(active.data, cur.col);
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    moveTo(next.row, next.col, e.shiftKey);
  };

  // Copy and Select All come from the Edit menu as DOM events on the focused element (G7). The
  // listeners sit on the document (a menu's editor command may target the body) and act only
  // while this grid has focus; they read the latest props through a ref.
  const latestProps = useRef({ selection, active, activeRow, onCopy, selectAll, pasteText, editable: !!edit });
  useEffect(() => { latestProps.current = { selection, active, activeRow, onCopy, selectAll, pasteText, editable: !!edit }; });
  useEffect(() => {
    // The grid itself has focus, not a text field inside it (the cell editor keeps native behaviour).
    const focused = () => {
      const g = scrollRef.current;
      const el = document.activeElement as HTMLElement | null;
      return !!g && !!el && g.contains(el) && !el.matches('input, textarea, [contenteditable="true"]');
    };
    const onBeforeCopy = (e: Event) => { if (focused()) e.preventDefault(); };
    // Cancelling beforepaste is what enables the Edit menu's Paste with no text field focused.
    const onBeforePaste = (e: Event) => { if (focused() && latestProps.current.editable) e.preventDefault(); };
    const onPaste = (e: Event) => {
      if (!focused() || e.defaultPrevented || !latestProps.current.editable) return;
      e.preventDefault();
      const text = (e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      latestProps.current.pasteText(text);
    };
    const onCopyEvent = (e: Event) => {
      if (!focused() || e.defaultPrevented) return;
      const p = latestProps.current;
      const sel = p.selection
        ?? (p.active && p.activeRow !== null && p.activeRow >= 0 ? single(p.activeRow, p.active.col) : null);
      if (!sel) return;
      e.preventDefault();
      const text = p.onCopy(sel);
      if (text === null) return;
      const data = (e as ClipboardEvent).clipboardData;
      if (data) data.setData('text/plain', text);
      else void navigator.clipboard?.writeText(text);
    };
    const onSelectStart = (e: Event) => {
      if (!focused() || pointerDown.current) return;
      e.preventDefault();
      latestProps.current.selectAll();
    };
    const onSelectionChangeEvent = () => {
      if (!focused() || pointerDown.current) return;
      const s = document.getSelection();
      if (!s || s.isCollapsed) return;
      s.removeAllRanges();
      latestProps.current.selectAll();
    };
    const onMouseUp = () => { pointerDown.current = false; };
    document.addEventListener('beforecopy', onBeforeCopy);
    document.addEventListener('copy', onCopyEvent);
    document.addEventListener('beforepaste', onBeforePaste);
    document.addEventListener('paste', onPaste);
    document.addEventListener('selectstart', onSelectStart);
    document.addEventListener('selectionchange', onSelectionChangeEvent);
    document.addEventListener('mouseup', onMouseUp, true);
    return () => {
      document.removeEventListener('beforecopy', onBeforeCopy);
      document.removeEventListener('copy', onCopyEvent);
      document.removeEventListener('beforepaste', onBeforePaste);
      document.removeEventListener('paste', onPaste);
      document.removeEventListener('selectstart', onSelectStart);
      document.removeEventListener('selectionchange', onSelectionChangeEvent);
      document.removeEventListener('mouseup', onMouseUp, true);
    };
  }, []);

  // The header context menu: Copy Column Name(s) and Select Column.
  const [headMenu, setHeadMenu] = useState<{ x: number; y: number; col: number; shift: boolean } | null>(null);
  const headMenuItems = (m: { col: number; shift: boolean }): ContextMenuEntry[] => {
    const picked = selection && selection.kind !== 'rows' ? selectedBlock(selection, rows.length, columns.length).cols : [];
    const cols = picked.includes(m.col) ? picked : [m.col];
    return [
      {
        id: 'copy-names', label: cols.length > 1 ? 'Copy Column Names' : 'Copy Column Name',
        onClick: () => onCopyColumnNames(cols),
      },
      {
        id: 'select-column', label: 'Select Column',
        onClick: () => onSelectionChange({
          kind: 'columns', from: m.shift && selection?.kind === 'columns' ? selection.from : m.col, to: m.col,
        }),
      },
      ...(onExport ? [{ separator: true } as const, { id: 'export', label: 'Export…', onClick: onExport }] : []),
    ];
  };

  const nullableCol = (col: number): boolean => {
    if (!edit) return false;
    const e = edit.editability;
    return e.detail.columns.find((c) => c.name === e.target[col])?.nullable ?? false;
  };
  /** Set to NULL over a block (view positions); cells that can't take it are counted as skipped. */
  const setNullOn = (block: { rows: number[]; cols: number[] }) => {
    if (!edit) return;
    const cells = block.rows.flatMap((view) => block.cols.map((col) => ({ view, col, value: null })));
    const usable = cells.filter((c) => nullableCol(c.col));
    const refused = applyValues(usable).length + (cells.length - usable.length);
    if (refused > 0) edit.onPasteSkipped(refused);
  };
  /** The selection as a block, else the active cell, else nothing. */
  const currentBlock = (): { rows: number[]; cols: number[] } | null => {
    if (selection) return selectedBlock(selection, total, columns.length);
    return active && activeRow !== null && activeRow >= 0 ? { rows: [activeRow], cols: [active.col] } : null;
  };
  // The palette reaches the same actions as the keys and the context menu.
  useEffect(() => {
    if (!editActions) return;
    editActions.current = edit ? {
      addRow: addRowHere,
      deleteRows: () => deleteTargets(),
      setNull: () => { const b = currentBlock(); if (b) setNullOn(b); },
    } : null;
  });
  useEffect(() => () => { if (editActions) editActions.current = null; }, [editActions]);

  // The cell context menu (editable grids only): Edit, Set to NULL, Add / Delete / Revert rows.
  const [cellMenu, setCellMenu] = useState<{ x: number; y: number; view: number; col: number } | null>(null);
  const onContextMenu = (e: MouseEvent) => {
    if (!edit) return;
    const at = cellAt(e.target);
    if (!at) return;
    e.preventDefault();
    const inSelection = selection
      ? (() => { const b = selectedBlock(selection, total, columns.length); return b.rows.includes(at.row) && b.cols.includes(at.col); })()
      : false;
    if (!inSelection) moveTo(at.row, at.col);
    setCellMenu({ x: e.clientX, y: e.clientY, view: at.row, col: at.col });
  };
  const cellMenuItems = (m: { view: number; col: number }): ContextMenuEntry[] => {
    if (!edit) return [];
    const e = edit.editability;
    const p = edit.pending;
    const inSelection = selection
      ? (() => { const b = selectedBlock(selection, total, columns.length); return b.rows.includes(m.view) && b.cols.includes(m.col); })()
      : false;
    const block = inSelection && selection ? selectedBlock(selection, total, columns.length) : { rows: [m.view], cols: [m.col] };
    const refs = block.rows.map(rowAt).filter((r): r is RowRef => r !== null);
    const live = (r: RowRef) => r.kind === 'added' || !p.deleted.has(r.data);
    const touched = (r: RowRef) => r.kind === 'added' || p.deleted.has(r.data) || p.updates.has(r.data);
    const ref = rowAt(m.view);
    const here = ref?.kind === 'row' ? loadedCell(ref.data, m.col) : null;
    const column = columns[m.col];
    const info = column && column.table !== '' ? e.detail.columns.find((c) => c.name === column.orgName) : undefined;
    const binary = (here !== null && typeof here === 'object' && here.kind === 'binary') || (!!info && isBinaryType(info.type));
    const canEdit = !!ref && e.cellEditable[m.col]! && live(ref);
    const canNull = block.rows.some((v) => { const r = rowAt(v); return !!r && live(r); })
      && block.cols.some((c) => e.cellEditable[c] && nullableCol(c));
    const many = refs.length > 1;
    const t = targetRows(block.rows);
    return [
      ...(binary ? [] : [
        { id: 'edit', label: 'Edit', disabled: !canEdit, onClick: () => { startEdit(m.view, m.col); } },
        { id: 'set-null', label: 'Set to NULL', disabled: !canNull, onClick: () => setNullOn(block) },
        { separator: true } as const,
      ]),
      { id: 'add-row', label: 'Add Row', onClick: addRowHere },
      {
        id: 'delete-rows', label: many ? 'Delete Rows' : 'Delete Row', disabled: !refs.some(live),
        onClick: () => deleteTargets(block.rows),
      },
      {
        id: 'revert-rows', label: many ? 'Revert Rows' : 'Revert Row', disabled: !refs.some(touched),
        onClick: () => edit.onRevert(t.rows, t.addedIds),
      },
    ];
  };

  const bounds = boundsOf(selection, total, columns.length);
  const failedRow = edit?.failed ?? null;
  const isFailed = (data: number) => (failedRow?.kind === 'row' && failedRow.row === data) || conflict?.row === data || conflict?.other === data;
  /** A failed row's announcement: the server's reason, else the key conflict. */
  const failedDescription = (ref: RowRef): string | undefined => {
    if (!edit) return undefined;
    const own = ref.kind === 'added'
      ? failedRow?.kind === 'added' && failedRow.id === ref.id
      : failedRow?.kind === 'row' && failedRow.row === ref.data;
    if (own) return `Failed: ${edit.failedReason ?? 'this change couldn’t be saved.'}`;
    if (ref.kind === 'row' && conflictNote && (conflict?.row === ref.data || conflict?.other === ref.data)) return `Failed: ${conflictNote}`;
    return undefined;
  };
  const rowEditOf = (ref: RowRef): GridRowProps['rowEdit'] => {
    if (!edit) return undefined;
    if (ref.kind === 'added') return failedRow?.kind === 'added' && failedRow.id === ref.id ? 'failed' : 'added';
    if (isFailed(ref.data)) return 'failed';
    return edit.pending.deleted.has(ref.data) ? 'deleted' : undefined;
  };
  const overlayFor = (view: number): GridRowProps['overlay'] => {
    if (!editing || editingView !== view) return undefined;
    const col = editing.target.col;
    if (editing.state === 'loading') return { col, node: <span className="argus-db-cell-loading">Loading…</span> };
    return {
      col,
      node: <CellEditor initial={editing.initial} label={editLabel(columns[col])} onCommit={commitEdit} onCancel={cancelEdit} />,
    };
  };

  const empty = total === 0;
  const count = `${rows.length.toLocaleString()} ${rows.length === 1 ? 'row' : 'rows'}`
    + (added.length > 0 ? ` + ${added.length.toLocaleString()} new` : '');

  return (
    <div className="argus-db-grid-wrap">
      <div
        ref={scrollRef}
        role="grid"
        tabIndex={0}
        aria-readonly={edit ? undefined : true}
        // -1: the total is unknown while more rows can load (ARIA grid practice).
        aria-rowcount={hasMore ? -1 : total + 1}
        aria-colcount={columns.length + 1}
        aria-activedescendant={active && activeRow !== null ? cellId(idPrefix, activeRow, active.col) : undefined}
        className="argus-db-grid argus-scroll"
        data-empty={empty || undefined}
        style={{ scrollPaddingLeft: gutter }}
        onKeyDown={onKeyDown}
        onMouseDown={onMouseDown}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
      >
        <div className="argus-db-grid-canvas" style={{ height: virtualizer.getTotalSize() }}>
          <div role="row" aria-rowindex={1} className="argus-db-grid-header" style={{ height: rowHeight, gridTemplateColumns: template }}>
            <div role="columnheader" aria-colindex={1} aria-label="Row number" className="argus-db-grid-corner" />
            {columns.map((c, i) => {
              const dir = serverSort
                ? (serverSort.column === c.name ? serverSort.dir : null)
                : sort?.col === i ? sort.dir : null;
              return (
                <Tooltip key={i} content={c.name} detail={c.type} position="bottom">
                  <div
                    id={cellId(idPrefix, -1, i)}
                    role="columnheader"
                    aria-colindex={i + 2}
                    aria-selected={(activeRow === -1 && active?.col === i) || undefined}
                    aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                    className="argus-db-grid-head"
                    data-numeric={c.numeric || undefined}
                    data-selected={(bounds?.wholeCols && i >= bounds.c0 && i <= bounds.c1) || undefined}
                    onClick={() => cycleSort(i)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setHeadMenu({ x: e.clientX, y: e.clientY, col: i, shift: e.shiftKey });
                    }}
                  >
                    <Text truncate>{c.name}</Text>
                    {dir && <Icon icon={dir === 'asc' ? ArrowUp : ArrowDown} size="sm" className="argus-db-grid-arrow" />}
                  </div>
                </Tooltip>
              );
            })}
          </div>
          {virtualizer.getVirtualItems().map((v) => {
            const ref = rowAt(v.index);
            const addedRow = ref?.kind === 'added' ? added[v.index - loadedCount] : undefined;
            return (
            <GridRow
              key={v.key}
              row={ref?.kind === 'row' ? rows[ref.data] ?? [] : NO_CELLS}
              edits={addedRow ? addedRow.values : ref?.kind === 'row' ? edit?.pending.updates.get(ref.data) : undefined}
              rowEdit={ref ? rowEditOf(ref) : undefined}
              deleted={ref?.kind === 'row' && !!edit?.pending.deleted.has(ref.data)}
              rowDescription={ref ? failedDescription(ref) : undefined}
              added={!!addedRow}
              overlay={overlayFor(v.index)}
              viewIndex={v.index}
              top={v.start}
              height={rowHeight}
              template={template}
              numeric={numeric}
              activeCol={activeRow === v.index && active ? active.col : -1}
              selFrom={bounds && v.index >= bounds.r0 && v.index <= bounds.r1 ? bounds.c0 : -1}
              selTo={bounds && v.index >= bounds.r0 && v.index <= bounds.r1 ? bounds.c1 : -1}
              rowSelected={!!bounds?.wholeRows && v.index >= bounds.r0 && v.index <= bounds.r1}
              idPrefix={idPrefix}
            />
            );
          })}
        </div>
      </div>
      {empty && !hasMore && <EmptyState icon={Rows3} title="No rows" />}
      {(!empty || hasMore) && (
        <Row gap={2} className="argus-db-grid-foot">
          <Text size="caption" tone="faint">{hasMore ? `${count} · more available` : count}</Text>
          {copying && <Text size="caption" tone="muted" role="status">Copying…</Text>}
          {footerStatus}
          <Spacer />
          {conflictNote && <Text size="caption" tone="danger" truncate role="status">{conflictNote}</Text>}
          {footerNote && <Text size="caption" tone="danger" truncate role="status">{footerNote}</Text>}
          {hasMore && (
            <Button size="sm" variant="outline" disabled={loadingMore} loading={loadingMore} onClick={onLoadMore}>
              Load 500 more
            </Button>
          )}
        </Row>
      )}
      {cellMenu && createPortal(
        <ContextMenu x={cellMenu.x} y={cellMenu.y} items={cellMenuItems(cellMenu)} onClose={() => setCellMenu(null)} />,
        document.body,
      )}
      {headMenu && createPortal(
        <ContextMenu x={headMenu.x} y={headMenu.y} items={headMenuItems(headMenu)} onClose={() => setHeadMenu(null)} />,
        document.body,
      )}
    </div>
  );
}
