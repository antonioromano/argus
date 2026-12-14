import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbResultColumn } from '@argus/shared';
import { ResultGrid } from './ResultGrid.js';
import type { GridSelection } from './gridSelection.js';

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
  onSelectionChange?: (s: GridSelection | null) => void; onCopy?: (s: GridSelection) => string | null;
  onCopyColumnNames?: (cols: number[]) => void; copying?: boolean;
}
/** The grid's selection is controlled: the harness holds it, as ResultsPanel does. */
function Harness(p: Props) {
  const [selection, setSelection] = useState<GridSelection | null>(null);
  return (
    <ResultGrid
      columns={p.columns} rows={p.rows} hasMore={p.hasMore ?? false} loadingMore={p.loadingMore ?? false}
      onLoadMore={p.onLoadMore ?? (() => {})} onOpenCell={p.onOpenCell ?? (() => {})} onSortChange={p.onSortChange}
      selection={selection}
      onSelectionChange={(s) => { setSelection(s); p.onSelectionChange?.(s); }}
      onCopy={p.onCopy ?? (() => null)}
      onCopyColumnNames={p.onCopyColumnNames ?? (() => {})}
      copying={p.copying}
    />
  );
}
function render(p: Props) {
  act(() => root.render(<Harness {...p} />));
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
  describe('selection and copy', () => {
    const mouse = (el: Element, type: string, over: MouseEventInit = {}) =>
      act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'contextmenu' ? 2 : 0, ...over })); });
    const click = (el: Element, over: MouseEventInit = {}) => { mouse(el, 'mousedown', over); mouse(el, 'mouseup', over); };
    const gutters = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-gutter')];
    const selected = () => [...container.querySelectorAll<HTMLElement>('[role="gridcell"][data-selected]')].map((c) => c.textContent);
    /** jsdom has no ClipboardEvent: a cancelable `copy` event carrying a clipboardData double. */
    function copyEvent() {
      const data = new Map<string, string>();
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? '' } });
      return { ev, data };
    }
    const rows3: DbCell[][] = [['a0', 'b0', 'c0'], ['a1', 'b1', 'c1'], ['a2', 'b2', 'c2']];
    const cols3 = () => [colDef('a'), colDef('b'), colDef('c')];

    it('a click selects the cell; shift-click builds a cell range', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      click(cellsOf(bodyRows()[0]!)[0]!);
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'cells', anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
      click(cellsOf(bodyRows()[2]!)[1]!, { shiftKey: true });
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'cells', anchor: { row: 0, col: 0 }, focus: { row: 2, col: 1 } });
      expect(selected()).toEqual(['a0', 'b0', 'a1', 'b1', 'a2', 'b2']);
    });

    it('shift and an arrow extend the range from the keyboard', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      click(cellsOf(bodyRows()[1]!)[1]!);
      act(() => { grid().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true })); });
      act(() => { grid().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true })); });
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'cells', anchor: { row: 1, col: 1 }, focus: { row: 2, col: 2 } });
      key('ArrowLeft'); // a plain move collapses the range onto the active cell
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'cells', anchor: { row: 2, col: 1 }, focus: { row: 2, col: 1 } });
    });

    it('gutter click selects a row; shift-click extends the rows', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      click(gutters()[0]!);
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'rows', from: 0, to: 0 });
      expect(selected()).toEqual(['a0', 'b0', 'c0']);
      click(gutters()[1]!, { shiftKey: true });
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'rows', from: 0, to: 1 });
      expect(bodyRows()[1]!.getAttribute('data-selected')).not.toBeNull();
    });

    it('copy uses the DOM copy event: no keydown needed, the text goes in clipboardData at once', () => {
      const onCopy = vi.fn(() => 'a1\tb1');
      render({ columns: cols3(), rows: rows3, onCopy });
      click(cellsOf(bodyRows()[1]!)[0]!);
      click(cellsOf(bodyRows()[1]!)[1]!, { shiftKey: true });
      act(() => grid().focus());
      const { ev, data } = copyEvent();
      act(() => { grid().dispatchEvent(ev); });
      expect(onCopy).toHaveBeenCalledWith({ kind: 'cells', anchor: { row: 1, col: 0 }, focus: { row: 1, col: 1 } });
      expect(ev.defaultPrevented).toBe(true);
      expect(data.get('text/plain')).toBe('a1\tb1');
    });

    it('a copy finished later (null) still takes the event; with nothing selected the active cell is copied', () => {
      const onCopy = vi.fn(() => null);
      render({ columns: cols3(), rows: rows3, onCopy });
      act(() => grid().focus());
      const none = copyEvent();
      act(() => { grid().dispatchEvent(none.ev); });
      expect(onCopy).not.toHaveBeenCalled(); // nothing active, nothing selected
      expect(none.ev.defaultPrevented).toBe(false);
      key('ArrowDown');
      const { ev, data } = copyEvent();
      act(() => { grid().dispatchEvent(ev); });
      expect(onCopy).toHaveBeenLastCalledWith({ kind: 'cells', anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
      expect(ev.defaultPrevented).toBe(true);
      expect(data.has('text/plain')).toBe(false);
    });

    it('a copy event while the grid is not focused is left alone', () => {
      const onCopy = vi.fn(() => 'x');
      render({ columns: cols3(), rows: rows3, onCopy });
      click(cellsOf(bodyRows()[0]!)[0]!);
      act(() => { grid().blur(); });
      const { ev } = copyEvent();
      act(() => { document.body.dispatchEvent(ev); });
      expect(onCopy).not.toHaveBeenCalled();
      expect(ev.defaultPrevented).toBe(false);
    });

    it('beforecopy is cancelled while the grid is focused, so the Edit menu’s Copy is enabled', () => {
      render({ columns: cols3(), rows: rows3 });
      act(() => grid().focus());
      const ev = new Event('beforecopy', { bubbles: true, cancelable: true });
      act(() => { grid().dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(true);
    });

    it('header context menu: Copy Column Name, Select Column, and Copy Column Names for the selected columns', () => {
      const onCopyColumnNames = vi.fn();
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onCopyColumnNames, onSelectionChange });
      const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
      mouse(heads()[1]!, 'contextmenu');
      expect(menuItems().map((b) => b.textContent)).toEqual(['Copy Column Name', 'Select Column']);
      act(() => menuItems()[1]!.click());
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'columns', from: 1, to: 1 });
      expect(selected()).toEqual(['b0', 'b1', 'b2']);
      expect(heads()[1]!.getAttribute('data-selected')).not.toBeNull();
      mouse(heads()[2]!, 'contextmenu');
      act(() => menuItems()[1]!.click()); // Select Column on c…
      mouse(heads()[0]!, 'contextmenu', { shiftKey: true });
      act(() => menuItems()[1]!.click()); // …and extend to a with shift
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'columns', from: 2, to: 0 });
      mouse(heads()[1]!, 'contextmenu');
      expect(menuItems()[0]!.textContent).toBe('Copy Column Names');
      act(() => menuItems()[0]!.click());
      expect(onCopyColumnNames).toHaveBeenLastCalledWith([0, 1, 2]);
      mouse(heads()[1]!, 'contextmenu');
      act(() => menuItems()[1]!.click()); // back to just b
      mouse(heads()[0]!, 'contextmenu'); // a is outside the selection: only its own name
      expect(menuItems()[0]!.textContent).toBe('Copy Column Name');
      act(() => menuItems()[0]!.click());
      expect(onCopyColumnNames).toHaveBeenLastCalledWith([0]);
    });

    it('⌘A selects every loaded row', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      act(() => grid().focus());
      const ev = new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true });
      act(() => { grid().dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(true);
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'all' });
      expect(selected()).toHaveLength(9);
    });

    it('the Edit menu’s Select All (a selectstart in the focused grid) selects every loaded row', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      act(() => grid().focus());
      const ev = new Event('selectstart', { bubbles: true, cancelable: true });
      act(() => { cellsOf(bodyRows()[0]!)[0]!.dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(true);
      expect(onSelectionChange).toHaveBeenLastCalledWith({ kind: 'all' });
    });

    it('a selectstart from a mouse drag is not Select All', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      act(() => grid().focus());
      const cell = cellsOf(bodyRows()[0]!)[0]!;
      mouse(cell, 'mousedown');
      act(() => { cell.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true })); });
      mouse(cell, 'mouseup');
      expect(onSelectionChange).not.toHaveBeenCalledWith({ kind: 'all' });
    });

    it('sorting drops the selection (it is in view rows)', () => {
      const onSelectionChange = vi.fn();
      render({ columns: cols3(), rows: rows3, onSelectionChange });
      click(gutters()[0]!);
      act(() => heads()[0]!.click());
      expect(onSelectionChange).toHaveBeenLastCalledWith(null);
    });

    it('shows Copying… in the footer while full values load', () => {
      render({ columns: cols3(), rows: rows3, copying: true });
      expect(container.querySelector('.argus-db-grid-foot')?.textContent).toContain('Copying…');
    });
  });
});
