import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Rows3 } from 'lucide-react';
import type { DbCell, DbResultColumn } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { Icon } from '../../components/primitives/Icon.js';
import { EmptyState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { useDensity } from '../../context/density-context.js';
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

interface GridRowProps {
  row: DbCell[];
  viewIndex: number;
  top: number;
  height: number;
  template: string;
  numeric: readonly boolean[];
  /** The active column when the active cell is in this row, else -1. */
  activeCol: number;
  idPrefix: string;
}

const GridRow = memo(function GridRow({ row, viewIndex, top, height, template, numeric, activeCol, idPrefix }: GridRowProps) {
  return (
    <div
      role="row"
      aria-rowindex={viewIndex + 2}
      className="argus-db-grid-row"
      data-view={viewIndex}
      data-active={activeCol >= 0 || undefined}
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
        >
          {renderCell(row[c] ?? null)}
        </div>
      ))}
    </div>
  );
});

export function ResultGrid({ columns, rows, hasMore, loadingMore, onLoadMore, onOpenCell, onSortChange, footerNote }: ResultGridProps) {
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
  useEffect(() => {
    if (reported.current === order) return;
    reported.current = order;
    onSortChangeRef.current?.(order);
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
  const moveTo = (row: number, col: number) => {
    setActive({ columns, data: row < 0 ? -1 : dataIndex(row), col });
    setMoves((m) => m + 1);
  };

  const cycleSort = (col: number) => {
    if (!sort || sort.col !== col) setSort({ columns, col, dir: 'asc' });
    else if (sort.dir === 'asc') setSort({ columns, col, dir: 'desc' });
    else setSort(null);
  };

  const cellAt = (target: EventTarget): { row: number; col: number } | null => {
    const cell = (target as HTMLElement).closest?.<HTMLElement>('[data-col]');
    const row = cell?.closest<HTMLElement>('[data-view]');
    if (!cell || !row) return null;
    return { row: Number(row.dataset.view), col: Number(cell.dataset.col) };
  };

  const onMouseDown = (e: MouseEvent) => {
    const at = cellAt(e.target);
    if (at) moveTo(at.row, at.col);
  };
  const onDoubleClick = (e: MouseEvent) => {
    const at = cellAt(e.target);
    if (at) onOpenCell(dataIndex(at.row), at.col);
  };

  const onKeyDown = (e: KeyboardEvent) => {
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
    moveTo(next.row, next.col);
  };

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
                    onClick={() => cycleSort(i)}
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
              idPrefix={idPrefix}
            />
          ))}
        </div>
      </div>
      {empty && !hasMore && <EmptyState icon={Rows3} title="No rows" />}
      {(!empty || hasMore) && (
        <Row gap={2} className="argus-db-grid-foot">
          <Text size="caption" tone="faint">{hasMore ? `${count} · more available` : count}</Text>
          <Spacer />
          {footerNote && <Text size="caption" tone="danger" truncate role="status">{footerNote}</Text>}
          {hasMore && (
            <Button size="sm" variant="outline" disabled={loadingMore} loading={loadingMore} onClick={onLoadMore}>
              Load 500 more
            </Button>
          )}
        </Row>
      )}
    </div>
  );
}
