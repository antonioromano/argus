import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { DatabaseSurface } from './DatabaseSurface.js';
import { EditStore } from './editStore.js';
import { RunStore } from './runStore.js';
import { SchemaTreeStore } from './schemaTreeStore.js';

/** The console mock counts its mounts: a remount would be a new Monaco editor. */
const consoleMounts = vi.hoisted(() => new Map<string, number>());
vi.mock('./ConsoleTab.js', async () => {
  const { useEffect } = await import('react');
  return {
    ConsoleTab: (p: { tab: { id: string }; owner?: string; windowId: string; visible?: boolean }) => {
      useEffect(() => { consoleMounts.set(p.tab.id, (consoleMounts.get(p.tab.id) ?? 0) + 1); }, [p.tab.id]);
      return <div data-testid="console-tab" data-tab={p.tab.id} data-owner={p.owner} data-window={p.windowId} data-visible={String(p.visible)} />;
    },
  };
});
vi.mock('./TableTab.js', () => ({
  TableTab: (p: { tab: { id: string }; paused?: boolean }) => (
    <div data-testid="table-tab" data-tab={p.tab.id} data-paused={p.paused ? 'true' : undefined} />
  ),
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const ds = (id: string, over: Partial<DataSourceView> = {}): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'db.example', port: 3306, user: 'app', color: 'none', readOnly: false,
  hasPassword: true, hasSshPassphrase: false, ...over,
});
const tab = (id: string, over: Partial<DbTab> = {}): DbTab => ({
  id, dataSourceId: 'local', kind: 'console', title: id, createdAt: 1, ...over,
});

const runStore = () => new RunStore({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() } as never, 't', 'w1');
const store = () => new SchemaTreeStore({
  schemas: vi.fn(async () => ({ items: [], offset: 0, hasMore: false })),
  objects: vi.fn(async () => ({ items: [], offset: 0, hasMore: false })),
  table: vi.fn(async () => ({ columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' })),
});

const stores = new Map<string, RunStore>();
const storeFor = (id: string) => { if (!stores.has(id)) stores.set(id, runStore()); return stores.get(id)!; };

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  consoleMounts.clear();
  stores.clear();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

const sources = [ds('local'), ds('prod', { color: 'prod', options: { tls: 'encrypt' } })];
const tabs = [
  tab('Console 1'),
  tab('users', { kind: 'table', schema: 'app', table: 'users' }),
  tab('orders', { dataSourceId: 'prod', kind: 'table', schema: 'shop', table: 'orders' }),
];

async function render(activeId: string, connection?: DbConnectionState, list: DbTab[] = tabs, pending: string[] = [], srcs: DataSourceView[] = sources) {
  const h = { onSelectTab: vi.fn(), onCloseTab: vi.fn(), onOpenTable: vi.fn(), onNewConsole: vi.fn() };
  const active = list.find((t) => t.id === activeId)!;
  await act(async () => {
    root.render(
      <DatabaseSurface
        tabs={list}
        dataSources={srcs}
        activeTab={active}
        pendingTabIds={new Set(pending)}
        dataSource={srcs.find((s) => s.id === active.dataSourceId)!}
        connection={connection}
        treeStore={store()}
        storeFor={storeFor}
        editsFor={() => new EditStore()}
        owners={{ 'Console 1': 'w2' }}
        windowId="w1"
        {...h}
      />,
    );
  });
  return h;
}
const stripTabs = () => [...container.querySelectorAll('[role="tablist"] [role="tab"]')] as HTMLElement[];

describe('DatabaseSurface', () => {
  it('the strip lists every open tab, with the active one selected', async () => {
    await render('users');
    expect(stripTabs().map((t) => t.getAttribute('data-title'))).toEqual(['Console 1', 'users', 'orders']);
    expect(stripTabs().map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(stripTabs()[2].textContent).toContain('prod');
  });

  it('the strip marks the tabs with unsaved changes', async () => {
    await render('users', undefined, tabs, ['orders']);
    expect(stripTabs().map((t) => !!t.querySelector('[aria-label="Unsaved changes"]'))).toEqual([false, false, true]);
  });

  it('a tab click selects it', async () => {
    const h = await render('users');
    act(() => stripTabs()[0].click());
    expect(h.onSelectTab).toHaveBeenCalledWith(tabs[0]);
  });

  it('marks prod tabs and a prod header with data-prod', async () => {
    await render('orders');
    expect(stripTabs().map((t) => t.hasAttribute('data-prod'))).toEqual([false, false, true]);
    const header = container.querySelector('[data-testid="db-breadcrumb"]')!;
    expect(header.hasAttribute('data-prod')).toBe(true);
    expect(header.textContent).toContain('PROD');
    expect(header.textContent).toContain('prod › shop › orders');
  });

  it('× closes the tab', async () => {
    const h = await render('users');
    const close = container.querySelector('[aria-label="Close orders"]') as HTMLButtonElement;
    act(() => close.click());
    expect(h.onCloseTab).toHaveBeenCalledWith(tabs[2]);
    expect(h.onSelectTab).not.toHaveBeenCalled();
  });

  it('a console tab shows the console, with its owner and this window', async () => {
    await render('Console 1');
    const el = container.querySelector('[data-testid="console-tab"]')!;
    expect(el.getAttribute('data-tab')).toBe('Console 1');
    expect(el.getAttribute('data-owner')).toBe('w2');
    expect(el.getAttribute('data-window')).toBe('w1');
    expect(container.querySelector('[data-testid="table-tab"]')).toBeNull();
    expect(container.textContent).not.toContain('Consoles aren’t here yet');
    expect(container.querySelector('[data-testid="db-breadcrumb"]')!.textContent).toContain('local › Console 1');
    expect(container.querySelector('[data-testid="db-breadcrumb"]')!.hasAttribute('data-prod')).toBe(false);
  });

  it('a visited console stays mounted, hidden and inert, while another tab shows', async () => {
    const list = [...tabs, tab('Console 2')];
    await render('Console 1', undefined, list);
    const first = container.querySelector('[data-tab="Console 1"]');
    await render('users', undefined, list);
    await render('Console 2', undefined, list);
    await render('Console 1', undefined, list);
    // The same element, mounted once: Monaco keeps its undo, cursor and scroll.
    expect(container.querySelector('[data-tab="Console 1"]')).toBe(first);
    expect(consoleMounts.get('Console 1')).toBe(1);
    expect(consoleMounts.get('Console 2')).toBe(1);
    const slots = [...container.querySelectorAll<HTMLElement>('[data-testid="db-console-slot"]')];
    expect(slots).toHaveLength(2);
    const [one, two] = slots;
    expect(one.hasAttribute('data-hidden')).toBe(false);
    expect(one.hasAttribute('inert')).toBe(false);
    expect(two.hasAttribute('data-hidden')).toBe(true);
    expect(two.hasAttribute('inert')).toBe(true);
    expect(container.querySelector('[data-tab="Console 1"]')!.getAttribute('data-visible')).toBe('true');
    expect(container.querySelector('[data-tab="Console 2"]')!.getAttribute('data-visible')).toBe('false');
    // Each body gets its own store and owner.
    expect(stores.has('Console 2')).toBe(true);
  });

  it('a table tab hides every console; closing a console frees its body', async () => {
    const list = [...tabs, tab('Console 2')];
    await render('Console 2', undefined, list);
    await render('users', undefined, list);
    expect(container.querySelector('[data-testid="table-tab"]')).not.toBeNull();
    expect(container.querySelector('[data-tab="Console 2"]')!.getAttribute('data-visible')).toBe('false');
    await render('users', undefined, list.filter((t) => t.id !== 'Console 2'));
    expect(container.querySelector('[data-tab="Console 2"]')).toBeNull();
    // Opened again later, it mounts afresh.
    await render('Console 2', undefined, list);
    expect(consoleMounts.get('Console 2')).toBe(2);
  });

  it('a table tab shows the table tab', async () => {
    await render('users');
    expect(container.querySelector('[data-testid="table-tab"]')!.getAttribute('data-tab')).toBe('users');
    expect(container.querySelector('[data-testid="table-tab"]')!.hasAttribute('data-paused')).toBe(false);
    expect(container.querySelector('[data-testid="console-tab"]')).toBeNull();
    expect(container.textContent).not.toContain('Table data isn’t here yet');
  });

  it('the breadcrumb skips empty segments', async () => {
    tabs.push(tab('loose', { kind: 'table', table: 'loose' }));
    try {
      await render('loose');
      const crumbs = container.querySelector('[data-testid="db-breadcrumb"]')!.textContent!;
      expect(crumbs).toContain('local › loose');
      expect(crumbs).not.toContain('›  ›');
    } finally { tabs.pop(); }
  });

  it('the tab strip is one tab stop: arrows, Home and End move focus', async () => {
    await render('users');
    expect(stripTabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(container.querySelector('[role="tab"] button')).toBeNull();
    expect((container.querySelector('[aria-label="Close users"]') as HTMLElement).tabIndex).toBe(-1);
    const key = (k: string) => act(() => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    });
    act(() => stripTabs()[1].focus());
    key('ArrowRight');
    expect(document.activeElement).toBe(stripTabs()[2]);
    key('ArrowRight');
    expect(document.activeElement).toBe(stripTabs()[0]);
    key('ArrowLeft');
    expect(document.activeElement).toBe(stripTabs()[2]);
    key('Home');
    expect(document.activeElement).toBe(stripTabs()[0]);
    key('End');
    expect(document.activeElement).toBe(stripTabs()[2]);
  });

  it('Delete on a focused tab closes it', async () => {
    const h = await render('users');
    act(() => stripTabs()[0].focus());
    act(() => { stripTabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })); });
    expect(h.onCloseTab).toHaveBeenCalledWith(tabs[0]);
  });

  it('shows Disconnected with Connect instead of the tree while idle', async () => {
    const onConnect = vi.fn();
    const active = tabs[1];
    await act(async () => {
      root.render(
        <DatabaseSurface
          tabs={tabs} dataSources={sources} activeTab={active} pendingTabIds={new Set()} dataSource={sources[0]} treeStore={store()}
          storeFor={storeFor} editsFor={() => new EditStore()} owners={{}} windowId="w1"
          tree={{ state: 'idle', onConnect }}
          onSelectTab={vi.fn()} onCloseTab={vi.fn()} onOpenTable={vi.fn()} onNewConsole={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[aria-label="local schemas"]')).toBeNull();
    expect(container.textContent).toContain('Disconnected');
    // The table tab of a disconnected source doesn't run its query behind the user's back.
    expect(container.querySelector('[data-testid="table-tab"]')!.getAttribute('data-paused')).toBe('true');
    act(() => ([...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Connect') as HTMLButtonElement).click());
    expect(onConnect).toHaveBeenCalled();
  });

  it('the footer shows the server version once connected', async () => {
    await render('users', { dataSourceId: 'local', serverVersion: '8.0.36' });
    const footer = container.querySelector('[data-testid="db-status"]')!;
    expect(footer.textContent).toContain('app@db.example:3306');
    expect(footer.textContent).toContain('MySQL 8.0.36');
    expect(footer.textContent).toContain('TLS verify');
  });

  it('status row shows the SSH hop', async () => {
    const viaSsh = [ds('local', { host: 'db', ssh: { host: 'bastion', port: 22, user: 'jump', keySource: 'file', keyPath: '/k' } }), sources[1]];
    await render('users', undefined, tabs, [], viaSsh);
    const footer = container.querySelector('[data-testid="db-status"]')!;
    expect(footer.textContent).toContain('SSH jump@bastion:22 → app@db:3306 · ');
  });

  it('the footer leaves the version blank until connected', async () => {
    await render('orders');
    const footer = container.querySelector('[data-testid="db-status"]')!;
    expect(footer.textContent).not.toContain('MySQL 8');
    expect(footer.textContent).toContain('TLS encrypt');
  });

  it('renders the schema tree of the active tab’s data source', async () => {
    await render('users');
    expect(container.querySelector('[aria-label="local schemas"]')).not.toBeNull();
  });
});
