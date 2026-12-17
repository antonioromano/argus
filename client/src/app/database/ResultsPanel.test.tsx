import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbResultColumn, DbSimpleAck } from '@argus/shared';
import { ResultsPanel } from './ResultsPanel.js';
import { fullValueRequest } from './fullValue.js';
import { EMPTY_RUN, type RunState, type RunStore, type StatementResult } from './runStore.js';
import { contributedCommands } from '../../commands/registry.js';
import { SchemaTreeStore, tableKey, type SchemaTreeState, type TreeLoad } from './schemaTreeStore.js';
import type { DataSourceView, DbTableDetail } from '@argus/shared';
import { dbExports } from './exportTracker.js';
import { EditStore } from './editStore.js';

const mocks = vi.hoisted(() => ({
  fetchCell: vi.fn(), toastError: vi.fn(), pushToast: vi.fn(), describeTable: vi.fn(), submitChanges: vi.fn(),
  startExport: vi.fn(), getExport: vi.fn(), cancelExport: vi.fn(), revealExport: vi.fn(),
}));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: {
    fetchDbCell: mocks.fetchCell, describeDbTable: mocks.describeTable, submitDbChanges: mocks.submitChanges, startDbExport: mocks.startExport, getDbExport: mocks.getExport,
    cancelDbExport: mocks.cancelExport, revealDbExport: mocks.revealExport,
  },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const colDef = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});

/** A store double: a snapshot the test sets, and a spy for Load more. */
function fakeStore(state: RunState) {
  const listeners = new Set<() => void>();
  let s = state;
  const store = {
    tabId: 't1',
    getSnapshot: () => s,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    fetchMore: vi.fn((): Promise<DbSimpleAck> => Promise.resolve({ ok: true })),
    set(next: RunState) { s = next; for (const fn of [...listeners]) fn(); },
  };
  return store;
}
const result = (index: number, over: Partial<StatementResult>): StatementResult => ({
  index, sql: `SELECT ${index}`, status: 'rows', columns: [], rows: [], hasMore: false, loadingMore: false, ...over,
});
const run = (results: StatementResult[], over: Partial<RunState> = {}): RunState => ({ ...EMPTY_RUN, runId: 'r1', results, ...over });

const realOffset = {
  width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
  height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
};
let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.fetchCell.mockReset();
  mocks.toastError.mockReset();
  mocks.pushToast.mockReset();
  mocks.describeTable.mockReset();
  mocks.submitChanges.mockReset();
  mocks.startExport.mockReset();
  mocks.getExport.mockReset();
  mocks.cancelExport.mockReset().mockResolvedValue(undefined);
  mocks.revealExport.mockReset().mockResolvedValue(undefined);
  dbExports.stop();
  localStorage.clear();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  if (realOffset.width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', realOffset.width);
  if (realOffset.height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffset.height);
});

/** A schema-tree double: table details the test sets, and a spy for describe. */
function fakeTree(tables: Record<string, TreeLoad<DbTableDetail>> = {}) {
  const listeners = new Set<() => void>();
  let s = { expanded: new Set(), schemas: { status: 'idle' }, objects: {}, tables } as SchemaTreeState;
  return {
    getSnapshot: () => s,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    describe: vi.fn((): Promise<void> => Promise.resolve()),
    setTable(key: string, load: TreeLoad<DbTableDetail>) { s = { ...s, tables: { ...s.tables, [key]: load } }; for (const fn of [...listeners]) fn(); },
  };
}
const detail = (...pk: string[]): TreeLoad<DbTableDetail> => ({
  status: 'ready',
  data: { columns: pk.map((name) => ({ name, type: 'INT', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false })), indexes: [], foreignKeys: [], engine: 'InnoDB' },
});

const dataSource = (over: Partial<DataSourceView> = {}): DataSourceView => ({
  id: 'ds1', name: 'Staging', engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: false, hasSshPassphrase: false, ...over,
});
function render(store: ReturnType<typeof fakeStore>, visible?: boolean, tree?: ReturnType<typeof fakeTree> | SchemaTreeStore, ds = dataSource()) {
  act(() => root.render(<ResultsPanel dataSource={ds} store={store as unknown as RunStore} visible={visible} tree={tree} />));
}
const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label));

