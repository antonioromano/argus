import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Rows3 } from 'lucide-react';
import type { DbCell, DbResultColumn } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { ContextMenu, type ContextMenuEntry } from '../../components/primitives/ContextMenu.js';
import { Icon } from '../../components/primitives/Icon.js';
import { EmptyState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { useDensity } from '../../context/density-context.js';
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
 * view → data row mapping so copy and export can follow it. The active cell is kept on its data
 * row; `onOpenCell` gets the index into `rows`. ArrowUp from the first row reaches the header,
 * where Enter or Space sorts: the grid stays one tab stop.
 *
 * Selection (controlled by the parent) is in view rows: a click or a plain move selects the
 * active cell, shift extends the range, the gutter selects rows, the header context menu a
 * column; sorting drops it. Copy and Select All arrive as DOM events, not keydown (ruling G7):
 * the Edit menu's `copy` / `selectAll` roles own ⌘C / ⌘A in Electron and run the editor
 * command on the focused element. So while the grid has focus it takes the document's
 * `beforecopy` (cancelling it is what enables Copy with no text selected), `copy`, and a
 * `selectstart` / `selectionchange` not caused by a mouse press, which becomes Select All.
 */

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
}

interface Sort { columns: DbResultColumn[]; col: number; dir: SortDir }
/** The active cell, on a data row (index into `rows`, so it follows its record through a sort
 *  or a Load more) or on the header (`data: -1`). */
interface Active { columns: DbResultColumn[]; data: number; col: number }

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

function renderCell(c: DbCell): ReactNode {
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
}

const GridRow = memo(function GridRow({ row, viewIndex, top, height, template, numeric, activeCol, selFrom, selTo, rowSelected, idPrefix }: GridRowProps) {
  return (
    <div
      role="row"
      aria-rowindex={viewIndex + 2}
      className="argus-db-grid-row"
      data-view={viewIndex}
      data-active={activeCol >= 0 || undefined}
      data-selected={rowSelected || undefined}
      style={{ top, height, gridTemplateColumns: template }}
    >
      <div role="rowheader" aria-colindex={1} className="argus-db-grid-gutter">{viewIndex + 1}</div>
      {numeric.map((num, c) => (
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
        >
          {renderCell(row[c] ?? null)}
        </div>
      ))}
    </div>
  );
});

export function ResultGrid({
  columns, rows, hasMore, loadingMore, onLoadMore, onOpenCell, onSortChange, footerNote,
  selection, onSelectionChange, onCopy, onCopyColumnNames, copying = false, onExport, footerStatus,
}: ResultGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const idPrefix = useId();
  const { csvRowH: rowHeight } = useDensity();

  // Sort and active cell belong to the result they were set on: a new result starts fresh.
  const [sortFor, setSort] = useState<Sort | null>(null);
  const sort = sortFor?.columns === columns ? sortFor : null;
  const [activeFor, setActive] = useState<Active | null>(null);
  const active = activeFor?.columns === columns && activeFor.data < rows.length && activeFor.col < columns.length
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
  /** The active cell's view row: -1 on the header, null when nothing is active. */
  const activeRow = active ? (active.data < 0 ? -1 : viewOf ? viewOf[active.data] ?? active.data : active.data) : null;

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
  const gutterCh = Math.max(4, String(rows.length).length + 1);
  const gutter = `calc(${gutterCh}ch + var(--s-3))`;
  const template = useMemo(
    () => [gutter, ...widths.map((w) => `calc(${w}ch + var(--s-4))`)].join(' '),
    [gutter, widths],
  );
  const numeric = useMemo(() => columns.map((c) => c.numeric), [columns]);

  // eslint-disable-next-line react-hooks/incompatible-library -- @tanstack/react-virtual is not React-Compiler-compatible
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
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
    setActive({ columns, data: row < 0 ? -1 : dataIndex(row), col });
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
    if (at) onOpenCell(dataIndex(at.row), at.col);
  };

  const selectAll = () => { if (rows.length > 0) onSelectionChange({ kind: 'all' }); };

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      selectAll();
      return;
    }
    if (rows.length === 0 || columns.length === 0) return;
    const lastRow = rows.length - 1;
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
          onOpenCell(active.data, cur.col);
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
  const latestProps = useRef({ selection, active, activeRow, onCopy, selectAll });
  useEffect(() => { latestProps.current = { selection, active, activeRow, onCopy, selectAll }; });
  useEffect(() => {
    const focused = () => {
      const g = scrollRef.current;
      return !!g && g.contains(document.activeElement);
    };
    const onBeforeCopy = (e: Event) => { if (focused()) e.preventDefault(); };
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
    document.addEventListener('selectstart', onSelectStart);
    document.addEventListener('selectionchange', onSelectionChangeEvent);
    document.addEventListener('mouseup', onMouseUp, true);
    return () => {
      document.removeEventListener('beforecopy', onBeforeCopy);
      document.removeEventListener('copy', onCopyEvent);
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

  const bounds = boundsOf(selection, rows.length, columns.length);

  const empty = rows.length === 0;
  const count = `${rows.length.toLocaleString()} ${rows.length === 1 ? 'row' : 'rows'}`;

  return (
    <div className="argus-db-grid-wrap">
      <div
        ref={scrollRef}
        role="grid"
        tabIndex={0}
        aria-readonly
        // -1: the total is unknown while more rows can load (ARIA grid practice).
        aria-rowcount={hasMore ? -1 : rows.length + 1}
        aria-colcount={columns.length + 1}
        aria-activedescendant={active && activeRow !== null ? cellId(idPrefix, activeRow, active.col) : undefined}
        className="argus-db-grid argus-scroll"
        data-empty={empty || undefined}
        style={{ scrollPaddingLeft: gutter }}
        onKeyDown={onKeyDown}
        onMouseDown={onMouseDown}
        onDoubleClick={onDoubleClick}
      >
        <div className="argus-db-grid-canvas" style={{ height: virtualizer.getTotalSize() }}>
          <div role="row" aria-rowindex={1} className="argus-db-grid-header" style={{ height: rowHeight, gridTemplateColumns: template }}>
            <div role="columnheader" aria-colindex={1} aria-label="Row number" className="argus-db-grid-corner" />
            {columns.map((c, i) => {
              const dir = sort?.col === i ? sort.dir : null;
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
          {virtualizer.getVirtualItems().map((v) => (
            <GridRow
              key={v.key}
              row={rows[dataIndex(v.index)] ?? []}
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
          ))}
        </div>
      </div>
      {empty && !hasMore && <EmptyState icon={Rows3} title="No rows" />}
      {(!empty || hasMore) && (
        <Row gap={2} className="argus-db-grid-foot">
          <Text size="caption" tone="faint">{hasMore ? `${count} · more available` : count}</Text>
          {copying && <Text size="caption" tone="muted" role="status">Copying…</Text>}
          {footerStatus}
          <Spacer />
          {footerNote && <Text size="caption" tone="danger" truncate role="status">{footerNote}</Text>}
          {hasMore && (
            <Button size="sm" variant="outline" disabled={loadingMore} loading={loadingMore} onClick={onLoadMore}>
              Load 500 more
            </Button>
          )}
        </Row>
      )}
      {headMenu && createPortal(
        <ContextMenu x={headMenu.x} y={headMenu.y} items={headMenuItems(headMenu)} onClose={() => setHeadMenu(null)} />,
        document.body,
      )}
    </div>
  );
}
