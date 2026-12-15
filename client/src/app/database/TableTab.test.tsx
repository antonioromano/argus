import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbRunAck, DbTab } from '@argus/shared';
import { TableTab } from './TableTab.js';
import { DbRunRegistry, RunStore } from './runStore.js';
import { addRow } from './editModel.js';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('../../services/api.js', () => ({
  ApiError: class extends Error { status = 0; },
  api: { fetchDbCell: vi.fn(), describeDbTable: vi.fn(() => new Promise(() => {})) },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

type Emit = (ev: string, payload: unknown, ack?: (a: unknown) => void) => void;
const fakeSocket = () => ({ connected: true, emit: vi.fn<Emit>(), on: vi.fn(), off: vi.fn() });

const tab: DbTab = { id: 't1', dataSourceId: 'ds1', kind: 'table', title: 'users', schema: 'app', table: 'users', createdAt: 1 };
const ds = { id: 'ds1', name: 'local', engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false, hasPassword: true, hasSshPassphrase: false } as DataSourceView;

let socket = fakeSocket();
let store: RunStore;
let container: HTMLDivElement; let root: Root;

const runCalls = () => socket.emit.mock.calls.filter((c) => c[0] === 'db:run');
const lastRun = () => runCalls()[runCalls().length - 1];
const ack = (a: DbRunAck) => act(() => { lastRun()[2]!(a); });
/** Streams a one-row page for the last run, as the server does for a table tab. */
const stream = () => {
  const { runId } = lastRun()[1] as { runId: string };
  act(() => {
    store.apply({ runId, type: 'columns', index: 0, sql: 'SELECT * FROM `app`.`users`', columns: [{ name: 'id', type: 'INT', primaryKey: true, schema: 'app', table: 'users', tableAlias: 'users', orgName: 'id' }] } as never);
    store.apply({ runId, type: 'rows', index: 0, offset: 0, rows: [[1]] } as never);
    store.apply({ runId, type: 'done', index: 0, hasMore: true, elapsedMs: 3 } as never);
    store.apply({ runId, type: 'end', cancelled: false } as never);
  });
};
const render = (paused?: boolean, dataSource = ds) => act(() => root.render(<TableTab tab={tab} dataSource={dataSource} store={store} paused={paused} />));
const unmount = () => act(() => root.render(<></>));
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label);

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.toastError.mockReset();
  socket = fakeSocket();
  store = new RunStore(socket as never, 't1', 'w1');
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('TableTab', () => {
  it('hands its data source to the results (G8): a prod whole export names it', () => {
    render(false, { ...ds, name: 'live', color: 'prod' });
    ack({ ok: true });
    stream();
    act(() => button('Export…')!.click());
    const whole = [...document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((r) => r.closest('label')?.textContent?.startsWith('Whole result'))!;
    act(() => whole.click());
    act(() => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(document.body.textContent).toContain('Export the whole result from live?');
  });

  it('runs the table query once on first show, with no statements', () => {
    render();
    expect(runCalls()).toHaveLength(1);
    expect(lastRun()[1]).toMatchObject({ tabId: 't1', windowId: 'w1', statements: undefined, confirmed: false });
    expect(container.textContent).toContain('Running');
  });

  it('the first run sends the table query: no filter, no order', () => {
    render();
    expect(lastRun()[1]).toMatchObject({ table: {} });
  });

  describe('filter and server sort', () => {
    const input = () => container.querySelector<HTMLInputElement>('input.argus-db-filter-input')!;
    const type = (value: string) => act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input(), value);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    const press = (k: string) => act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
    const loaded = () => { ack({ ok: true }); stream(); };
    const tableOf = () => (lastRun()[1] as { table?: unknown }).table;

    it('the WHERE field is labelled, monospace and bounded', () => {
      render();
      const label = container.querySelector(`label[for="${input().id}"]`);
      expect(label?.textContent).toBe('WHERE');
      expect(input().placeholder).toBe('id > 100 AND status = \'active\'');
      expect(input().maxLength).toBe(4096);
    });

    it('Enter applies the filter; Refresh reuses it; Escape clears and applies', () => {
      render();
      loaded();
      type('id > 1');
      expect(runCalls()).toHaveLength(1);
      press('Enter');
      expect(runCalls()).toHaveLength(2);
      expect(tableOf()).toEqual({ filter: 'id > 1' });
      loaded();
      act(() => button('Refresh')!.click());
      expect(tableOf()).toEqual({ filter: 'id > 1' });
      loaded();
      expect(button('Clear filter')).toBeDefined();
      press('Escape');
      expect(runCalls()).toHaveLength(4);
      expect(tableOf()).toEqual({});
      expect(input().value).toBe('');
      // Applied once the server accepts it.
      ack({ ok: true });
      expect(button('Clear filter')).toBeUndefined();
    });

    it('Escape on text that was never applied only clears the field', () => {
      render();
      loaded();
      type('id >');
      press('Escape');
      expect(input().value).toBe('');
      expect(runCalls()).toHaveLength(1);
    });

    it('Clear filter clears and applies', () => {
      render();
      loaded();
      type('id > 1');
      press('Enter');
      loaded();
      act(() => button('Clear filter')!.click());
      expect(tableOf()).toEqual({});
      expect(input().value).toBe('');
    });

    it('a header click sorts on the server and keeps the filter', () => {
      render();
      loaded();
      type('id > 1');
      press('Enter');
      loaded();
      const head = () => container.querySelector<HTMLElement>('.argus-db-grid-head')!;
      act(() => head().click());
      expect(tableOf()).toEqual({ filter: 'id > 1', orderBy: { column: 'id', dir: 'asc' } });
      loaded();
      expect(head().getAttribute('aria-sort')).toBe('ascending');
      act(() => head().click());
      expect(tableOf()).toEqual({ filter: 'id > 1', orderBy: { column: 'id', dir: 'desc' } });
      loaded();
      act(() => head().click());
      expect(tableOf()).toEqual({ filter: 'id > 1' });
    });

    it('the field shows the applied filter again after a remount', () => {
      render();
      loaded();
      type('id > 1');
      press('Enter');
      loaded();
      unmount();
      render();
      expect(input().value).toBe('id > 1');
      expect(button('Clear filter')).toBeDefined();
    });
  });

  it('shows the rows with Load more once they arrive', () => {
    render();
    ack({ ok: true });
    stream();
    expect(container.querySelector('[data-testid="db-results"]')).not.toBeNull();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.textContent).toContain('more available');
  });

  it('does not run again when remounted with results in the store', () => {
    render();
    ack({ ok: true });
    stream();
    unmount();
    render();
    expect(runCalls()).toHaveLength(1);
    expect(container.textContent).toContain('more available');
  });

  it('Refresh runs the table query again', () => {
    render();
    ack({ ok: true });
    stream();
    const refresh = button('Refresh')!;
    expect(refresh.disabled).toBe(false);
    act(() => refresh.click());
    expect(runCalls()).toHaveLength(2);
    expect(button('Refresh')!.disabled).toBe(true);
  });

  it('a refused run shows an error with Retry instead of the console copy', async () => {
    render();
    await act(async () => { lastRun()[2]!({ ok: false, error: 'Not connected to the data source.' }); await Promise.resolve(); });
    expect(container.textContent).toContain('Couldn’t load the rows');
    expect(container.textContent).toContain('Not connected to the data source.');
    expect(container.textContent).not.toContain('Run a statement');
    act(() => button('Retry')!.click());
    expect(runCalls()).toHaveLength(2);
  });

  it('a refused Refresh while rows are on screen is toasted and keeps the rows', async () => {
    render();
    ack({ ok: true });
    stream();
    socket.connected = false; // the store refuses before sending
    await act(async () => { button('Refresh')!.click(); await Promise.resolve(); });
    expect(runCalls()).toHaveLength(1);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError.mock.calls[0][1]).toBe('Couldn’t load the rows');
    expect(container.querySelector('[data-testid="db-results"]')).not.toBeNull();
    expect(container.textContent).toContain('more available');
    expect(container.textContent).not.toContain('Retry');
  });

  it('Refresh while Disconnected runs: an explicit reload may reconnect', () => {
    render(true);
    expect(runCalls()).toHaveLength(0);
    const refresh = button('Refresh')!;
    expect(refresh.disabled).toBe(false);
    act(() => refresh.click());
    expect(runCalls()).toHaveLength(1);
    expect(container.textContent).toContain('Running');
  });

  it('while its data source shows Disconnected it does not run, and runs once reconnected', () => {
    render(true);
    expect(runCalls()).toHaveLength(0);
    expect(container.textContent).toContain('Disconnected');
    render(false);
    expect(runCalls()).toHaveLength(1);
  });
  describe('pending grid changes', () => {
    let registry: DbRunRegistry;
    const editsOf = (runId: string, index: number) => registry.editsFor('t1', runId, index, 'ds1');
    function withEdits() {
      registry = new DbRunRegistry(socket as never, 'w1');
      store = registry.storeFor('t1');
      act(() => root.render(<TableTab tab={tab} dataSource={ds} store={store} edits={editsOf} />));
      ack({ ok: true });
      stream();
      const edits = editsOf(store.getSnapshot().runId!, 0);
      act(() => edits.update((p) => addRow(p, 'a')));
      return edits;
    }
    const sheet = () => document.querySelector('[role="alertdialog"]');
    const sheetButton = (label: string) => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

    it('Refresh with pending changes asks first: Cancel keeps the rows, Discard reloads and drops them', () => {
      const edits = withEdits();
      act(() => button('Refresh')!.click());
      expect(runCalls()).toHaveLength(1);
      expect(sheet()!.textContent).toContain('Discard 1 change?');
      act(() => sheetButton('Cancel').click());
      expect(runCalls()).toHaveLength(1);
      expect(container.textContent).toContain('more available');
      expect(edits.getSnapshot().pending.added).toHaveLength(1);
      act(() => button('Refresh')!.click());
      act(() => sheetButton('Discard changes').click());
      expect(runCalls()).toHaveLength(2);
      expect(edits.isDisposed()).toBe(true);
    });

    it('a filter or a sort with pending changes asks first; Cancel runs nothing', () => {
      const edits = withEdits();
      const input = container.querySelector<HTMLInputElement>('input.argus-db-filter-input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'id > 1');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
      expect(sheet()!.textContent).toContain('Discard 1 change?');
      act(() => sheetButton('Cancel').click());
      act(() => container.querySelector<HTMLElement>('.argus-db-grid-head')!.click());
      expect(sheet()).not.toBeNull();
      act(() => sheetButton('Cancel').click());
      expect(runCalls()).toHaveLength(1);
      expect(edits.getSnapshot().pending.added).toHaveLength(1);
      act(() => container.querySelector<HTMLElement>('.argus-db-grid-head')!.click());
      act(() => sheetButton('Discard changes').click());
      expect(runCalls()).toHaveLength(2);
      expect((lastRun()[1] as { table?: unknown }).table).toEqual({ orderBy: { column: 'id', dir: 'asc' } });
      expect(edits.isDisposed()).toBe(true);
    });

    it('load more keeps pending changes', () => {
      const edits = withEdits();
      act(() => { void store.fetchMore(0); });
      expect(socket.emit.mock.calls.some((c) => c[0] === 'db:fetch-more')).toBe(true);
      expect(sheet()).toBeNull();
      expect(edits.isDisposed()).toBe(false);
      expect(edits.getSnapshot().pending.added).toHaveLength(1);
    });
  });
});
