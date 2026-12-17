import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbTab, DbWorkspace } from '@argus/shared';
import { contributedCommands } from '../../commands/registry.js';
import { useDatabasesUi } from './useDatabasesUi.js';
import type { RunStore } from './runStore.js';
import { addRow } from './editModel.js';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), remove: vi.fn(), test: vi.fn(), workspace: vi.fn(), open: vi.fn(), close: vi.fn(),
  connect: vi.fn(), disconnect: vi.fn(), schemas: vi.fn(), update: vi.fn(), pushToast: vi.fn(),
}));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: {
    listDataSources: mocks.list, deleteDataSource: mocks.remove, testDataSourceInput: mocks.test,
    getDbWorkspace: mocks.workspace, openDbTab: mocks.open, closeDbTab: mocks.close,
    connectDataSource: mocks.connect, disconnectDataSource: mocks.disconnect, updateDataSource: mocks.update,
    listDbSchemas: mocks.schemas, listDbObjects: vi.fn(), describeDbTable: vi.fn(),
  },
}));

// The tab bodies: each records the run store it was handed, by tab id.
type EditsOf = (runId: string, index: number) => import('./editStore.js').EditStore;
const shown = vi.hoisted(() => new Map<string, { store: unknown; owner?: string; windowId?: string; edits?: EditsOf; transactions?: unknown }>());
vi.mock('./ConsoleTab.js', () => ({
  ConsoleTab: (p: { tab: { id: string }; store: unknown; owner?: string; windowId: string; edits?: EditsOf; transactions?: unknown }) => {
    shown.set(p.tab.id, { store: p.store, owner: p.owner, windowId: p.windowId, edits: p.edits, transactions: p.transactions });
    return <div data-testid="console-tab" />;
  },
}));
vi.mock('./TableTab.js', () => ({
  TableTab: (p: { tab: { id: string }; store: unknown }) => {
    shown.set(p.tab.id, { store: p.store });
    return <div data-testid="table-tab" />;
  },
}));

// The real sheet, with its last props kept so a test can finish a save the way the sheet does.
const sheetProps = vi.hoisted(() => ({ cur: null as null | { onSaved: (ds: import('@argus/shared').DataSourceView) => void } }));
vi.mock('./DataSourceSheet.js', async (orig) => {
  const real = await orig<typeof import('./DataSourceSheet.js')>();
  return {
    ...real,
    DataSourceSheet: (p: Parameters<typeof real.DataSourceSheet>[0]) => {
      sheetProps.cur = p;
      return real.DataSourceSheet(p);
    },
  };
});

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view = (id: string): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: true, hasSshPassphrase: false,
});
const tab = (id: string, dataSourceId = 'a'): DbTab => ({ id, dataSourceId, kind: 'console', title: id, createdAt: 1 });
const ws = (tabs: DbTab[], connected: string[] = []): DbWorkspace => ({
  tabs, connections: connected.map((dataSourceId) => ({ dataSourceId, serverVersion: '8.0.36' })), owners: {}, transactions: {},
});

function fakeSocket() {
  type Fn = (...args: unknown[]) => void;
  const handlers = new Map<string, Set<Fn>>();
  return {
    connected: true,
    emit: vi.fn(),
    listeners: (ev: string) => handlers.get(ev)?.size ?? 0,
    on: (ev: string, fn: Fn) => { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev)!.add(fn); },
    off: (ev: string, fn: Fn) => { handlers.get(ev)?.delete(fn); },
    fire: (ev: string, ...args: unknown[]) => { for (const fn of [...(handlers.get(ev) ?? [])]) fn(...args); },
  };
}
let socket = fakeSocket();