describe('ResultsPanel', () => {
  it('shows one tab per statement, labelled by outcome', () => {
    const store = fakeStore(run([
      result(0, { columns: [colDef('a')], rows: [['1']] }),
      result(1, { status: 'ok', affectedRows: 3, info: '' }),
      result(2, { status: 'error', message: 'Unknown column x' }),
    ]));
    render(store);
    expect(tabs().map((t) => t.textContent)).toEqual(['Result 1', '3 rows affected', 'Error']);
    expect(tabs()[2].getAttribute('data-tone')).toBe('danger');
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
  });

  it('a single statement shows no tab bar', () => {
    render(fakeStore(run([result(0, { columns: [colDef('a')], rows: [['1']] })])));
    expect(tabs()).toHaveLength(0);
    expect(container.querySelector('[role="grid"]')).not.toBeNull();
  });

  it('an ok result says how many rows it changed', () => {
    render(fakeStore(run([result(0, { status: 'ok', affectedRows: 3, info: 'Rows matched: 3  Changed: 3' })])));
    expect(container.textContent).toContain('3 rows affected');
    expect(container.textContent).toContain('Rows matched: 3');
  });

  it('an error result shows its message', () => {
    render(fakeStore(run([result(0, { status: 'error', message: "Table 'x.y' doesn't exist" })])));
    expect(container.textContent).toContain("Table 'x.y' doesn't exist");
    expect(container.textContent!.split("Table 'x.y' doesn't exist")).toHaveLength(2);
  });

  it('switching tabs shows that result', () => {
    render(fakeStore(run([
      result(0, { columns: [colDef('a')], rows: [['1']] }),
      result(1, { status: 'error', message: 'Boom' }),
    ])));
    expect(container.textContent).not.toContain('Boom');
    act(() => { tabs()[1].click(); });
    expect(container.textContent).toContain('Boom');
  });

  it('arrow keys move between result tabs', () => {
    render(fakeStore(run([result(0, { status: 'ok', affectedRows: 1 }), result(1, { status: 'error', message: 'Boom' })])));
    act(() => { tabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it('Load more calls store.fetchMore(index)', () => {
    const store = fakeStore(run([
      result(0, { status: 'ok', affectedRows: 1 }),
      result(1, { columns: [colDef('a')], rows: [['1']], hasMore: true }),
    ]));
    render(store);
    act(() => { tabs()[1].click(); });
    act(() => { button('Load 500 more')!.click(); });
    expect(store.fetchMore).toHaveBeenCalledWith(1);
  });

  it('a refused Load more is toasted', async () => {
    const store = fakeStore(run([result(0, { columns: [colDef('a')], rows: [['1']], hasMore: true })]));
    store.fetchMore.mockResolvedValue({ ok: false, error: 'Not connected to Argus. Try again.' });
    render(store);
    await act(async () => { button('Load 500 more')!.click(); });
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it('shows the message of a failed Load more beside it', () => {
    render(fakeStore(run([result(0, { columns: [colDef('a')], rows: [['1']], hasMore: true, message: 'Connection lost.' })])));
    expect(container.querySelector('.argus-db-grid-foot')!.textContent).toContain('Connection lost.');
  });

  it('says it is running while the first statement has no result yet', () => {
    render(fakeStore(run([], { running: true })));
    expect(container.textContent).toContain('Running');
  });

  it('a new run goes back to the first result', () => {
    const store = fakeStore(run([result(0, { columns: [colDef('a')], rows: [['1']] }), result(1, { status: 'error', message: 'Boom' })]));
    render(store);
    act(() => { tabs()[1].click(); });
    act(() => store.set(run([result(0, { status: 'ok', affectedRows: 1 }), result(1, { status: 'ok', affectedRows: 2 })], { runId: 'r2' })));
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
  });

  it('opens the cell viewer, and Show full value fetches by primary key', async () => {
    const cols = [colDef('id', { primaryKey: true, numeric: true, type: 'INT' }), colDef('doc', { type: 'TEXT' })];
    const long: DbCell = { kind: 'text', preview: 'abc', bytes: 70000, truncated: true };
    render(fakeStore(run([result(0, { columns: cols, rows: [[7, long]] })])));
    const cell = container.querySelectorAll<HTMLElement>('[role="gridcell"]')[1];
    act(() => { cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(container.querySelector('.argus-db-cellviewer')).not.toBeNull();
    mocks.fetchCell.mockResolvedValue({ kind: 'text', value: 'abcdef', bytes: 6 });
    await act(async () => { button('Show full value')!.click(); });
    expect(mocks.fetchCell).toHaveBeenCalledWith('ds1', { schema: 's', table: 't', column: 'doc', key: { id: 7 } });
  });
});

describe('fullValueRequest', () => {
  const cols = [
    colDef('id', { primaryKey: true, type: 'INT' }),
    colDef('doc', { type: 'TEXT' }),
    colDef('other', { table: 'u', orgName: 'other' }),
    colDef('expr', { table: '', orgName: '' }),
  ];
  const row: DbCell[] = [7, 'x', 'y', 'z'];

  it('keys on every primary-key column of the cell’s table', () => {
    expect(fullValueRequest(cols, row, 1)).toEqual({ schema: 's', table: 't', column: 'doc', key: { id: 7 } });
    const two = [colDef('a', { primaryKey: true }), colDef('b', { primaryKey: true }), colDef('v')];
    expect(fullValueRequest(two, ['1', '2', 'x'], 2)?.key).toEqual({ a: '1', b: '2' });
  });

  it('is null without a table or without its primary key in the result', () => {
    expect(fullValueRequest(cols, row, 3)).toBeNull();
    expect(fullValueRequest(cols, row, 2)).toBeNull();
    expect(fullValueRequest([colDef('a'), colDef('b')], ['1', '2'], 1)).toBeNull();
  });

  it('a self-join keys each cell on its own alias’s primary key', () => {
    // SELECT a.id, a.doc, b.id, b.doc FROM t a JOIN t b …
    const self = [
      colDef('id', { primaryKey: true, type: 'INT', tableAlias: 'a' }),
      colDef('doc', { tableAlias: 'a' }),
      colDef('id', { primaryKey: true, type: 'INT', tableAlias: 'b' }),
      colDef('doc', { tableAlias: 'b' }),
    ];
    const r: DbCell[] = [1, 'first', 2, 'second'];
    expect(fullValueRequest(self, r, 1)?.key).toEqual({ id: 1 });
    expect(fullValueRequest(self, r, 3)?.key).toEqual({ id: 2 });
    // SELECT a.id, b.doc FROM t a JOIN t b …: b's key is not in the result.
    const other = [colDef('id', { primaryKey: true, type: 'INT', tableAlias: 'a' }), colDef('doc', { tableAlias: 'b' })];
    expect(fullValueRequest(other, [1, 'second'], 1)).toBeNull();
  });

  it('is null when one key column shows up twice for the cell’s table', () => {
    const twice = [colDef('id', { primaryKey: true, type: 'INT' }), colDef('id', { primaryKey: true, type: 'INT' }), colDef('doc')];
    expect(fullValueRequest(twice, [1, 2, 'x'], 2)).toBeNull();
  });

  it('is null when the key is binary', () => {
    const bin = [colDef('id', { primaryKey: true, type: 'VARBINARY' }), colDef('doc')];
    expect(fullValueRequest(bin, ['00ff', 'x'], 1)).toBeNull();
    const hex = [colDef('id', { primaryKey: true, type: 'CHAR' }), colDef('doc')];
    expect(fullValueRequest(hex, [{ kind: 'binary', preview: '00', bytes: 1, truncated: false }, 'x'], 1)).toBeNull();
  });
});

describe('ResultsPanel copy', () => {
  const id = colDef('id', { primaryKey: true, numeric: true, type: 'INT' });
  const name = colDef('name');
  const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
  const gutters = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-gutter')];
  const heads = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-head')];
  const press = (el: Element, over: MouseEventInit = {}) => act(() => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...over }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, ...over }));
  });
  function copy() {
    const data = new Map<string, string>();
    const ev = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { setData: (t: string, v: string) => data.set(t, v), getData: () => '' } });
    act(() => { grid().focus(); grid().dispatchEvent(ev); });
    return { ev, text: data.get('text/plain') };
  }
  const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')];
  const openCopyMenu = () => act(() => { button('Copy as')!.click(); });
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  afterEach(() => { Reflect.deleteProperty(navigator, 'clipboard'); });

  it('copies the selected rows as TSV with headers, through the copy event, in view order', () => {
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[2, 'b'], [1, 'a'], [3, 'c']] })])));
    press(gutters()[0]!);
    press(gutters()[1]!, { shiftKey: true });
    const { ev, text } = copy();
    expect(ev.defaultPrevented).toBe(true);
    expect(text).toBe('id\tname\n2\tb\n1\ta');
    act(() => heads()[0]!.click()); // ascending: view rows are data rows 1, 0, 2
    press(gutters()[0]!);
    expect(copy().text).toBe('id\tname\n1\ta');
  });

  it('a truncated cell is fetched in full, then written through navigator.clipboard', async () => {
    const long: DbCell = { kind: 'text', preview: 'cut', bytes: 70000, truncated: true };
    let resolve!: (v: unknown) => void;
    mocks.fetchCell.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(fakeStore(run([result(0, { columns: [id, colDef('doc', { type: 'TEXT' })], rows: [[7, long]] })])));
    press(container.querySelectorAll('[role="gridcell"]')[1]!);
    const { ev, text } = copy();
    expect(ev.defaultPrevented).toBe(true);
    expect(text).toBeUndefined();
    expect(container.querySelector('.argus-db-grid-foot')!.textContent).toContain('Copying…');
    await act(async () => { resolve({ kind: 'text', value: 'the full text', bytes: 13 }); });
    expect(writeText).toHaveBeenCalledWith('doc\nthe full text');
    expect(container.querySelector('.argus-db-grid-foot')!.textContent).not.toContain('Copying…');
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it('unfetchable truncated cells copy their preview with a toast', async () => {
    const long: DbCell = { kind: 'text', preview: 'cut', bytes: 70000, truncated: true };
    render(fakeStore(run([result(0, { columns: [name, colDef('doc', { type: 'TEXT' })], rows: [['x', long]] })])));
    press(gutters()[0]!);
    await act(async () => { copy(); });
    expect(writeText).toHaveBeenCalledWith('name\tdoc\nx\tcut');
    expect(mocks.pushToast).toHaveBeenCalledWith('Some values were copied cut at 64 KB: they can’t be looked up without a primary key.', 'warn');
  });

  it('SQL is never written with a value cut short', async () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-insert', headers: true }));
    const long: DbCell = { kind: 'text', preview: 'cut', bytes: 70000, truncated: true };
    render(fakeStore(run([result(0, { columns: [name, colDef('doc', { type: 'TEXT' })], rows: [['x', long]] })])));
    press(gutters()[0]!);
    await act(async () => { copy(); });
    expect(writeText).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringContaining('Not copied'), 'warn');
  });

  it('the Copy as menu picks and remembers the format; SQL UPDATE needs the primary key', () => {
    render(fakeStore(run([result(0, { columns: [name, colDef('age', { numeric: true })], rows: [['x', 1]] })])));
    expect(button('Copy as')!.textContent).toContain('TSV');
    openCopyMenu();
    expect(menuItems().map((b) => b.textContent)).toEqual(
      ['TSV', 'CSV', 'JSON', 'Markdown', 'SQL INSERT', 'SQL UPDATE', 'One Row per Line', 'Copy with Headers'],
    );
    const update = menuItems().find((b) => b.textContent === 'SQL UPDATE')!;
    expect(update.disabled).toBe(true);
    expect(update.closest('[role="menu"]')!.innerHTML).toBeTruthy();
    expect(menuItems()[0]!.getAttribute('aria-checked')).toBe('true');
    act(() => menuItems().find((b) => b.textContent === 'CSV')!.click());
    expect(button('Copy as')!.textContent).toContain('CSV');
    expect(JSON.parse(localStorage.getItem('argus.dbCopy')!)).toEqual({ format: 'csv', headers: true });
    openCopyMenu();
    act(() => menuItems().find((b) => b.textContent === 'Copy with Headers')!.click());
    press(gutters()[0]!);
    expect(copy().text).toBe('x,1');
  });

  const updateItem = () => menuItems().find((b) => b.textContent === 'SQL UPDATE')!;
  /** The tooltip text a menu item carries (Tooltip sets it as the trigger's aria-description). */
  const tooltipOf = (el: HTMLElement) => el.getAttribute('aria-description') ?? '';

  it('SQL UPDATE is offered with the table’s whole primary key', () => {
    const tree = fakeTree({ [tableKey('s', 't')]: detail('id') });
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'O’Brien']] })])), true, tree);
    openCopyMenu();
    act(() => updateItem().click());
    press(gutters()[0]!);
    expect(copy().text).toBe("UPDATE `s`.`t` SET `name` = 'O’Brien' WHERE `id` = 1;");
  });

  it('an unselected key column that is in the result still makes the WHERE', () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-update', headers: true }));
    const tree = fakeTree({ [tableKey('s', 't')]: detail('id') });
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])), true, tree);
    press(container.querySelectorAll('[role="gridcell"]')[1]!);
    expect(copy().text).toBe("UPDATE `s`.`t` SET `name` = 'a' WHERE `id` = 1;");
  });

  it('a composite key with a column missing from the result is refused, with the reason', () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-update', headers: true }));
    const a = colDef('a', { primaryKey: true, numeric: true, type: 'INT' });
    const tree = fakeTree({ [tableKey('s', 't')]: detail('a', 'b') });
    render(fakeStore(run([result(0, { columns: [a, name], rows: [[1, 'x']] })])), true, tree);
    press(gutters()[0]!);
    const { text } = copy();
    expect(text).toBeUndefined();
    expect(mocks.pushToast).toHaveBeenCalledWith('Not copied as SQL UPDATE: the primary key column `b` isn’t in the result.', 'warn');
    openCopyMenu();
    expect(updateItem().disabled).toBe(true);
    expect(tooltipOf(updateItem())).toContain('The primary key column `b` isn’t in the result');
  });

  it('a self-join is refused', () => {
    const tree = fakeTree({ [tableKey('s', 't')]: detail('id') });
    const cols = [colDef('id', { primaryKey: true, type: 'INT', tableAlias: 'a' }), colDef('name', { tableAlias: 'a' }), colDef('id', { primaryKey: true, type: 'INT', tableAlias: 'b' }), colDef('name', { tableAlias: 'b' })];
    render(fakeStore(run([result(0, { columns: cols, rows: [[1, 'x', 2, 'y']] })])), true, tree);
    openCopyMenu();
    expect(updateItem().disabled).toBe(true);
    expect(tooltipOf(updateItem())).toContain('Needs columns from one table');
  });

  it('asks the tree for the table detail and says so until it is loaded', () => {
    const tree = fakeTree();
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])), true, tree);
    expect(tree.describe).not.toHaveBeenCalled();
    openCopyMenu();
    expect(tree.describe).toHaveBeenCalledWith('s', 't');
    expect(updateItem().disabled).toBe(true);
    act(() => tree.setTable(tableKey('s', 't'), { status: 'loading' }));
    expect(tooltipOf(updateItem())).toContain('Loading the table’s primary key');
    act(() => tree.setTable(tableKey('s', 't'), detail('id')));
    expect(updateItem().disabled).toBe(false);
  });

  it('after a write clears the tree’s table details, the next copy plan re-describes and uses the new key', async () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-update', headers: true }));
    const v = colDef('v', { type: 'INT', numeric: true });
    let pk = ['id'];
    const store = new SchemaTreeStore({
      schemas: async () => ({ items: [], offset: 0, hasMore: false }),
      objects: async () => ({ items: [], offset: 0, hasMore: false }),
      table: async () => detail(...pk).data!,
    });
    render(fakeStore(run([result(0, { columns: [id, v, name], rows: [[1, 2, 'a']] })])), true, store);
    await act(async () => {});
    press(gutters()[0]!);
    expect(copy().text).toBe("UPDATE `s`.`t` SET `v` = 2, `name` = 'a' WHERE `id` = 1;");
    // ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (id, v) ran in a console: its `ok` clears the details.
    pk = ['id', 'v'];
    await act(async () => { store.forgetTables(); });
    await act(async () => {});
    press(gutters()[0]!);
    expect(copy().text).toBe("UPDATE `s`.`t` SET `name` = 'a' WHERE `id` = 1 AND `v` = 2;");
  });

  it('a tree change for another table does not re-render the grid', () => {
    const tree = fakeTree({ [tableKey('s', 't')]: detail('id') });
    let commits = 0;
    act(() => root.render(
      <Profiler id="p" onRender={() => { commits++; }}>
        <ResultsPanel dataSource={dataSource()} store={fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])) as unknown as RunStore} visible tree={tree} />
      </Profiler>,
    ));
    const before = commits;
    act(() => tree.setTable(tableKey('s', 'other'), detail('x')));
    act(() => tree.setTable(tableKey('other', 't'), { status: 'loading' }));
    expect(commits).toBe(before);
    act(() => tree.setTable(tableKey('s', 't'), detail('id', 'name')));
    expect(commits).toBeGreaterThan(before);
  });

  it('without a schema tree SQL UPDATE stays off', () => {
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])));
    openCopyMenu();
    expect(updateItem().disabled).toBe(true);
  });

  it('a binary value that isn’t hex toasts instead of copying SQL', () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-insert', headers: true }));
    const bin: DbCell = { kind: 'binary', preview: "0x00'); DROP", bytes: 4, truncated: false };
    render(fakeStore(run([result(0, { columns: [id, colDef('b', { type: 'BLOB' })], rows: [[1, bin]] })])));
    press(gutters()[0]!);
    expect(copy().text).toBeUndefined();
    expect(mocks.toastError).toHaveBeenCalledWith(expect.any(Error), 'Couldn’t copy as SQL INSERT');
  });

  it('a column name SQL can’t hold is caught: the item is off and a copy in that format toasts', () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-insert', headers: true }));
    const expr = colDef('', { table: '', orgName: '', schema: '' });
    render(fakeStore(run([result(0, { columns: [expr], rows: [['1']] })])));
    press(gutters()[0]!);
    const { ev, text } = copy();
    expect(ev.defaultPrevented).toBe(true);
    expect(text).toBeUndefined();
    expect(mocks.toastError).toHaveBeenCalledWith(expect.any(Error), 'Couldn’t copy as SQL INSERT');
    openCopyMenu();
    expect(menuItems().find((b) => b.textContent === 'SQL INSERT')!.disabled).toBe(true);
  });

  it('a column alias over 64 characters is caught the same way', () => {
    localStorage.setItem('argus.dbCopy', JSON.stringify({ format: 'sql-insert', headers: true }));
    const expr = colDef('x'.repeat(65), { table: '', orgName: '', schema: '' });
    render(fakeStore(run([result(0, { columns: [expr], rows: [['1']] })])));
    press(gutters()[0]!);
    expect(copy().text).toBeUndefined();
    expect(mocks.toastError).toHaveBeenCalledWith(expect.any(Error), 'Couldn’t copy as SQL INSERT');
    openCopyMenu();
    expect(menuItems().find((b) => b.textContent === 'SQL INSERT')!.disabled).toBe(true);
  });

  it('copy keeps its records after Load more under a sort', () => {
    const columns = [id, name]; // the run store keeps one columns array across chunks
    const store = fakeStore(run([result(0, { columns, rows: [[3, 'c'], [1, 'a']], hasMore: true })]));
    render(store);
    act(() => heads()[0]!.click()); // ascending: view 0 = id 1 'a', view 1 = id 3 'c'
    press(container.querySelectorAll('.argus-db-grid-row[data-view="1"] [role="gridcell"]')[1]!); // 'c'
    expect(copy().text).toBe('name\nc');
    // Load more brings id 2: under the sort, view 1 is now 'b', not the selected record.
    act(() => store.set(run([result(0, { columns, rows: [[3, 'c'], [1, 'a'], [2, 'b']] })])));
    expect(copy().text).toBe('name\nc');
  });

  it('a newer copy drops the older one’s clipboard write and aborts its fetches', async () => {
    const long: DbCell = { kind: 'text', preview: 'cut', bytes: 70000, truncated: true };
    const pending: { req: { key: Record<string, unknown> }; signal?: AbortSignal; resolve(v: unknown): void }[] = [];
    mocks.fetchCell.mockImplementation((_ds: string, req: { key: Record<string, unknown> }, signal?: AbortSignal) =>
      new Promise((resolve) => { pending.push({ req, signal, resolve }); }));
    render(fakeStore(run([result(0, { columns: [id, colDef('doc', { type: 'TEXT' })], rows: [[1, long], [2, long]] })])));
    const cells = () => container.querySelectorAll('[role="gridcell"]');
    press(cells()[1]!);
    copy(); // first copy: row 1, waiting on its fetch
    press(cells()[3]!);
    copy(); // second copy: row 2
    expect(pending).toHaveLength(2);
    expect(pending[0]!.signal?.aborted).toBe(true);
    await act(async () => { pending[1]!.resolve({ kind: 'text', value: 'second', bytes: 6 }); });
    await act(async () => { pending[0]!.resolve({ kind: 'text', value: 'first', bytes: 5 }); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('doc\nsecond');
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('closing the tab aborts a copy waiting on full values', async () => {
    const long: DbCell = { kind: 'text', preview: 'cut', bytes: 70000, truncated: true };
    let signal: AbortSignal | undefined;
    mocks.fetchCell.mockImplementation((_ds: string, _req: unknown, s?: AbortSignal) => { signal = s; return new Promise(() => {}); });
    render(fakeStore(run([result(0, { columns: [id, colDef('doc', { type: 'TEXT' })], rows: [[1, long]] })])));
    press(container.querySelectorAll('[role="gridcell"]')[1]!);
    copy();
    expect(signal?.aborted).toBe(false);
    act(() => root.render(<div />));
    expect(signal?.aborted).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('SQL UPDATE whose names SQL can’t hold is off in the menu, with why', () => {
    const tree = fakeTree({ [tableKey('s', 't')]: detail('id') });
    const longName = 'x'.repeat(70);
    render(fakeStore(run([result(0, { columns: [id, colDef(longName)], rows: [[1, 'v']] })])), true, tree);
    openCopyMenu();
    expect(updateItem().disabled).toBe(true);
    expect(tooltipOf(updateItem())).toBe('A column, table or schema name is empty or longer than 64 characters');
  });

  it('header context menu copies the column names', async () => {
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])));
    act(() => { heads()[1]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await act(async () => { menuItems().find((b) => b.textContent === 'Copy Column Name')!.click(); });
    expect(writeText).toHaveBeenCalledWith('name');
  });

  it('registers its copy commands only while visible', async () => {
    const ids = () => contributedCommands().map((c) => c.id);
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])), false);
    expect(ids().filter((i) => i.startsWith('database:copy'))).toEqual([]);
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])), true);
    expect(ids()).toContain('database:copy-selection');
    expect(ids()).toContain('database:select-all-rows');
    expect(ids()).toContain('database:copy-format:csv');
    expect(ids()).toContain('database:copy-headers');
    const all = contributedCommands().find((c) => c.id === 'database:select-all-rows')!;
    act(() => all.run());
    await act(async () => { contributedCommands().find((c) => c.id === 'database:copy-selection')!.run(); });
    expect(writeText).toHaveBeenCalledWith('id\tname\n1\ta');
  });
});

