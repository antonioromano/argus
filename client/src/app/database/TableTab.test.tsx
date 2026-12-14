import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbRunAck, DbTab } from '@argus/shared';
import { TableTab } from './TableTab.js';
import { RunStore } from './runStore.js';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('../../services/api.js', () => ({
  ApiError: class extends Error { status = 0; },
  api: { fetchDbCell: vi.fn() },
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
});
