import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbResultColumn } from '@argus/shared';
import { ResultGrid } from './ResultGrid.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const colDef = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});

// jsdom has no layout; the virtualizer sizes its viewport from offsetWidth/Height.
const realOffset = {
  width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
  height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
};

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  if (realOffset.width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', realOffset.width);
  if (realOffset.height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffset.height);
});

interface Props {
  columns: DbResultColumn[]; rows: DbCell[][]; hasMore?: boolean; loadingMore?: boolean;
  onLoadMore?: () => void; onOpenCell?: (r: number, c: number) => void; onSortChange?: (o: readonly number[] | null) => void;
}
function render(p: Props) {
  act(() => root.render(
    <ResultGrid
      columns={p.columns} rows={p.rows} hasMore={p.hasMore ?? false} loadingMore={p.loadingMore ?? false}
      onLoadMore={p.onLoadMore ?? (() => {})} onOpenCell={p.onOpenCell ?? (() => {})} onSortChange={p.onSortChange}
    />,
  ));
}

const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
const heads = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-head')];
const bodyRows = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-row')];
const cellsOf = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>('[role="gridcell"]')];
const key = (k: string) => act(() => { grid().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });

describe('ResultGrid', () => {
  it('is a focusable grid with row and column counts', () => {
    render({ columns: [colDef('a'), colDef('b')], rows: [['1', '2'], ['3', '4'], ['5', '6']] });
    expect(grid().tabIndex).toBe(0);
    expect(grid().getAttribute('aria-rowcount')).toBe('4');
    expect(grid().getAttribute('aria-colcount')).toBe('3');
  });

  it('keys columns by index: two columns named id both render', () => {
    render({ columns: [colDef('id'), colDef('id')], rows: [['1', '2']] });
    expect(heads().map((h) => h.textContent)).toEqual(['id', 'id']);
    expect(cellsOf(bodyRows()[0]!).map((c) => c.textContent)).toEqual(['1', '2']);
  });

  it('renders NULL differently from the empty string', () => {
    render({ columns: [colDef('a'), colDef('b')], rows: [[null, '']] });
    const [nul, empty] = cellsOf(bodyRows()[0]!);
    expect(nul!.querySelector('.argus-db-null')?.textContent).toBe('NULL');
    expect(empty!.querySelector('.argus-db-null')).toBeNull();
    expect(empty!.textContent).toBe('');
  });

  it('marks a truncated value and shows a binary preview as hex', () => {
    render({
      columns: [colDef('t'), colDef('b', { type: 'BLOB' }), colDef('bit', { type: 'BIT' })],
      rows: [[
        { kind: 'text', preview: 'long text', bytes: 70000, truncated: true },
        { kind: 'binary', preview: '0xdeadbeef', bytes: 4, truncated: false },
        { kind: 'binary', preview: '0x01', bytes: 1, truncated: false },
      ]],
    });
    const [t, b, bit] = cellsOf(bodyRows()[0]!);
    expect(t!.textContent).toBe('long text…');
    expect(t!.querySelector('.argus-db-trunc')).not.toBeNull();
    expect(b!.textContent).toBe('0xdeadbeef');
    expect(b!.querySelector('.argus-db-trunc')).toBeNull();
    expect(bit!.textContent).toBe('0x01');
  });

  it('shows the row count and Load more while more rows are available', () => {
    const onLoadMore = vi.fn();
    const rows = Array.from({ length: 500 }, (_, i) => [String(i)]);
    render({ columns: [colDef('a')], rows, hasMore: true, onLoadMore });
    expect(container.textContent).toContain('500 rows · more available');
    const btn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Load 500 more')!;
    act(() => btn.click());
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    render({ columns: [colDef('a')], rows, hasMore: true, loadingMore: true, onLoadMore });
    const busy = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Load 500 more'))!;
    expect(busy.disabled).toBe(true);
  });

  it('shows only the count when everything is loaded', () => {
    render({ columns: [colDef('a')], rows: [['x'], ['y']] });
    expect(container.textContent).toContain('2 rows');
    expect(container.textContent).not.toContain('Load 500 more');
    render({ columns: [colDef('a')], rows: [['x']] });
    expect(container.textContent).toContain('1 row');
  });

  it('shows an empty state for an empty rowset', () => {
    render({ columns: [colDef('a')], rows: [] });
    expect(container.textContent).toContain('No rows');
  });

  it('renders only the visible rows of a large result', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => [String(i), `v${i}`]);
    render({ columns: [colDef('a'), colDef('b')], rows });
    const n = bodyRows().length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(60);
    expect(grid().getAttribute('aria-rowcount')).toBe('5001');
  });

  it('does not re-render loaded rows when a chunk is appended', () => {
    const first = Array.from({ length: 3 }, (_, i) => [String(i)]);
    render({ columns: [colDef('a')], rows: first });
    const before = bodyRows()[0]!.querySelector('[role="gridcell"]')!;
    render({ columns: [colDef('a')], rows: [...first, ['3']] });
    expect(bodyRows()[0]!.querySelector('[role="gridcell"]')).toBe(before);
    expect(bodyRows()).toHaveLength(4);
  });

  it('header click cycles asc, desc, none and reports the order', () => {
    const onSortChange = vi.fn();
    render({ columns: [colDef('n', { numeric: true, type: 'BIGINT' })], rows: [['10'], ['9'], [null]], onSortChange });
    const firstCol = () => bodyRows().map((r) => cellsOf(r)[0]!.textContent);
    act(() => heads()[0]!.click());
    expect(firstCol()).toEqual(['NULL', '9', '10']);
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('ascending');
    expect(onSortChange).toHaveBeenLastCalledWith([2, 1, 0]);
    act(() => heads()[0]!.click());
    expect(firstCol()).toEqual(['10', '9', 'NULL']);
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('descending');
    act(() => heads()[0]!.click());
    expect(firstCol()).toEqual(['10', '9', 'NULL']);
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('none');
    expect(onSortChange).toHaveBeenLastCalledWith(null);
  });

  it('while more rows exist the total is unknown: aria-rowcount is -1', () => {
    const rows = Array.from({ length: 500 }, (_, i) => [String(i)]);
    render({ columns: [colDef('a')], rows, hasMore: true });
    expect(grid().getAttribute('aria-rowcount')).toBe('-1');
    render({ columns: [colDef('a')], rows, hasMore: false });
    expect(grid().getAttribute('aria-rowcount')).toBe('501');
  });

  it('Space on a body cell does not scroll the grid (and opens nothing)', () => {
    const onOpenCell = vi.fn();
    render({ columns: [colDef('a')], rows: [['1'], ['2']], onOpenCell });
    act(() => grid().focus());
    key('ArrowDown');
    let ev!: KeyboardEvent;
    act(() => { ev = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }); grid().dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);
    expect(onOpenCell).not.toHaveBeenCalled();
  });

  it('arrows move the active cell and Enter opens it with the unsorted row index', () => {
    const onOpenCell = vi.fn();
    render({ columns: [colDef('a'), colDef('b')], rows: [['c', 'x'], ['a', 'y'], ['b', 'z']], onOpenCell });
    act(() => heads()[0]!.click()); // ascending: view rows are data rows 1, 2, 0
    act(() => grid().focus());
    key('ArrowDown'); // the first move selects the first cell
    key('ArrowDown');
    key('ArrowRight');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(2, 1);
    key('Home');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(2, 0);
    key('ArrowUp'); key('ArrowLeft');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(1, 0);
    key('End');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(1, 1);
    const active = container.querySelector('[role="gridcell"][aria-selected="true"]');
    expect(active?.textContent).toBe('y');
    expect(grid().getAttribute('aria-activedescendant')).toBe(active?.id);
  });

  it('double-click opens the cell', () => {
    const onOpenCell = vi.fn();
    render({ columns: [colDef('a')], rows: [['p'], ['q']], onOpenCell });
    const cell = cellsOf(bodyRows()[1]!)[0]!;
    act(() => { cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(onOpenCell).toHaveBeenCalledWith(1, 0);
  });

  it('sorts from the keyboard: ArrowUp from the first row reaches the header', () => {
    const onOpenCell = vi.fn();
    render({ columns: [colDef('a')], rows: [['b'], ['a'], ['c']], onOpenCell });
    const firstCol = () => bodyRows().map((r) => cellsOf(r)[0]!.textContent);
    act(() => grid().focus());
    key('ArrowDown');
    key('ArrowUp');
    expect(heads()[0]!.getAttribute('aria-selected')).toBe('true');
    expect(grid().getAttribute('aria-activedescendant')).toBe(heads()[0]!.id);
    key('Enter');
    expect(firstCol()).toEqual(['a', 'b', 'c']);
    key(' ');
    expect(firstCol()).toEqual(['c', 'b', 'a']);
    expect(onOpenCell).not.toHaveBeenCalled();
    key('ArrowDown');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(2, 0);
  });

  it('keeps the active cell on its record when Load more appends to a sorted result', () => {
    const onOpenCell = vi.fn();
    const first: DbCell[][] = [['b'], ['a']];
    const columns = [colDef('a')]; // the run store keeps one columns array across chunks
    render({ columns, rows: first, onOpenCell, hasMore: true });
    act(() => heads()[0]!.click()); // view: a (data 1), b (data 0)
    act(() => grid().focus());
    key('ArrowDown'); // selects view 0: 'a'
    render({ columns, rows: [...first, ['0']], onOpenCell });
    const active = container.querySelector('[role="gridcell"][aria-selected="true"]');
    expect(active?.textContent).toBe('a');
    key('Enter');
    expect(onOpenCell).toHaveBeenLastCalledWith(1, 0);
  });
});