describe('ResultsPanel export', () => {
  const id = colDef('id', { primaryKey: true, numeric: true, type: 'INT' });
  const name = colDef('name');
  const gutters = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-gutter')];
  const heads = () => [...container.querySelectorAll<HTMLElement>('.argus-db-grid-head')];
  const press = (el: Element, over: MouseEventInit = {}) => act(() => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...over }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, ...over }));
  });
  const anyButton = (label: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent === label);
  const radio = (label: string) => [...document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    .find((r) => r.closest('label')?.textContent?.startsWith(label))!;
  const flush = async () => { await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); }); };
  const running = { id: 'e1', state: 'running', rows: 0, fileName: 'links.csv' } as const;
  afterEach(() => { vi.useRealTimers(); });

  it('Export… in the toolbar opens the sheet; loaded rows go in view order with every column', async () => {
    mocks.startExport.mockResolvedValue({ canceled: true });
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[2, 'b'], [1, 'a']] })])));
    act(() => heads()[0]!.click()); // ascending
    act(() => anyButton('Export…')!.click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(radio('Selection').disabled).toBe(true);
    expect(radio('Loaded rows (2)').checked).toBe(true);
    await act(async () => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.startExport).toHaveBeenCalledTimes(1);
    const [dsId, req] = mocks.startExport.mock.calls[0]!;
    expect(dsId).toBe('ds1');
    expect(req).toMatchObject({ scope: 'rows', name: 't', columns: [id, name], rows: [[1, 'a'], [2, 'b']] });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('selection export sends the selected rows only', async () => {
    mocks.startExport.mockResolvedValue({ canceled: true });
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a'], [2, 'b'], [3, 'c']] })])));
    press(gutters()[1]!);
    act(() => anyButton('Export…')!.click());
    expect(radio('Selection').checked).toBe(true);
    await act(async () => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.startExport.mock.calls[0]![1]).toMatchObject({ scope: 'rows', rows: [[2, 'b']] });
  });

  it('the header context menu has Export…', () => {
    render(fakeStore(run([result(0, { columns: [id, name], rows: [[1, 'a']] })])));
    act(() => { heads()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((b) => b.textContent === 'Export…')!;
    act(() => item.click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('whole result on a prod source asks first, then starts with confirmed: true', async () => {
    mocks.startExport.mockResolvedValue({ canceled: true });
    render(fakeStore(run([result(2, { columns: [id], rows: [[1]] })], { runId: 'r9' })), true, undefined, dataSource({ color: 'prod', name: 'Prod DB' }));
    act(() => anyButton('Export…')!.click());
    act(() => radio('Whole result').click());
    act(() => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(mocks.startExport).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Export the whole result from Prod DB?');
    expect(document.body.textContent).toContain('This runs the statement again on Prod DB, which can be a heavy query.');
    await act(async () => { anyButton('Export')!.click(); });
    expect(mocks.startExport).toHaveBeenCalledWith('ds1', expect.objectContaining({
      scope: 'whole', confirmed: true, source: { tabId: 't1', runId: 'r9', index: 2 },
    }));
  });

  it('whole result on a prod source: Cancel in the question starts nothing', () => {
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])), true, undefined, dataSource({ color: 'prod' }));
    act(() => anyButton('Export…')!.click());
    act(() => radio('Whole result').click());
    act(() => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => anyButton('Cancel')!.click());
    expect(mocks.startExport).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('Export the whole result');
  });

  it('a server confirm (409) asks the same question', async () => {
    const { DbExportConfirmError } = await import('../../services/api.js');
    mocks.startExport.mockRejectedValueOnce(new DbExportConfirmError('Confirm the export first.')).mockResolvedValue({ canceled: true });
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])));
    act(() => anyButton('Export…')!.click());
    act(() => radio('Whole result').click());
    await act(async () => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    expect(document.body.textContent).toContain('Export the whole result from Staging?');
    await act(async () => { anyButton('Export')!.click(); });
    expect(mocks.startExport).toHaveBeenLastCalledWith('ds1', expect.objectContaining({ confirmed: true }));
  });

  it('while running the footer shows progress and Cancel; done toasts with Reveal in Finder', async () => {
    vi.useFakeTimers();
    mocks.startExport.mockResolvedValue(running);
    mocks.getExport.mockResolvedValueOnce({ ...running, rows: 12345 }).mockResolvedValue({ ...running, state: 'done', rows: 20000 });
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])));
    act(() => anyButton('Export…')!.click());
    await act(async () => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(500); });
    await flush();
    const foot = container.querySelector('.argus-db-grid-foot')!;
    expect(foot.textContent).toContain('Exporting… 12,345 rows');
    expect([...foot.querySelectorAll('button')].some((b) => b.textContent === 'Cancel')).toBe(true);
    expect(anyButton('Export…')!.disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(500); });
    await flush();
    expect(container.querySelector('.argus-db-grid-foot')!.textContent).not.toContain('Exporting');
    expect(mocks.pushToast).toHaveBeenCalledWith('Exported 20,000 rows to links.csv', 'ok', expect.objectContaining({ action: expect.objectContaining({ label: 'Reveal in Finder' }) }));
  });

  it('Cancel in the footer cancels the export', async () => {
    vi.useFakeTimers();
    mocks.startExport.mockResolvedValue(running);
    mocks.getExport.mockResolvedValue({ ...running, rows: 5 });
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])));
    act(() => anyButton('Export…')!.click());
    await act(async () => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    const cancel = [...container.querySelector('.argus-db-grid-foot')!.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!;
    await act(async () => { cancel.click(); });
    await flush();
    expect(mocks.cancelExport).toHaveBeenCalledWith('e1');
    expect(container.querySelector('.argus-db-grid-foot')!.textContent).not.toContain('Exporting');
  });

  const sheetExport = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!;

  it('one export at a time: while the save dialog is open, Export… is off and a second trigger starts nothing', async () => {
    let resolve!: (v: unknown) => void;
    mocks.startExport.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])));
    act(() => anyButton('Export…')!.click());
    await act(async () => { sheetExport().click(); });
    expect(mocks.startExport).toHaveBeenCalledTimes(1);
    expect(anyButton('Export…')!.disabled).toBe(true);
    // The palette and the header menu are off too.
    expect(contributedCommands().find((c) => c.id === 'database:export')?.when).toBe(false);
    act(() => { heads()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect([...document.querySelectorAll('[role="menu"] button')].some((b) => b.textContent === 'Export…')).toBe(false);
    await act(async () => { resolve({ canceled: true }); });
    expect(anyButton('Export…')!.disabled).toBe(false);
  });

  it('a selection too large to send points to Whole result', () => {
    const big = 'x'.repeat(65536);
    const rows = Array.from({ length: 520 }, (_, i) => [i, big]);
    render(fakeStore(run([result(0, { columns: [id, name], rows })])));
    press(gutters()[0]!);
    act(() => anyButton('Export…')!.click());
    expect(radio('Selection').disabled).toBe(false);
    act(() => { root.render(<></>); });
    render(fakeStore(run([result(0, { columns: [id, name], rows })])));
    act(() => contributedCommands().find((c) => c.id === 'database:select-all-rows')!.run());
    act(() => anyButton('Export…')!.click());
    expect(radio('Selection').disabled).toBe(true);
    expect(radio('Loaded rows').disabled).toBe(true);
    expect(document.body.textContent).toContain('This selection is too large to send. Export the whole result instead.');
    expect(radio('Whole result').checked).toBe(true);
  });

  it('a result without a run offers no Whole result', () => {
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })], { runId: null })));
    act(() => anyButton('Export…')!.click());
    expect(radio('Whole result').disabled).toBe(true);
  });

  it('a server confirm is dropped when a new run comes', async () => {
    const { DbExportConfirmError } = await import('../../services/api.js');
    mocks.startExport.mockRejectedValue(new DbExportConfirmError('Confirm the export first.'));
    const store = fakeStore(run([result(0, { columns: [id], rows: [[1]] })]));
    render(store);
    act(() => anyButton('Export…')!.click());
    act(() => radio('Whole result').click());
    await act(async () => { sheetExport().click(); });
    await flush();
    expect(document.body.textContent).toContain('Export the whole result from');
    act(() => store.set(run([result(0, { columns: [id], rows: [[2]] })], { runId: 'r2' })));
    expect(document.body.textContent).not.toContain('Export the whole result from');
  });

  it('closing the tab mid-export does not cancel it; the done toast still comes', async () => {
    vi.useFakeTimers();
    mocks.startExport.mockResolvedValue(running);
    mocks.getExport.mockResolvedValue({ ...running, state: 'done', rows: 3 });
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])));
    act(() => anyButton('Export…')!.click());
    await act(async () => { sheetExport().click(); });
    await flush();
    act(() => { root.render(<></>); }); // the tab closed
    await act(async () => { vi.advanceTimersByTime(500); });
    await flush();
    expect(mocks.cancelExport).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith('Exported 3 rows to links.csv', 'ok', expect.anything());
  });

  it('registers Export results… only while visible', () => {
    const ids = () => contributedCommands().map((c) => c.id);
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])), false);
    expect(ids()).not.toContain('database:export');
    render(fakeStore(run([result(0, { columns: [id], rows: [[1]] })])), true);
    const cmd = contributedCommands().find((c) => c.id === 'database:export')!;
    expect(cmd.title).toBe('Export results…');
    act(() => cmd.run());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe('ResultsPanel editing', () => {
  const cols = [colDef('id', { primaryKey: true, numeric: true, type: 'INT' }), colDef('name')];
  const tableDetail: DbTableDetail = {
    columns: [
      { name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: true },
      { name: 'name', type: 'varchar(20)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false },
    ],
    indexes: [], foreignKeys: [], engine: 'InnoDB',
  };
  const rowsRun = () => fakeStore(run([result(0, { columns: cols, rows: [[1, 'a'], [2, 'b']] })]));
  function renderEditable(opts: { ds?: DataSourceView; visible?: boolean; store?: ReturnType<typeof fakeStore> } = {}) {
    const edits = new EditStore();
    const reload = vi.fn();
    const storeFor = vi.fn(() => edits);
    const store = opts.store ?? rowsRun();
    act(() => root.render(
      <ResultsPanel dataSource={opts.ds ?? dataSource()} store={store as unknown as RunStore} visible={opts.visible} edit={{ storeFor, reload }} />,
    ));
    return { edits, reload, storeFor, store };
  }
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  const command = (id: string) => contributedCommands().find((c) => c.id === id);
  const bar = () => container.querySelector('[data-testid="db-edit-bar"]');

  it('an editable result shows the edit bar above an editable grid', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    const { storeFor } = renderEditable();
    await settle();
    expect(storeFor).toHaveBeenCalledWith('r1', 0);
    expect(mocks.describeTable).toHaveBeenCalledWith('ds1', 's', 't');
    expect(bar()).not.toBeNull();
    expect(bar()!.textContent).toContain('0 changes');
    expect(container.querySelector('[role="grid"]')!.getAttribute('aria-readonly')).toBeNull();
  });

  it('a read-only data source shows the reason in a banner, no bar, and a read-only grid', async () => {
    renderEditable({ ds: dataSource({ readOnly: true }) });
    await settle();
    expect(bar()).toBeNull();
    expect(container.querySelector('[data-testid="db-edit-readonly"]')!.textContent).toBe('Read-only: this data source is read-only.');
    expect(container.querySelector('[role="grid"]')!.getAttribute('aria-readonly')).toBe('true');
    expect(mocks.describeTable).not.toHaveBeenCalled();
  });

  it('a failed table detail shows an inline error in place of the bar, and Retry asks again', async () => {
    mocks.describeTable.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(tableDetail);
    renderEditable();
    await settle();
    expect(bar()).toBeNull();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('[role="grid"]')!.getAttribute('aria-readonly')).toBe('true');
    act(() => button('Retry')!.click());
    await settle();
    expect(bar()).not.toBeNull();
  });

  it('without edit wiring a result stays as it was: no bar, no banner', () => {
    render(rowsRun());
    expect(bar()).toBeNull();
    expect(container.querySelector('[data-testid="db-edit-readonly"]')).toBeNull();
    expect(mocks.describeTable).not.toHaveBeenCalled();
  });

  it('registers the grid’s edit commands only while visible', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    const { edits } = renderEditable({ visible: false });
    await settle();
    expect(command('database:add-row')).toBeUndefined();
    act(() => root.render(
      <ResultsPanel dataSource={dataSource()} store={rowsRun() as unknown as RunStore} visible edit={{ storeFor: () => edits, reload: vi.fn() }} />,
    ));
    await settle();
    for (const id of ['database:add-row', 'database:delete-rows', 'database:set-null', 'database:submit-changes', 'database:revert-changes', 'database:preview-sql']) {
      expect(command(id), id).toBeDefined();
    }
    expect(command('database:add-row')!.shortcut).toBe('mod+alt+n');
    expect(command('database:submit-changes')!.shortcut).toBe('mod+s');
    expect(command('database:submit-changes')!.when).toBe(false);
    act(() => command('database:add-row')!.run());
    expect(edits.getSnapshot().pending.added).toHaveLength(1);
    expect(bar()!.textContent).toContain('1 change');
    expect(command('database:submit-changes')!.when).toBe(true);
  });

  it('while a Submit runs the edit commands are off', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    renderEditable({ visible: true });
    await settle();
    act(() => command('database:add-row')!.run());
    let answer!: (v: unknown) => void;
    mocks.submitChanges.mockReturnValue(new Promise((r) => { answer = r; }));
    act(() => button('Submit')!.click());
    for (const id of ['database:add-row', 'database:delete-rows', 'database:set-null', 'database:submit-changes', 'database:revert-changes']) {
      expect(command(id)!.when, id).toBe(false);
    }
    await act(async () => { answer({ kind: 'applied', updated: 0, inserted: 1, deleted: 0 }); });
    await settle();
    expect(command('database:add-row')!.when).toBe(true);
  });

  it('Delete rows and Set to NULL act on the active row from the palette', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    const { edits } = renderEditable({ visible: true });
    await settle();
    const cells = container.querySelectorAll<HTMLElement>('[role="gridcell"]');
    act(() => { cells[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    act(() => command('database:set-null')!.run());
    expect(edits.getSnapshot().pending.updates.get(0)?.get(1)).toBeNull();
    act(() => command('database:delete-rows')!.run());
    expect(edits.getSnapshot().pending.deleted.has(0)).toBe(true);
  });

  it('a prod Submit asks with the counts first, then sends confirmed and reloads', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    const { edits, reload } = renderEditable({ ds: dataSource({ color: 'prod', name: 'Live' }) });
    await settle();
    act(() => command('database:add-row')!.run());
    act(() => button('Submit')!.click());
    await settle();
    expect(mocks.submitChanges).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Submit 1 change to Live?');
    expect(document.body.textContent).toContain('1 insert in s.t. This can’t be undone.');
    mocks.submitChanges.mockResolvedValue({ kind: 'applied', updated: 0, inserted: 1, deleted: 0 });
    await act(async () => { button('Submit changes')!.click(); });
    await settle();
    expect(mocks.submitChanges.mock.calls[0]![1]).toMatchObject({ confirmed: true, changes: [{ op: 'insert', values: {} }] });
    expect(edits.getSnapshot().pending.added).toHaveLength(0);
    expect(reload).toHaveBeenCalledWith(expect.objectContaining({ index: 0, sql: 'SELECT 0' }));
  });

  it('Preview SQL… shows the server’s statements', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    renderEditable();
    await settle();
    act(() => command('database:add-row')!.run());
    mocks.submitChanges.mockResolvedValue({ kind: 'preview', statements: ['INSERT INTO `s`.`t` () VALUES ()'] });
    act(() => button('Preview SQL…')!.click());
    await settle();
    expect(mocks.submitChanges.mock.calls[0]![1]).toMatchObject({ dryRun: true });
    expect(document.querySelector('[data-testid="db-preview-sql"]')!.textContent).toBe('INSERT INTO `s`.`t` () VALUES ();');
  });

  it('a failed Submit shows the failure in the bar and keeps the changes', async () => {
    mocks.describeTable.mockResolvedValue(tableDetail);
    const { edits } = renderEditable();
    await settle();
    act(() => command('database:add-row')!.run());
    mocks.submitChanges.mockResolvedValue({ kind: 'failed', change: 0, error: "Field 'x' doesn't have a default value." });
    await act(async () => { button('Submit')!.click(); });
    await settle();
    expect(bar()!.querySelector('[role="alert"]')!.textContent).toBe("New row 1: Field 'x' doesn't have a default value. Nothing was saved.");
    expect(edits.getSnapshot().pending.added).toHaveLength(1);
  });
});
