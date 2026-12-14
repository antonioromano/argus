import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbResultColumn, DbSimpleAck } from '@argus/shared';
import { ResultsPanel } from './ResultsPanel.js';
import { fullValueRequest } from './fullValue.js';
import { EMPTY_RUN, type RunState, type RunStore, type StatementResult } from './runStore.js';

const mocks = vi.hoisted(() => ({ fetchCell: vi.fn(), toastError: vi.fn() }));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: { fetchDbCell: mocks.fetchCell },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const colDef = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});

/** A store double: a snapshot the test sets, and a spy for Load more. */
function fakeStore(state: RunState) {
  const listeners = new Set<() => void>();
  let s = state;
  const store = {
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
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  if (realOffset.width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', realOffset.width);
  if (realOffset.height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', realOffset.height);
});

function render(store: ReturnType<typeof fakeStore>) {
  act(() => root.render(<ResultsPanel dataSourceId="ds1" store={store as unknown as RunStore} />));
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
