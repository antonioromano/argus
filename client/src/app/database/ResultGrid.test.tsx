import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbColumnInfo, DbResultColumn, DbTableDetail } from '@argus/shared';
import { ResultGrid, type GridEditProps, type ServerSort } from './ResultGrid.js';
import { selectedBlock, type GridSelection } from './gridSelection.js';
import { resultEditability } from './editability.js';
import { NO_EDITS, addRow, deleteRows, rememberFull, revertRows, setAddedCell, setCell, type PendingEdits } from './editModel.js';

const toast = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: toast.push,
}));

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
  onCopyColumnNames?: (cols: number[]) => void; copying?: boolean; serverSort?: ServerSort;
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
      serverSort={p.serverSort}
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

  it('with serverSort a header click asks the server (asc, desc, none) and never reorders locally', () => {
    const onSortChange = vi.fn();
    const onSort = vi.fn();
    const cols = [colDef('id', { numeric: true }), colDef('name')];
    const rows: DbCell[][] = [['2', 'b'], ['1', 'a']];
    const firstCol = () => bodyRows().map((r) => cellsOf(r)[0]!.textContent);
    render({ columns: cols, rows, onSortChange, serverSort: { column: null, dir: null, onSort } });
    act(() => heads()[0]!.click());
    expect(onSort).toHaveBeenLastCalledWith('id', 'asc');
    expect(firstCol()).toEqual(['2', '1']);
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('none');
    // The server's order shows as the arrow; the next clicks go on to desc, then none.
    render({ columns: cols, rows, onSortChange, serverSort: { column: 'id', dir: 'asc', onSort } });
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('ascending');
    expect(heads()[0]!.querySelector('.argus-db-grid-arrow')).not.toBeNull();
    act(() => heads()[0]!.click());
    expect(onSort).toHaveBeenLastCalledWith('id', 'desc');
    render({ columns: cols, rows, onSortChange, serverSort: { column: 'id', dir: 'desc', onSort } });
    expect(heads()[0]!.getAttribute('aria-sort')).toBe('descending');
    act(() => heads()[0]!.click());
    expect(onSort).toHaveBeenLastCalledWith('id', null);
    // Another column starts at asc.
    act(() => heads()[1]!.click());
    expect(onSort).toHaveBeenLastCalledWith('name', 'asc');
    expect(firstCol()).toEqual(['2', '1']);
    // View rows map 1:1 to data rows: the grid only ever reports identity.
    for (const call of onSortChange.mock.calls) expect(call[0]).toBeNull();
  });

  it('with serverSort the header sorts from the keyboard through onSort too', () => {
    const onSort = vi.fn();
    render({ columns: [colDef('a')], rows: [['1'], ['2']], serverSort: { column: null, dir: null, onSort } });
    act(() => grid().focus());
    key('ArrowDown');
    key('ArrowUp');
    key('Enter');
    expect(onSort).toHaveBeenCalledWith('a', 'asc');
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

  describe('editing', () => {
    const info = (name: string, type: string, over: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
      name, type, nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false, ...over,
    });
    const detail: DbTableDetail = {
      columns: [
        info('id', 'int', { primaryKey: true, nullable: false, autoIncrement: true }),
        info('name', 'varchar(20)'),
        info('gen', 'int', { generated: true }),
        info('data', 'blob'),
        info('doc', 'json'),
      ],
      indexes: [], foreignKeys: [], engine: 'InnoDB',
    };
    const columns = [
      colDef('id', { type: 'INT', numeric: true, primaryKey: true }), colDef('name'), colDef('gen', { type: 'INT', numeric: true }),
      colDef('data', { type: 'BLOB' }), colDef('doc', { type: 'JSON' }),
      colDef('calc', { table: '', schema: '', tableAlias: '', orgName: '' }),
    ];
    const editability = ((e) => {
      if (!e.editable) throw new Error(e.reason);
      return e;
    })(resultEditability(columns, detail, { readOnly: false }, { schema: 's', table: 't' }));
    const bin: DbCell = { kind: 'binary', preview: '0x01', bytes: 1, truncated: false };
    const base: DbCell[][] = [
      [1, 'b', 10, bin, '{"a":1}', 'x'],
      [2, 'a', 20, bin, null, 'y'],
      [3, 'c', 30, bin, '[]', 'z'],
    ];

    const spies = () => ({
      onEdit: vi.fn(), onEditAdded: vi.fn(), onAddRow: vi.fn(), onDelete: vi.fn(), onRevert: vi.fn(),
      onEditLong: vi.fn(), onSubmit: vi.fn(), onPasteSkipped: vi.fn(), onOpenCell: vi.fn(), onCopy: vi.fn<(sel: GridSelection) => string | null>(() => null),
    });
    type Spies = ReturnType<typeof spies>;
    interface EditProps {
      rows?: DbCell[][]; pending?: PendingEdits; failed?: GridEditProps['failed']; failedReason?: string; loadFull?: GridEditProps['loadFull'];
      s: Spies; readOnly?: boolean; hasMore?: boolean;
    }
    /** Holds the selection and the pending edits as the store would, through the real edit model. */
    function EditHarness({ rows = base, pending: initial = NO_EDITS, failed = null, failedReason, loadFull, s, readOnly, hasMore = false }: EditProps) {
      const [selection, setSelection] = useState<GridSelection | null>(null);
      const [pending, setPending] = useState(initial);
      let n = pending.added.length;
      const edit: GridEditProps = {
        editability, pending, failed, failedReason,
        onEdit: (edits) => { s.onEdit(edits); setPending((p) => edits.reduce((acc, x) => setCell(acc, x.row, x.col, x.value, rows[x.row]![x.col] ?? null, editability), p)); },
        onEditAdded: (id, col, value) => { s.onEditAdded(id, col, value); setPending((p) => setAddedCell(p, id, col, value, editability)); },
        onAddRow: () => { s.onAddRow(); setPending((p) => addRow(p, `new${++n}`)); },
        onDelete: (r, ids) => { s.onDelete(r, ids); setPending((p) => deleteRows(p, r, ids)); },
        onRevert: (r, ids) => { s.onRevert(r, ids); setPending((p) => revertRows(p, r, ids)); },
        loadFull: async (row, col) => {
          const text = await (loadFull ?? (() => Promise.reject(new Error('no')))) (row, col);
          setPending((p) => rememberFull(p, row, col, text));
          return text;
        },
        onEditLong: s.onEditLong, onSubmit: s.onSubmit, onPasteSkipped: s.onPasteSkipped,
      };
      return (
        <ResultGrid
          columns={columns} rows={rows} hasMore={hasMore} loadingMore={false} onLoadMore={() => {}}
          onOpenCell={s.onOpenCell} selection={selection} onSelectionChange={setSelection}
          onCopy={s.onCopy} onCopyColumnNames={() => {}} edit={readOnly ? undefined : edit}
        />
      );
    }
    const renderEdit = (p: Omit<EditProps, 's'> = {}) => {
      const s = spies();
      act(() => root.render(<EditHarness {...p} s={s} />));
      return s;
    };
    const cell = (view: number, col: number) => cellsOf(bodyRows()[view]!)[col]!;
    const dbl = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    const down = (el: Element, over: MouseEventInit = {}) => act(() => {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...over }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0, ...over }));
    });
    const editor = () => container.querySelector<HTMLInputElement>('input.argus-db-cell-editor');
    const keyOn = (el: Element, k: string, over: KeyboardEventInit = {}) => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over });
      act(() => { el.dispatchEvent(ev); });
      return ev;
    };
    function type(text: string) {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => { set.call(editor()!, text); editor()!.dispatchEvent(new Event('input', { bubbles: true })); });
    }
    /** jsdom has no ClipboardEvent: a cancelable `paste` event carrying a clipboardData double. */
    function pasteEvent(text: string) {
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { getData: (t: string) => (t === 'text/plain' ? text : '') } });
      return ev;
    }
    const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
    const menuLabels = () => menuItems().map((b) => `${b.textContent}${b.disabled || b.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''}`);
    const rightClick = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })); });
    beforeEach(() => { toast.push.mockClear(); });

    it('double-click edits a cell; Enter sends the data row under a sort and moves down', () => {
      const s = renderEdit();
      act(() => heads()[1]!.click()); // name ascending: view rows are data rows 1, 0, 2
      dbl(cell(0, 1));
      expect(editor()!.value).toBe('a');
      expect(document.activeElement).toBe(editor());
      type('q');
      keyOn(editor()!, 'Enter');
      expect(s.onEdit).toHaveBeenCalledWith([{ row: 1, col: 1, value: 'q' }]);
      expect(editor()).toBeNull();
      expect(document.activeElement).toBe(grid());
      expect(cell(0, 1).textContent).toBe('q');
      expect(cell(0, 1).getAttribute('data-edit')).toBe('modified');
      expect(container.querySelector('[role="gridcell"][aria-selected="true"]')).toBe(cell(1, 1));
    });

    it('Escape cancels; Enter and F2 open the editor from the keyboard; Tab moves right', () => {
      const s = renderEdit();
      act(() => grid().focus());
      key('ArrowDown'); key('ArrowRight'); // view 0, name
      key('F2');
      expect(editor()!.value).toBe('b');
      keyOn(editor()!, 'Escape');
      expect(editor()).toBeNull();
      expect(s.onEdit).not.toHaveBeenCalled();
      key('Enter');
      type('bb');
      keyOn(editor()!, 'Tab');
      expect(s.onEdit).toHaveBeenCalledWith([{ row: 0, col: 1, value: 'bb' }]);
      expect(container.querySelector('[role="gridcell"][aria-selected="true"]')).toBe(cell(0, 2));
    });

    it('an unchanged value sends nothing; a NULL cell opens empty and committing sends the empty string', () => {
      const s = renderEdit({ rows: [[1, null, 1, bin, '{}', 'x']] });
      dbl(cell(0, 1));
      expect(editor()!.value).toBe('');
      keyOn(editor()!, 'Enter');
      expect(s.onEdit).toHaveBeenCalledWith([{ row: 0, col: 1, value: '' }]);
      s.onEdit.mockClear();
      dbl(cell(0, 0));
      expect(editor()!.value).toBe('1'); // an INT read as a number edits as its digits
      keyOn(editor()!, 'Enter');
      expect(s.onEdit).not.toHaveBeenCalled();
    });

    it('multi-line, long and JSON values go to the cell viewer', () => {
      const long = 'x'.repeat(1001);
      const s = renderEdit({ rows: [[1, 'two\nlines', 1, bin, '{"a":1}', 'x'], [2, long, 1, bin, null, 'y']] });
      dbl(cell(0, 1));
      expect(s.onEditLong).toHaveBeenLastCalledWith({ row: 0, col: 1 }, 'two\nlines');
      dbl(cell(1, 1));
      expect(s.onEditLong).toHaveBeenLastCalledWith({ row: 1, col: 1 }, long);
      dbl(cell(0, 4));
      expect(s.onEditLong).toHaveBeenLastCalledWith({ row: 0, col: 4 }, '{"a":1}');
      dbl(cell(1, 4));
      expect(s.onEditLong).toHaveBeenLastCalledWith({ row: 1, col: 4 }, null);
      expect(editor()).toBeNull();
    });

    it('a truncated cell is loaded in full first (Loading… meanwhile), then edits the full text', async () => {
      let resolve!: (t: string) => void;
      const loadFull = vi.fn(() => new Promise<string>((r) => { resolve = r; }));
      const s = renderEdit({ rows: [[1, { kind: 'text', preview: 'par', bytes: 70000, truncated: true }, 1, bin, null, 'x']], loadFull });
      dbl(cell(0, 1));
      expect(loadFull).toHaveBeenCalledWith(0, 1);
      expect(cell(0, 1).textContent).toBe('Loading…');
      expect(editor()).toBeNull();
      await act(async () => { resolve('partial, now whole'); });
      expect(editor()!.value).toBe('partial, now whole');
      type('edited');
      keyOn(editor()!, 'Enter');
      expect(s.onEdit).toHaveBeenCalledWith([{ row: 0, col: 1, value: 'edited' }]);
      expect(toast.push).not.toHaveBeenCalled();
    });

    it('a truncated cell that can’t be loaded toasts and opens nothing', async () => {
      const loadFull = vi.fn(() => Promise.reject(new Error('gone')));
      const s = renderEdit({ rows: [[1, { kind: 'text', preview: 'par', bytes: 70000, truncated: true }, 1, bin, null, 'x']], loadFull });
      await act(async () => { dbl(cell(0, 1)); });
      expect(toast.push).toHaveBeenCalledWith('This value can’t be edited because it can’t be loaded in full.', 'danger');
      expect(editor()).toBeNull();
      expect(s.onEditLong).not.toHaveBeenCalled();
      expect(cell(0, 1).textContent).toBe('par…');
    });

    it('generated, binary and computed cells don’t edit: they open the cell viewer as before', () => {
      const s = renderEdit();
      for (const col of [2, 3, 5]) {
        dbl(cell(0, col));
        expect(editor()).toBeNull();
        expect(s.onOpenCell).toHaveBeenLastCalledWith(0, col);
      }
      act(() => grid().focus());
      key('ArrowDown'); key('ArrowRight'); key('ArrowRight'); // gen
      key('Enter');
      expect(s.onOpenCell).toHaveBeenLastCalledWith(0, 2);
      expect(s.onEditLong).not.toHaveBeenCalled();
    });

    it('a refused edit is said, never silent: a deleted row, a broken character', () => {
      const s = renderEdit({ pending: deleteRows(NO_EDITS, [1], []) });
      dbl(cell(1, 1));
      expect(editor()).toBeNull();
      expect(toast.push).toHaveBeenLastCalledWith('This row will be deleted when you submit. Revert it to edit it.', 'warn');
      dbl(cell(0, 1));
      type('bad \ud800');
      keyOn(editor()!, 'Enter');
      expect(s.onEdit).not.toHaveBeenCalled();
      expect(toast.push).toHaveBeenLastCalledWith('This value holds a broken character, so it can’t be saved. Retype or paste it again.', 'warn');
    });

    it('marks modified cells, deleted and added rows and the failed row; added rows count in aria-rowcount', () => {
      let pending = setCell(NO_EDITS, 0, 1, 'changed', 'b', editability);
      pending = deleteRows(pending, [1], []);
      pending = setAddedCell(addRow(pending, 'n1'), 'n1', 1, 'fresh', editability);
      renderEdit({ pending, failed: { kind: 'row', row: 2 } });
      expect(grid().getAttribute('aria-rowcount')).toBe('5');
      expect(cell(0, 1).getAttribute('data-edit')).toBe('modified');
      expect(cell(0, 1).textContent).toBe('changed');
      expect(cell(0, 2).getAttribute('data-edit')).toBeNull();
      expect(bodyRows()[1]!.getAttribute('data-edit')).toBe('deleted');
      expect(cell(1, 1).getAttribute('data-edit')).toBe('deleted');
      expect(bodyRows()[2]!.getAttribute('data-edit')).toBe('failed');
      expect(bodyRows()[3]!.getAttribute('data-edit')).toBe('added');
      expect(bodyRows()[3]!.querySelector('.argus-db-grid-gutter')!.textContent).toBe('+');
      expect(cell(3, 1).textContent).toBe('fresh');
      expect(cell(3, 0).textContent).toBe(''); // left for the database to fill
      expect(cell(3, 0).querySelector('.argus-db-null')).toBeNull();
      renderEdit({ pending, failed: { kind: 'added', id: 'n1' } });
      expect(bodyRows()[3]!.getAttribute('data-edit')).toBe('failed');
    });

    it('edits an added row’s cell through onEditAdded', () => {
      const s = renderEdit({ pending: addRow(NO_EDITS, 'n1') });
      dbl(cell(3, 1));
      expect(editor()!.value).toBe('');
      type('new name');
      keyOn(editor()!, 'Enter');
      expect(s.onEditAdded).toHaveBeenCalledWith('n1', 1, 'new name');
      expect(s.onEdit).not.toHaveBeenCalled();
      expect(cell(3, 1).textContent).toBe('new name');
    });

    it('⌥⌘N adds a row and moves the active cell to it', () => {
      const s = renderEdit();
      act(() => grid().focus());
      key('ArrowDown'); key('ArrowRight');
      const ev = keyOn(grid(), '˜', { code: 'KeyN', metaKey: true, altKey: true });
      expect(ev.defaultPrevented).toBe(true);
      expect(s.onAddRow).toHaveBeenCalledTimes(1);
      expect(bodyRows()).toHaveLength(4);
      expect(container.querySelector('[role="gridcell"][aria-selected="true"]')).toBe(cell(3, 1));
    });

    it('⌥⌘N works on an empty result', () => {
      const s = renderEdit({ rows: [] });
      act(() => grid().focus());
      keyOn(grid(), 'n', { code: 'KeyN', ctrlKey: true, altKey: true });
      expect(s.onAddRow).toHaveBeenCalledTimes(1);
      expect(bodyRows()).toHaveLength(1);
      expect(container.textContent).not.toContain('No rows');
    });

    it('⌫ and Delete delete the selected rows: data rows under a sort, added rows by id', () => {
      const s = renderEdit({ pending: addRow(NO_EDITS, 'n1') });
      act(() => heads()[1]!.click()); // view: data 1, 0, 2, then the added row
      const gutters = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-gutter')];
      down(gutters()[0]!);
      down(gutters()[1]!, { shiftKey: true });
      act(() => grid().focus());
      key('Backspace');
      expect(s.onDelete).toHaveBeenLastCalledWith([1, 0], []);
      down(gutters()[2]!);
      down(gutters()[3]!, { shiftKey: true });
      act(() => grid().focus());
      key('Delete');
      expect(s.onDelete).toHaveBeenLastCalledWith([2], ['n1']);
    });

    it('⌘S submits', () => {
      const s = renderEdit();
      act(() => grid().focus());
      const ev = keyOn(grid(), 's', { metaKey: true });
      expect(ev.defaultPrevented).toBe(true);
      expect(s.onSubmit).toHaveBeenCalledTimes(1);
    });

    it('paste uses the DOM paste event: editable cells fill, read-only ones are counted, the event is taken', () => {
      const s = renderEdit();
      down(cell(0, 1));
      down(cell(1, 2), { shiftKey: true }); // name and gen (generated: read-only), rows 0–1
      act(() => grid().focus());
      const before = new Event('beforepaste', { bubbles: true, cancelable: true });
      act(() => { grid().dispatchEvent(before); });
      expect(before.defaultPrevented).toBe(true); // enables the Edit menu’s Paste
      const ev = pasteEvent('a\tb\nc\td\n');
      act(() => { grid().dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(true);
      expect(s.onEdit).toHaveBeenCalledWith([{ row: 0, col: 1, value: 'a' }, { row: 1, col: 1, value: 'c' }]);
      expect(s.onPasteSkipped).toHaveBeenCalledWith(2);
    });

    it('one pasted value fills the selection; the text NULL is pasted as text', () => {
      const s = renderEdit();
      down(cell(0, 1));
      down(cell(2, 1), { shiftKey: true });
      act(() => grid().focus());
      act(() => { grid().dispatchEvent(pasteEvent('NULL')); });
      expect(s.onEdit).toHaveBeenCalledWith([0, 1, 2].map((row) => ({ row, col: 1, value: 'NULL' })));
      expect(s.onPasteSkipped).not.toHaveBeenCalled();
    });

    it('a read-only grid leaves paste alone, and so does the grid while its cell editor has focus', () => {
      const ro = renderEdit({ readOnly: true });
      down(cell(0, 1));
      act(() => grid().focus());
      const roEv = pasteEvent('a');
      act(() => { grid().dispatchEvent(roEv); });
      expect(roEv.defaultPrevented).toBe(false);
      expect(ro.onEdit).not.toHaveBeenCalled();
      const s = renderEdit();
      dbl(cell(0, 1));
      const ev = pasteEvent('a');
      act(() => { editor()!.dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(false);
      expect(s.onEdit).not.toHaveBeenCalled();
      const copy = new Event('copy', { bubbles: true, cancelable: true });
      act(() => { editor()!.dispatchEvent(copy); });
      expect(copy.defaultPrevented).toBe(false);
      expect(s.onCopy).not.toHaveBeenCalled();
      const sel = new Event('selectstart', { bubbles: true, cancelable: true });
      act(() => { editor()!.dispatchEvent(sel); });
      expect(sel.defaultPrevented).toBe(false);
    });

    it('copying a selection over two loaded rows and an added row copies the two loaded rows (G14)', () => {
      const s = renderEdit({ pending: addRow(NO_EDITS, 'n1') });
      const gutters = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-gutter')];
      down(gutters()[1]!);
      down(gutters()[3]!, { shiftKey: true });
      act(() => grid().focus());
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      act(() => { grid().dispatchEvent(ev); });
      const sel = s.onCopy.mock.calls[0]![0];
      expect(selectedBlock(sel, base.length, columns.length).rows).toEqual([1, 2]);
    });

    it('marks two touched rows that name one table row, before anything is submitted', () => {
      const rows: DbCell[][] = [[7, 'a', 1, bin, null, 'x'], [7, 'b', 1, bin, null, 'y']];
      renderEdit({ rows, pending: setCell(deleteRows(NO_EDITS, [0], []), 1, 1, 'c', 'b', editability) });
      expect(container.querySelector('.argus-db-grid-foot')!.textContent)
        .toContain('Rows 1 and 2 have the same primary key, so they can’t both be changed.');
      expect(bodyRows()[1]!.getAttribute('data-edit')).toBe('failed');
    });

    describe('fix round 1', () => {
      it('a paste larger than the grid says how many cells were left out', () => {
        const s = renderEdit();
        down(cell(2, 1));
        act(() => grid().focus());
        act(() => { grid().dispatchEvent(pasteEvent('a\nb\nc')); });
        expect(s.onEdit).toHaveBeenCalledWith([{ row: 2, col: 1, value: 'a' }]);
        expect(toast.push).toHaveBeenCalledWith('2 pasted cells were left out because they fall outside the grid.', 'warn');
      });

      it('while more rows can load, a paste past the last loaded row is refused, even with added rows below', () => {
        const s = renderEdit({ hasMore: true, pending: addRow(NO_EDITS, 'n1') });
        down(cell(2, 1));
        act(() => grid().focus());
        const ev = pasteEvent('a\nb');
        act(() => { grid().dispatchEvent(ev); });
        expect(ev.defaultPrevented).toBe(true);
        expect(s.onEdit).not.toHaveBeenCalled();
        expect(s.onEditAdded).not.toHaveBeenCalled();
        expect(toast.push).toHaveBeenCalledWith('Load all rows before pasting past the end.', 'warn');
        down(cell(3, 1)); // the added row itself, selected: that paste is fine
        act(() => grid().focus());
        act(() => { grid().dispatchEvent(pasteEvent('z')); });
        expect(s.onEditAdded).toHaveBeenCalledWith('n1', 1, 'z');
      });

      it('trailing line breaks are dropped; an unclosed quote falls back to a plain tab and newline split', () => {
        const s = renderEdit();
        down(cell(0, 1));
        act(() => grid().focus());
        act(() => { grid().dispatchEvent(pasteEvent('a\r\n\r\n')); });
        expect(s.onEdit).toHaveBeenLastCalledWith([{ row: 0, col: 1, value: 'a' }]);
        expect(toast.push).not.toHaveBeenCalled();
        down(cell(0, 0));
        act(() => grid().focus());
        act(() => { grid().dispatchEvent(pasteEvent('"9\tq')); });
        expect(s.onEdit).toHaveBeenLastCalledWith([{ row: 0, col: 0, value: '"9' }, { row: 0, col: 1, value: 'q' }]);
      });

      it('change states are announced, not shown by color only', () => {
        let pending = setCell(NO_EDITS, 0, 1, 'changed', 'b', editability);
        pending = deleteRows(pending, [1], []);
        pending = addRow(pending, 'n1');
        renderEdit({ pending, failed: { kind: 'row', row: 2 }, failedReason: 'Duplicate entry' });
        expect(cell(0, 1).getAttribute('aria-description')).toBe('Changed');
        expect(cell(0, 2).getAttribute('aria-description')).toBeNull();
        expect(cell(1, 1).getAttribute('aria-description')).toBe('Will be deleted');
        expect(cell(3, 0).getAttribute('aria-description')).toBe('New');
        expect(bodyRows()[2]!.getAttribute('aria-description')).toBe('Failed: Duplicate entry');
      });

      it('a conflicting row is announced with the conflict', () => {
        const rows: DbCell[][] = [[7, 'a', 1, bin, null, 'x'], [7, 'b', 1, bin, null, 'y']];
        renderEdit({ rows, pending: setCell(setCell(NO_EDITS, 0, 1, 'c', 'a', editability), 1, 1, 'd', 'b', editability) });
        expect(bodyRows()[0]!.getAttribute('aria-description'))
          .toBe('Failed: Rows 1 and 2 have the same primary key, so they can’t both be changed.');
      });

      it('a deleted row that failed keeps its strike-through', () => {
        renderEdit({ pending: deleteRows(NO_EDITS, [1], []), failed: { kind: 'row', row: 1 } });
        expect(bodyRows()[1]!.getAttribute('data-edit')).toBe('failed');
        expect(cell(1, 1).getAttribute('data-edit')).toBe('deleted');
      });

      it('F2 on a read-only cell says why', () => {
        const s = renderEdit();
        act(() => grid().focus());
        key('ArrowDown'); key('ArrowRight'); key('ArrowRight'); // gen
        key('F2');
        expect(editor()).toBeNull();
        expect(toast.push).toHaveBeenLastCalledWith('gen is a generated column, so it can’t be edited.', 'warn');
        expect(s.onOpenCell).not.toHaveBeenCalled();
      });

      it('⌘S in an open editor commits the edit, then submits', () => {
        const s = renderEdit();
        dbl(cell(0, 1));
        type('z');
        const ev = keyOn(editor()!, 's', { metaKey: true });
        expect(ev.defaultPrevented).toBe(true);
        expect(s.onEdit).toHaveBeenCalledWith([{ row: 0, col: 1, value: 'z' }]);
        expect(s.onSubmit).toHaveBeenCalledTimes(1);
        expect(s.onEdit.mock.invocationCallOrder[0]!).toBeLessThan(s.onSubmit.mock.invocationCallOrder[0]!);
        expect(editor()).toBeNull();
      });
    });

    describe('cell context menu', () => {
      it('offers the edit items, disabled where they don’t apply', () => {
        renderEdit();
        rightClick(cell(0, 1));
        expect(menuLabels()).toEqual(['Edit', 'Set to NULL', 'Add Row', 'Delete Row', 'Revert Row (off)']);
        act(() => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        rightClick(cell(0, 0)); // the key can't be NULL
        expect(menuLabels()).toEqual(['Edit', 'Set to NULL (off)', 'Add Row', 'Delete Row', 'Revert Row (off)']);
        rightClick(cell(0, 2)); // generated
        expect(menuLabels()).toEqual(['Edit (off)', 'Set to NULL (off)', 'Add Row', 'Delete Row', 'Revert Row (off)']);
        rightClick(cell(0, 3)); // binary: no edit items at all
        expect(menuLabels()).toEqual(['Add Row', 'Delete Row', 'Revert Row (off)']);
      });

      it('Set to NULL, Delete Rows and Revert Rows act on the selection', () => {
        const s = renderEdit();
        down(cell(0, 1));
        down(cell(1, 1), { shiftKey: true });
        rightClick(cell(1, 1));
        expect(menuLabels()).toEqual(['Edit', 'Set to NULL', 'Add Row', 'Delete Rows', 'Revert Rows (off)']);
        act(() => menuItems()[1]!.click());
        expect(s.onEdit).toHaveBeenLastCalledWith([{ row: 0, col: 1, value: null }, { row: 1, col: 1, value: null }]);
        expect(cell(0, 1).querySelector('.argus-db-null')?.textContent).toBe('NULL');
        rightClick(cell(1, 1));
        act(() => menuItems().find((b) => b.textContent === 'Delete Rows')!.click());
        expect(s.onDelete).toHaveBeenLastCalledWith([0, 1], []);
        rightClick(cell(1, 1));
        expect(menuLabels()).toEqual(['Edit (off)', 'Set to NULL (off)', 'Add Row', 'Delete Rows (off)', 'Revert Rows']);
        act(() => menuItems().find((b) => b.textContent === 'Revert Rows')!.click());
        expect(s.onRevert).toHaveBeenLastCalledWith([0, 1], []);
      });

      it('Add Row adds one; a read-only grid has no cell menu', () => {
        const s = renderEdit();
        rightClick(cell(2, 1));
        act(() => menuItems().find((b) => b.textContent === 'Add Row')!.click());
        expect(s.onAddRow).toHaveBeenCalledTimes(1);
        renderEdit({ readOnly: true });
        rightClick(cell(0, 1));
        expect(menuItems()).toHaveLength(0);
      });
    });
  });
});