const box = {} as { cur: ReturnType<typeof useDatabasesUi> };
const ui = () => box.cur;
function Host({ enabled }: { enabled: boolean }) {
  const v = useDatabasesUi(enabled, socket as never);
  useEffect(() => { box.cur = v; });
  return <>{v.switcher}{v.section}{v.databaseView}{v.overlays}</>;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  socket = fakeSocket();
  shown.clear();
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.pushToast.mockReset();
  mocks.remove.mockReset().mockResolvedValue(undefined);
  mocks.test.mockReset().mockResolvedValue({ ok: true, steps: [], serverVersion: '8.0' });
  mocks.workspace.mockReset().mockResolvedValue(ws([]));
  mocks.open.mockReset();
  mocks.close.mockReset().mockResolvedValue(undefined);
  mocks.connect.mockReset().mockImplementation(async (id: string) => ({ dataSourceId: id, serverVersion: '8.0.36' }));
  mocks.disconnect.mockReset().mockResolvedValue(undefined);
  mocks.update.mockReset();
  mocks.schemas.mockReset().mockResolvedValue({ items: [], offset: 0, hasMore: false });
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (enabled = true) => { await act(async () => { root.render(<Host enabled={enabled} />); }); await flush(); };
const ids = () => contributedCommands().filter((c) => c.when !== false).map((c) => c.id);
const run = async (id: string) => { await act(async () => { contributedCommands().find((c) => c.id === id)!.run(); }); await flush(); };
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const sourceRow = () => container.querySelector('[data-testid="datasource-row"]') as HTMLElement;
const clickEl = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await flush(); };
const menuItem = async (label: string) => {
  act(() => { sourceRow().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
  await clickEl([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === label)!);
};

describe('useDatabasesUi', () => {
  it('renders nothing, fetches nothing and registers no command while the flag is off', async () => {
    localStorage.setItem('argus.dbSurface.main', JSON.stringify({ surface: 'database', activeTabId: 't1' }));
    await mount(false);
    expect(container.innerHTML).toBe('');
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(ui().surface.surface).toBe('sessions');
    expect(ui().switcher).toBeNull();
    expect(ui().databaseView).toBeNull();
    expect(ui().available).toBe(false);
    expect(ids().filter((id) => id.startsWith('database:'))).toEqual([]);
  });

  it('registers New data source…, and Edit data source… once there is one', async () => {
    await act(async () => { root.render(<Host enabled />); });
    await flush();
    expect(ids()).toContain('database:new');
    expect(ids()).not.toContain('database:edit');

    mocks.list.mockResolvedValue([view('a')]);
    await act(async () => { root.render(<Host enabled={false} />); });
    await act(async () => { root.render(<Host enabled />); });
    await flush();
    expect(ids()).toContain('database:edit');
  });

  it('New data source… opens the sheet', async () => {
    await act(async () => { root.render(<Host enabled />); });
    await flush();
    act(() => contributedCommands().find((c) => c.id === 'database:new')!.run());
    expect(document.body.textContent).toContain('New data source');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('a created Argus-key source reopens in edit mode with its public key and Copy; other creates close', async () => {
    await mount();
    act(() => contributedCommands().find((c) => c.id === 'database:new')!.run());
    const created: DataSourceView = {
      ...view('n1'), ssh: { host: 'bastion', port: 22, user: 'jump', keySource: 'argus', publicKey: 'ssh-ed25519 AAAAC3Nz argus-n1' },
    };
    await act(async () => { sheetProps.cur!.onSaved(created); });
    await flush();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Edit data source');
    expect(document.querySelector('[data-testid="public-key"]')?.textContent).toBe('ssh-ed25519 AAAAC3Nz argus-n1');
    expect(button('Copy')).toBeTruthy();
    // Saving that edit closes it.
    await act(async () => { sheetProps.cur!.onSaved(created); });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // A create without an Argus key closes as before.
    for (const ds of [view('n2'), { ...view('n3'), ssh: { host: 'b', port: 22, user: 'u', keySource: 'file' as const, keyPath: '/k' } }]) {
      act(() => contributedCommands().find((c) => c.id === 'database:new')!.run());
      await act(async () => { sheetProps.cur!.onSaved(ds); });
      await flush();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  });

  it('Delete asks first, then removes the data source', async () => {
    mocks.list.mockResolvedValue([view('Staging')]);
    await act(async () => { root.render(<Host enabled />); });
    await flush();
    const row = container.querySelector('[data-testid="datasource-row"]')!;
    act(() => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
    act(() => ([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Delete') as HTMLElement).click());
    const alert = document.querySelector('[role="alertdialog"]')!;
    expect(alert.textContent).toContain('Delete “Staging”?');
    expect(alert.textContent).toContain('Its saved password is removed from the Keychain too. This can’t be undone.');
    expect(mocks.remove).not.toHaveBeenCalled();
    await act(async () => { button('Delete')!.click(); });
    await flush();
    expect(mocks.remove).toHaveBeenCalledWith('Staging');
    expect(container.querySelector('[data-testid="datasource-row"]')).toBeNull();
  });

  it('Test Connection runs the test again when that source’s sheet is already open', async () => {
    mocks.list.mockResolvedValue([view('Staging')]);
    await act(async () => { root.render(<Host enabled />); });
    await flush();
    const testFromMenu = async () => {
      const row = container.querySelector('[data-testid="datasource-row"]')!;
      act(() => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
      await act(async () => {
        ([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Test Connection') as HTMLElement).click();
      });
      await flush();
    };
    await testFromMenu();
    expect(mocks.test).toHaveBeenCalledTimes(1);
    await testFromMenu();
    expect(mocks.test).toHaveBeenCalledTimes(2);
  });

  it('showActiveSource (⌘I) opens the active tab’s data source sheet, only on the Database view', async () => {
    mocks.list.mockResolvedValue([view('a'), view('b')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a'), tab('t2', 'b')], ['a', 'b']));
    await mount();
    expect(ui().showActiveSource).toBeNull();
    act(() => ui().surface.showDatabase('t2'));
    expect(ui().showActiveSource).not.toBeNull();
    await act(async () => { ui().showActiveSource!(); });
    await flush();
    expect(document.body.textContent).toContain('Edit data source');
    expect((sheetProps.cur as unknown as { initial?: DataSourceView }).initial?.id).toBe('b');
  });

  it('showActiveSource is null while the beta is off', async () => {
    await mount(false);
    expect(ui().showActiveSource).toBeNull();
  });

  it('closing the active tab moves to the next one; closing the last returns to Sessions', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    expect(ui().surface.surface).toBe('database');
    expect(ui().available).toBe(true);
    const closeActive = async () => {
      const id = ui().surface.activeTabId!;
      await clickEl(container.querySelector(`[role="tablist"] [aria-label="Close ${id}"]`)!);
      expect(mocks.close).toHaveBeenLastCalledWith(id);
    };
    await closeActive();
    expect(ui().surface.surface).toBe('database');
    expect(ui().surface.activeTabId).toBe('t2');
    await closeActive();
    expect(ui().surface.surface).toBe('sessions');
    expect(ui().databaseView).toBeNull();
  });

  it('active tab removed falls back to a neighbour, then to Sessions', async () => {
    mocks.list.mockResolvedValue([view('a'), view('b')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a'), tab('t2', 'b')], ['a', 'b']));
    await mount();
    act(() => ui().surface.showDatabase('t2'));
    // Data source b deleted in another window: its tabs go with it.
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a')], ['a']));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(ui().surface.surface).toBe('database');
    expect(ui().surface.activeTabId).toBe('t1');
    mocks.workspace.mockResolvedValue(ws([], ['a']));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(ui().surface.surface).toBe('sessions');
  });

  const deleteRow = async (name: string) => {
    const row = [...container.querySelectorAll('[data-testid="datasource-row"]')].find((r) => r.textContent?.includes(name))!;
    act(() => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
    await clickEl([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Delete')!);
    await act(async () => { button('Delete')!.click(); });
    await flush();
  };

  it('deleting the active tab’s data source moves to another source’s tab before the workspace reloads', async () => {
    mocks.list.mockResolvedValue([view('a'), view('b')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a'), tab('t2', 'b')], ['a', 'b']));
    await mount();
    act(() => ui().surface.showDatabase('t2'));
    await deleteRow('b');
    expect(mocks.remove).toHaveBeenCalledWith('b');
    // No db:changed yet: the workspace still lists t2.
    expect(ui().surface.surface).toBe('database');
    expect(ui().surface.activeTabId).toBe('t1');
  });

  it('deleting the only data source returns to Sessions', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await deleteRow('a');
    expect(ui().surface.surface).toBe('sessions');
    expect(ui().databaseView).toBeNull();
  });

  it('another window: the source list reloading before the workspace still moves to a neighbour', async () => {
    mocks.list.mockResolvedValue([view('a'), view('b')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a'), tab('t2', 'b')], ['a', 'b']));
    await mount();
    act(() => ui().surface.showDatabase('t2'));
    // b deleted elsewhere: the list already drops it, the workspace read is still stale.
    mocks.list.mockResolvedValue([view('a')]);
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(ui().surface.surface).toBe('database');
    expect(ui().surface.activeTabId).toBe('t1');
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a')], ['a']));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(ui().surface.activeTabId).toBe('t1');
  });

  it('New console… with one data source opens a console and shows the Database surface', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([], ['a']));
    mocks.open.mockResolvedValue(tab('Console 1'));
    await mount();
    expect(ids()).toContain('database:new-console');
    expect(ids()).not.toContain('database:switch');
    await run('database:new-console');
    expect(mocks.open).toHaveBeenCalledWith({ dataSourceId: 'a', kind: 'console' });
    expect(ui().surface.surface).toBe('database');
    expect(ui().surface.activeTabId).toBe('Console 1');
    expect(container.querySelector('[data-testid="console-tab"]')).not.toBeNull();
    expect(ids()).toContain('database:switch');
  });

  it('New Console on a disconnected data source connects first', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.open.mockResolvedValue(tab('Console 1'));
    await mount();
    await menuItem('New Console');
    expect(mocks.connect).toHaveBeenCalledWith('a');
    expect(mocks.connect.mock.invocationCallOrder[0]).toBeLessThan(mocks.open.mock.invocationCallOrder[0]);
    expect(ui().surface.surface).toBe('database');
  });

  it('expanding a disconnected source connects it; a failure shows Retry, which connects again', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.connect.mockRejectedValueOnce(new Error('refused'));
    await mount();
    await clickEl(sourceRow());
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Couldn’t connect');
    await clickEl(button('Retry')!);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(sourceRow().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).not.toContain('Couldn’t connect');
    expect(container.textContent).toContain('New console');
  });

  it('an expanded source that gets disconnected collapses instead of showing Connecting…', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([], ['a']));
    await mount();
    await clickEl(sourceRow());
    expect(sourceRow().getAttribute('aria-expanded')).toBe('true');
    expect(mocks.connect).not.toHaveBeenCalled();
    mocks.workspace.mockResolvedValue(ws([]));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(sourceRow().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Connecting…');
  });

  it('Disconnect disconnects and collapses the source', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([], ['a']));
    await mount();
    await clickEl(sourceRow());
    await menuItem('Disconnect');
    expect(mocks.disconnect).toHaveBeenCalledWith('a');
    expect(sourceRow().getAttribute('aria-expanded')).toBe('false');
  });

  it('after a disconnect the tree stays idle until Connect, then loads a fresh tree', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    expect(mocks.schemas).toHaveBeenCalledTimes(1);
    mocks.workspace.mockResolvedValue(ws([tab('t1')]));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    // Nothing reconnects behind the user's back.
    expect(mocks.schemas).toHaveBeenCalledTimes(1);
    expect(mocks.connect).not.toHaveBeenCalled();
    const surfaceEl = container.querySelector('[data-testid="database-surface"]')!;
    expect(surfaceEl.textContent).toContain('Disconnected');
    await clickEl([...surfaceEl.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Connect')!);
    expect(mocks.connect).toHaveBeenCalledWith('a');
    // The old store was thrown away: the new one loads the schemas again.
    expect(mocks.schemas).toHaveBeenCalledTimes(2);
    expect(surfaceEl.textContent).not.toContain('Disconnected');
  });

  it('a source never connected loads its tree straight away', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')]));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    expect(mocks.schemas).toHaveBeenCalledTimes(1);
  });

  it('shows Loading while the lists load', async () => {
    mocks.list.mockReturnValue(new Promise(() => {}));
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    expect(ui().surface.surface).toBe('database');
    expect(container.querySelector('[data-testid="database-surface"]')!.textContent).toContain('Loading');
  });

  it('a failed data source list shows an error with Retry and Back to Sessions, not Loading', async () => {
    mocks.list.mockRejectedValue(new Error('boom'));
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const el = () => container.querySelector('[data-testid="database-surface"]')!;
    expect(el().textContent).not.toContain('Loading');
    expect(el().textContent).toContain('Error');
    mocks.list.mockResolvedValue([view('a')]);
    const before = mocks.workspace.mock.calls.length;
    await clickEl([...el().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry')!);
    expect(mocks.workspace.mock.calls.length).toBeGreaterThan(before);
    expect(el().querySelector('[data-testid="console-tab"]')).not.toBeNull();
  });

  it('Back to Sessions leaves the error', async () => {
    mocks.list.mockRejectedValue(new Error('boom'));
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    await clickEl([...container.querySelectorAll('[data-testid="database-surface"] button')].find((b) => b.textContent?.trim() === 'Back to Sessions')!);
    expect(ui().surface.surface).toBe('sessions');
  });

  it('a tab whose data source is gone after load falls back to Sessions', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'ghost')]));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    expect(ui().surface.surface).toBe('sessions');
    expect(container.querySelector('[data-testid="database-surface"]')).toBeNull();
  });

  it('focuses the active tab on the way in and gives focus back on the way out', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
    await mount();
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    act(() => ui().surface.showDatabase('t2'));
    await flush();
    expect(document.activeElement?.getAttribute('data-title')).toBe('t2');
    act(() => ui().surface.showSessions());
    await flush();
    expect(document.activeElement).toBe(outside);
  });
  /** A dropped store answers every request with "This tab is closed."; a live one has nothing to load. */
  const disposed = async (store: unknown) => {
    const ack = await (store as RunStore).fetchMore(0);
    return !ack.ok && ack.error === 'This tab is closed.';
  };

  it('hands the console its owner and this window’s id', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1')], ['a']), owners: { t1: 'other' } });
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    expect(shown.get('t1')).toMatchObject({ owner: 'other', windowId: 'main' });
  });

  it('a tab keeps its run store across tab switches; closing it drops the store', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const first = shown.get('t1')!.store;
    act(() => ui().surface.showDatabase('t2'));
    await flush();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    expect(shown.get('t1')!.store).toBe(first);
    expect(await disposed(first)).toBe(false);
    await clickEl(container.querySelector('[role="tablist"] [aria-label="Close t1"]')!);
    expect(await disposed(first)).toBe(true);
  });

  it('a tab closed elsewhere drops its run store', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const store = shown.get('t1')!.store;
    act(() => ui().surface.showDatabase('t2'));
    mocks.workspace.mockResolvedValue(ws([tab('t2')], ['a']));
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(await disposed(store)).toBe(true);
  });

  it('deleting a data source drops its tabs’ run stores', async () => {
    mocks.list.mockResolvedValue([view('a'), view('b')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1', 'a'), tab('t2', 'b')], ['a', 'b']));
    await mount();
    act(() => ui().surface.showDatabase('t2'));
    await flush();
    const store = shown.get('t2')!.store;
    await deleteRow('b');
    expect(await disposed(store)).toBe(true);
  });

  it('Disconnect drops the source’s run stores', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const store = shown.get('t1')!.store;
    await menuItem('Disconnect');
    expect(await disposed(store)).toBe(true);
  });

  it('listens for db:result only while the beta is on, and turning it off disposes the stores', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    expect(socket.listeners('db:result')).toBe(1);
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const store = shown.get('t1')!.store;
    await mount(false);
    expect(socket.listeners('db:result')).toBe(0);
    expect(await disposed(store)).toBe(true);
    await mount(true);
    expect(socket.listeners('db:result')).toBe(1);
  });

  it('agent activity toasts while enabled', async () => {
    await mount();
    act(() => socket.fire('db:agent-activity', { dataSourceName: 'Prod DB', sessionName: 'worker', affectedRows: 3 }));
    expect(mocks.pushToast).toHaveBeenCalledWith('worker changed 3 rows in Prod DB', 'ok');
    act(() => socket.fire('db:agent-activity', { dataSourceName: 'Prod DB', sessionName: 'worker', affectedRows: 1 }));
    expect(mocks.pushToast).toHaveBeenCalledWith('worker changed 1 row in Prod DB', 'ok');
  });

  it('a write that changed no rows (DDL) says it ran, not "changed 0 rows"', async () => {
    await mount();
    act(() => socket.fire('db:agent-activity', { dataSourceName: 'Prod DB', sessionName: 'worker', affectedRows: 0 }));
    expect(mocks.pushToast).toHaveBeenCalledWith('worker ran a write on Prod DB', 'ok');
  });

  it('an approved write that didn’t run warns, with its reason', async () => {
    await mount();
    act(() => socket.fire('db:agent-activity', { dataSourceName: 'Prod DB', sessionName: 'worker', notRun: 'the data source changed while it waited' }));
    expect(mocks.pushToast).toHaveBeenCalledWith('worker’s approved write to Prod DB didn’t run: the data source changed while it waited', 'warn');
  });

  it('no agent activity listener while the beta is off', async () => {
    await mount(false);
    expect(socket.listeners('db:agent-activity')).toBe(0);
    await mount(true);
    expect(socket.listeners('db:agent-activity')).toBe(1);
    await mount(false);
    expect(socket.listeners('db:agent-activity')).toBe(0);
    act(() => socket.fire('db:agent-activity', { dataSourceName: 'Prod DB', sessionName: 'worker', affectedRows: 3 }));
    expect(mocks.pushToast).not.toHaveBeenCalledWith('worker changed 3 rows in Prod DB', 'ok');
  });

  describe('console transactions', () => {
    const open = (seq: number) => ({ open: true, since: 1000, manual: true, seq });

    it('seeds the window’s registry from each workspace load, keeping the higher seq', async () => {
      mocks.workspace.mockResolvedValue({ ...ws([tab('t1')], ['a']), transactions: { t1: open(3) } });
      await mount();
      const r = ui().txRegistry!;
      expect(r.get('t1')).toEqual(open(3));
      act(() => socket.fire('db:tx', { tabId: 't1', state: open(5) }));
      mocks.workspace.mockResolvedValue({ ...ws([tab('t1')], ['a']), transactions: { t1: open(4) } });
      await act(async () => { socket.fire('db:changed'); });
      await flush();
      expect(ui().txRegistry).toBe(r);
      expect(r.get('t1')).toEqual(open(5));
      mocks.workspace.mockResolvedValue({ ...ws([tab('t1')], ['a']), transactions: { t1: { ...open(6), open: false, since: null } } });
      await act(async () => { socket.fire('db:changed'); });
      await flush();
      expect(r.get('t1')).toMatchObject({ open: false, seq: 6 });
    });

    it('has a registry only while the beta is on; off removes its listeners', async () => {
      await mount(false);
      expect(ui().txRegistry).toBeNull();
      expect(socket.listeners('db:tx')).toBe(0);
      await mount(true);
      expect(ui().txRegistry).not.toBeNull();
      expect(socket.listeners('db:tx')).toBe(1);
      expect(socket.listeners('db:tx-lost')).toBe(1);
      await mount(false);
      expect(ui().txRegistry).toBeNull();
      expect(socket.listeners('db:tx')).toBe(0);
      expect(socket.listeners('db:tx-lost')).toBe(0);
    });

    it('hands each console the window’s registry', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      act(() => ui().surface.showDatabase('t1'));
      await flush();
      expect(shown.get('t1')!.transactions).toBe(ui().txRegistry);
    });

    it('the page going away disposes the registry', async () => {
      await mount();
      expect(socket.listeners('db:tx')).toBe(1);
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(socket.listeners('db:tx')).toBe(0);
      expect(socket.listeners('db:tx-lost')).toBe(0);
    });

    it('toasts a lost transaction once, in its owner window', async () => {
      await mount();
      act(() => socket.fire('db:tx-lost', { tabId: 't1', dataSourceName: 'Shop', windowId: null }));
      act(() => socket.fire('db:tx-lost', { tabId: 't1', dataSourceName: 'Shop', windowId: 'w2' }));
      expect(mocks.pushToast.mock.calls.filter(([, tone]) => tone === 'warn'))
        .toEqual([['The transaction on Shop was rolled back because the connection closed.', 'warn']]);
    });

    it('toasts each transaction a crash lost once, from the workspace load that carries them', async () => {
      mocks.workspace.mockResolvedValue({ ...ws([]), lostTransactions: ['Shop', 'Prod'] });
      await mount();
      const warns = () => mocks.pushToast.mock.calls.filter(([, tone]) => tone === 'warn');
      expect(warns()).toEqual([
        ['The transaction on Shop was rolled back because the connection closed.', 'warn'],
        ['The transaction on Prod was rolled back because the connection closed.', 'warn'],
      ]);
      // The server hands them out once; later loads (and re-renders) toast nothing more.
      mocks.workspace.mockResolvedValue(ws([]));
      await act(async () => { socket.fire('db:changed'); });
      await flush();
      await mount();
      expect(warns()).toHaveLength(2);
    });
  });

  it('unmounting removes the db:result listener', async () => {
    await mount();
    expect(socket.listeners('db:result')).toBe(1);
    act(() => root.render(<></>));
    expect(socket.listeners('db:result')).toBe(0);
  });
  describe('pending grid changes', () => {
    const sheet = () => document.querySelector('[role="alertdialog"]');
    const sheetButton = (label: string) => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
    /** Shows the tab and gives result 0 of a run of it `n` added rows. */
    const pend = async (tabId: string, n = 1) => {
      act(() => ui().surface.showDatabase(tabId));
      await flush();
      const edits = shown.get(tabId)!.edits!('r1', 0);
      act(() => { for (let i = 0; i < n; i++) edits.update((p) => addRow(p, `row${i}`)); });
      await flush();
      return edits;
    };

    it('switching DB tabs and back keeps pending changes', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
      await mount();
      const edits = await pend('t1');
      act(() => ui().surface.showDatabase('t2'));
      await flush();
      act(() => ui().surface.showDatabase('t1'));
      await flush();
      expect(shown.get('t1')!.edits!('r1', 0)).toBe(edits);
      expect(edits.getSnapshot().pending.added).toHaveLength(1);
    });

    it('closing a tab with pending changes asks first; Cancel keeps it open', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
      await mount();
      const edits = await pend('t1', 2);
      await clickEl(container.querySelector('[role="tablist"] [aria-label="Close t1"]')!);
      expect(mocks.close).not.toHaveBeenCalled();
      expect(sheet()!.textContent).toContain('Discard 2 changes?');
      expect(sheet()!.textContent).toContain('Closing the tab loses these changes.');
      await clickEl(sheetButton('Cancel'));
      expect(mocks.close).not.toHaveBeenCalled();
      expect(edits.isDisposed()).toBe(false);
      await clickEl(container.querySelector('[role="tablist"] [aria-label="Close t1"]')!);
      await clickEl(sheetButton('Discard changes'));
      expect(mocks.close).toHaveBeenCalledWith('t1');
      expect(edits.isDisposed()).toBe(true);
    });

    it('closing a tab without pending changes closes it at once', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')], ['a']));
      await mount();
      await pend('t1');
      await clickEl(container.querySelector('[role="tablist"] [aria-label="Close t2"]')!);
      expect(sheet()).toBeNull();
      expect(mocks.close).toHaveBeenCalledWith('t2');
    });

    it('Disconnect with pending changes in its tabs asks first', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      const edits = await pend('t1');
      await menuItem('Disconnect');
      expect(mocks.disconnect).not.toHaveBeenCalled();
      expect(sheet()!.textContent).toContain('Discard 1 change?');
      expect(sheet()!.textContent).toContain('Disconnecting loses these changes.');
      await clickEl(sheetButton('Discard changes'));
      expect(mocks.disconnect).toHaveBeenCalledWith('a');
      expect(edits.isDisposed()).toBe(true);
    });

    it('deleting a data source with pending changes says they are lost too', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      await pend('t1', 3);
      act(() => { sourceRow().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
      await clickEl([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Delete')!);
      expect(sheet()!.textContent).toContain('3 unsaved changes in its tabs are lost too.');
    });

    it('turning the beta off asks first while changes are pending', async () => {
      mocks.list.mockResolvedValue([view('a')]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      let answer: boolean | undefined;
      await act(async () => { answer = await ui().confirmDiscardAll(); });
      expect(answer).toBe(true);

      await pend('t1');
      let asked!: Promise<boolean>;
      act(() => { asked = ui().confirmDiscardAll(); });
      expect(sheet()!.textContent).toContain('Turning off the Databases beta loses these changes.');
      await clickEl(sheetButton('Cancel'));
      expect(await asked).toBe(false);
      act(() => { asked = ui().confirmDiscardAll(); });
      await clickEl(sheetButton('Discard changes'));
      expect(await asked).toBe(true);
    });
  });
  describe('a data source save', () => {
    const sheet = () => document.querySelector('[role="alertdialog"]');
    const sheetButton = (label: string) => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
    // The form always sends a TLS mode: a source that has one saved compares equal on a rename.
    const saved = { ...view('a'), options: { tls: 'verify' as const } };
    const field = (label: string) => [...document.querySelectorAll('label')]
      .find((l) => l.querySelector('.eyebrow')?.textContent?.replace('*', '').replace('required', '').trim() === label)!.querySelector('input')!;
    const typeInto = (label: string, value: string) => {
      const el = field(label);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
    };
    async function editWithPending(change: () => void) {
      mocks.list.mockResolvedValue([saved]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      act(() => ui().surface.showDatabase('t1'));
      await flush();
      const edits = shown.get('t1')!.edits!('r1', 0);
      act(() => edits.update((p) => addRow(p, 'x')));
      await flush();
      await menuItem('Edit…');
      change();
      await clickEl(button('Save')!);
      return edits;
    }

    it('that reconnects asks first; Cancel leaves the source unsaved and the sheet open', async () => {
      const edits = await editWithPending(() => typeInto('Host', 'other.local'));
      expect(sheet()!.textContent).toContain('Discard 1 change?');
      expect(sheet()!.textContent).toContain('Saving reconnects, so these changes will be lost.');
      expect(mocks.update).not.toHaveBeenCalled();
      await clickEl(sheetButton('Cancel'));
      expect(mocks.update).not.toHaveBeenCalled();
      expect(edits.isDisposed()).toBe(false);
      expect(document.body.textContent).toContain('Edit data source');
    });

    it('that reconnects, once discarded, saves and drops the source’s runs and edits', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: true }));
      const edits = await editWithPending(() => typeInto('Host', 'other.local'));
      const store = shown.get('t1')!.store;
      await clickEl(sheetButton('Discard changes'));
      expect(mocks.update).toHaveBeenCalledWith('a', expect.objectContaining({ host: 'other.local' }));
      expect(edits.isDisposed()).toBe(true);
      expect(await disposed(store)).toBe(true);
    });

    it('a rename does not ask, and keeps the edits while the server didn’t reconnect', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: false }));
      const edits = await editWithPending(() => typeInto('Name', 'Renamed'));
      expect(sheet()).toBeNull();
      expect(mocks.update).toHaveBeenCalledWith('a', expect.objectContaining({ name: 'Renamed' }));
      expect(edits.isDisposed()).toBe(false);
      expect(edits.getSnapshot().pending.added).toHaveLength(1);
    });

    it('an Agent access change does not ask: it doesn’t reconnect', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: false }));
      const edits = await editWithPending(() => {
        const rw = [...document.querySelectorAll('[role="group"][aria-label="Agent access"] [role="radio"]')]
          .find((b) => b.textContent?.trim() === 'Read and write') as HTMLButtonElement;
        act(() => rw.click());
      });
      expect(sheet()).toBeNull();
      expect(mocks.update).toHaveBeenCalledWith('a', expect.objectContaining({ agentAccess: 'readwrite' }));
      expect(edits.isDisposed()).toBe(false);
    });

    it('the server decides: a save it reconnected for drops the edits even when the copy said no', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: true }));
      const edits = await editWithPending(() => typeInto('Name', 'Renamed'));
      expect(edits.isDisposed()).toBe(true);
      // Nobody was asked, so the loss is said.
      expect(mocks.pushToast).toHaveBeenCalledWith('1 unsaved change was discarded because the connection changed.', 'warn');
    });

    it('an unpredicted reconnect counts every change it discarded', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: true }));
      mocks.list.mockResolvedValue([saved]);
      mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
      await mount();
      act(() => ui().surface.showDatabase('t1'));
      await flush();
      const edits = shown.get('t1')!.edits!('r1', 0);
      act(() => edits.update((p) => addRow(addRow(p, 'x'), 'y')));
      await flush();
      await menuItem('Edit…');
      typeInto('Name', 'Renamed');
      await clickEl(button('Save')!);
      expect(mocks.pushToast).toHaveBeenCalledWith('2 unsaved changes were discarded because the connection changed.', 'warn');
    });

    it('no toast when the reconnect was asked about first', async () => {
      mocks.update.mockImplementation(async (id: string, input: object) => ({ ...saved, ...input, id, reconnected: true }));
      await editWithPending(() => typeInto('Host', 'other.local'));
      await clickEl(sheetButton('Discard changes'));
      expect(mocks.pushToast).not.toHaveBeenCalledWith(expect.stringContaining('discarded'), 'warn');
    });
  });

  it('the delete question starts on Cancel while changes would be lost', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    act(() => shown.get('t1')!.edits!('r1', 0).update((p) => addRow(p, 'x')));
    await flush();
    act(() => { sourceRow().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 1, clientY: 1 })); });
    await clickEl([...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === 'Delete')!);
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
  });
});

describe('closing a console with an open transaction', () => {
  const openTx = (seq = 1) => ({ open: true, since: 1000, manual: true, seq });
  const closedTx = (seq: number) => ({ open: false, since: null, manual: true, seq });
  const shop = (color: DataSourceView['color'] = 'none'): DataSourceView => ({ ...view('a'), name: 'Shop', color });
  const sheet = () => document.querySelector('[role="alertdialog"]');
  const sheetButton = (label: string) =>
    [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  type EndAck = (a: import('@argus/shared').DbTxAck) => void;
  const ends = () => socket.emit.mock.calls.filter(([ev]) => ev === 'db:tx-end') as unknown as [string, object, EndAck][];
  const closeX = (tabId: string) => container.querySelector(`[role="tablist"] [aria-label="Close ${tabId}"]`)!;

  /** t1 (a console) shows, with `t1Tx` as its transaction state. */
  const setup = async (t1Tx: object = openTx(), ds = shop()) => {
    mocks.list.mockResolvedValue([ds]);
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1'), tab('t2')], ['a']), transactions: { t1: t1Tx } });
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
  };
  const answer = async (ack: import('@argus/shared').DbTxAck, i = 0) => {
    await act(async () => { ends()[i][2](ack); });
    await flush();
  };

  it('a console without an open transaction closes at once', async () => {
    await setup(closedTx(2));
    await clickEl(closeX('t1'));
    expect(sheet()).toBeNull();
    expect(ends()).toHaveLength(0);
    expect(mocks.close).toHaveBeenCalledWith('t1');
  });

  it('an open transaction asks first, naming the tab and the data source; focus starts on Cancel', async () => {
    await setup();
    await clickEl(closeX('t1'));
    expect(mocks.close).not.toHaveBeenCalled();
    expect(sheet()!.getAttribute('aria-label')).toBe('Close “t1”?');
    expect(sheet()!.textContent).toContain('A transaction on Shop is still open. Commit it or roll it back to close the console.');
    expect(sheetButton('Commit and close')).toBeDefined();
    expect(sheetButton('Roll back and close')).toBeDefined();
    expect(sheetButton('Commit and close').style.background).toBe('var(--accent)');
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
  });

  it('on a prod-colored source, Commit and close is destructive', async () => {
    await setup(openTx(), shop('prod'));
    await clickEl(closeX('t1'));
    expect(sheetButton('Commit and close').style.background).toBe('var(--danger)');
  });

  it('Commit and close commits (the sheet is the prod confirmation), then closes on an ok answer', async () => {
    await setup(openTx(), shop('prod'));
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Commit and close'));
    expect(ends()).toHaveLength(1);
    expect(ends()[0][1]).toEqual({ tabId: 't1', windowId: 'main', action: 'commit', confirmed: true, since: 1000 });
    expect(mocks.close).not.toHaveBeenCalled();
    await answer({ ok: true, state: closedTx(2) });
    expect(mocks.close).toHaveBeenCalledWith('t1');
    expect(sheet()).toBeNull();
  });

  it('Roll back and close rolls back, then closes on an ok answer', async () => {
    await setup();
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Roll back and close'));
    expect(ends()).toHaveLength(1);
    expect(ends()[0][1]).toEqual({ tabId: 't1', windowId: 'main', action: 'rollback', since: 1000 });
    // Still asking while the answer is out.
    expect(sheet()).not.toBeNull();
    expect(mocks.close).not.toHaveBeenCalled();
    await answer({ ok: true, state: closedTx(2) });
    expect(mocks.close).toHaveBeenCalledWith('t1');
    expect(sheet()).toBeNull();
  });

  it('Cancel ends nothing and keeps the tab', async () => {
    await setup();
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Cancel'));
    expect(sheet()).toBeNull();
    expect(ends()).toHaveLength(0);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('a failed answer toasts and keeps the tab', async () => {
    await setup();
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Commit and close'));
    await answer({ ok: false, error: 'Lock wait timeout exceeded' });
    expect(mocks.close).not.toHaveBeenCalled();
    expect(sheet()).toBeNull();
    expect(mocks.pushToast.mock.calls.find(([m]) => String(m).includes('Couldn’t commit the transaction'))?.[1]).toBe('danger');
  });

  it('a failed roll back toasts and keeps the tab, even once the transaction is gone', async () => {
    await setup();
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Roll back and close'));
    act(() => socket.fire('db:tx', { tabId: 't1', state: closedTx(5) }));
    await answer({ ok: false, error: 'The connection closed.' });
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.pushToast.mock.calls.find(([m]) => String(m).includes('Couldn’t roll back the transaction'))?.[1]).toBe('danger');
  });

  it('sends one end only: the buttons wait for the answer', async () => {
    await setup();
    await clickEl(closeX('t1'));
    const commit = sheetButton('Commit and close');
    await clickEl(commit);
    expect(sheetButton('Cancel').disabled).toBe(true);
    expect(sheetButton('Roll back and close').disabled).toBe(true);
    expect(commit.disabled).toBe(true);
    // A click that lands anyway (and Escape) changes nothing.
    await act(async () => { sheetButton('Roll back and close').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await flush();
    expect(ends()).toHaveLength(1);
    expect(sheet()).not.toBeNull();
    await answer({ ok: true, state: closedTx(2) });
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it('while Roll back is in flight, Commit and close keeps its label; Roll back shows it is working', async () => {
    await setup(openTx(), shop('prod'));
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Roll back and close'));
    expect(sheetButton('Commit and close').disabled).toBe(true);
    expect(sheetButton('Working…').getAttribute('aria-busy')).toBe('true');
    expect(sheetButton('Cancel').disabled).toBe(true);
    await answer({ ok: true, state: closedTx(2) });
    expect(mocks.close).toHaveBeenCalledWith('t1');
  });

  it('a click that lands after the transaction changed (before the sheet could go) sends nothing', async () => {
    await setup();
    await clickEl(closeX('t1'));
    const commit = sheetButton('Commit and close');
    // The new state and the click in one act: the click's handler runs before the re-render.
    await act(async () => {
      socket.fire('db:tx', { tabId: 't1', state: { ...openTx(4), since: 2000 } });
      commit.click();
    });
    await flush();
    expect(ends()).toHaveLength(0);
    expect(sheet()).toBeNull();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('the server’s “transaction changed” answer toasts and keeps the tab', async () => {
    await setup();
    await clickEl(closeX('t1'));
    await clickEl(sheetButton('Commit and close'));
    await answer({ ok: false, error: 'The transaction changed, so nothing was done.' });
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.pushToast.mock.calls.find(([m]) => String(m).includes('The transaction changed, so nothing was done.'))?.[1]).toBe('danger');
  });

  it('a transaction that ends some other way while asking (toolbar Commit, lost) closes the sheet and the tab', async () => {
    await setup();
    await clickEl(closeX('t1'));
    act(() => socket.fire('db:tx', { tabId: 't1', state: closedTx(3) }));
    await flush();
    expect(sheet()).toBeNull();
    expect(ends()).toHaveLength(0);
    expect(mocks.close).toHaveBeenCalledWith('t1');
  });

  it('a new transaction in the same tab while asking is not the one asked about: the sheet goes, the tab stays', async () => {
    await setup();
    await clickEl(closeX('t1'));
    act(() => socket.fire('db:tx', { tabId: 't1', state: { ...openTx(4), since: 2000 } }));
    await flush();
    expect(sheet()).toBeNull();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('a tab closed elsewhere while asking drops the sheet without closing it again', async () => {
    await setup();
    await clickEl(closeX('t1'));
    mocks.workspace.mockResolvedValue({ ...ws([tab('t2')], ['a']), transactions: {} });
    await act(async () => { socket.fire('db:changed'); });
    await flush();
    expect(sheet()).toBeNull();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('pending grid changes ask first, then the transaction', async () => {
    await setup();
    const edits = shown.get('t1')!.edits!('r1', 0);
    act(() => edits.update((p) => addRow(p, 'x')));
    await flush();
    await clickEl(closeX('t1'));
    expect(sheet()!.textContent).toContain('Discard 1 change?');
    await clickEl(sheetButton('Discard changes'));
    expect(mocks.close).not.toHaveBeenCalled();
    expect(sheet()!.getAttribute('aria-label')).toBe('Close “t1”?');
    await clickEl(sheetButton('Roll back and close'));
    await answer({ ok: true, state: closedTx(2) });
    expect(mocks.close).toHaveBeenCalledWith('t1');
  });
});

describe('I3: turning the beta off with open transactions', () => {
  const openTx = (seq = 1) => ({ open: true, since: 1000, manual: true, seq });
  const sheet = () => document.querySelector('[role="alertdialog"]');
  const sheetButton = (label: string) =>
    [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

  it('asks how many open transactions are rolled back; Cancel keeps the beta on', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1'), tab('t2'), tab('t3')], ['a']), transactions: { t1: openTx(), t2: openTx(), t3: { ...openTx(), open: false, since: null } } });
    await mount();
    let asked!: Promise<boolean>;
    act(() => { asked = ui().confirmDiscardAll(); });
    expect(sheet()!.textContent).toContain('Turning off the Databases beta rolls back 2 open transactions.');
    expect(sheetButton('Roll back and turn off').style.background).toBe('var(--danger)');
    await clickEl(sheetButton('Cancel'));
    expect(await asked).toBe(false);
    act(() => { asked = ui().confirmDiscardAll(); });
    await clickEl(sheetButton('Roll back and turn off'));
    expect(await asked).toBe(true);
  });

  it('one sheet for both: open transactions and pending grid changes', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1')], ['a']), transactions: { t1: openTx() } });
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    const edits = shown.get('t1')!.edits!('r1', 0);
    act(() => { edits.update((p) => addRow(p, 'row0')); edits.update((p) => addRow(p, 'row1')); });
    await flush();
    let asked!: Promise<boolean>;
    act(() => { asked = ui().confirmDiscardAll(); });
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(sheet()!.textContent).toContain('Turning off the Databases beta rolls back 1 open transaction and loses 2 unsaved changes.');
    await clickEl(sheetButton('Roll back and turn off'));
    expect(await asked).toBe(true);
  });

  it('nothing open and nothing pending: no question', async () => {
    mocks.list.mockResolvedValue([view('a')]);
    mocks.workspace.mockResolvedValue(ws([tab('t1')], ['a']));
    await mount();
    let answer: boolean | undefined;
    await act(async () => { answer = await ui().confirmDiscardAll(); });
    expect(answer).toBe(true);
    expect(sheet()).toBeNull();
  });
});

describe('Minor 3: closing a console with an open transaction from a window that does not own it', () => {
  const openTx = { open: true, since: 1000, manual: true, seq: 1 };
  const sheet = () => document.querySelector('[role="alertdialog"]');
  const sheetButtons = () => [...document.querySelectorAll('[role="alertdialog"] button')].map((b) => b.textContent?.trim());

  it('says to commit or roll back from the owning window; only OK, nothing is sent', async () => {
    mocks.list.mockResolvedValue([{ ...view('a'), name: 'Shop' }]);
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1'), tab('t2')], ['a']), owners: { t1: 'w2' }, transactions: { t1: openTx } });
    await mount();
    act(() => ui().surface.showDatabase('t1'));
    await flush();
    await clickEl(container.querySelector('[role="tablist"] [aria-label="Close t1"]')!);
    expect(sheet()!.textContent).toContain('Commit or roll back from the window that has this console.');
    expect(sheetButtons()).toEqual(['OK']);
    await clickEl([...document.querySelectorAll('[role="alertdialog"] button')][0]);
    expect(sheet()).toBeNull();
    expect(socket.emit.mock.calls.filter(([ev]) => ev === 'db:tx-end')).toHaveLength(0);
    expect(mocks.close).not.toHaveBeenCalled();
  });
});
