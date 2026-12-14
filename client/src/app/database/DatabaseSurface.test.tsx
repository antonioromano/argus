import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { DatabaseSurface } from './DatabaseSurface.js';
import { SchemaTreeStore } from './schemaTreeStore.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const ds = (id: string, over: Partial<DataSourceView> = {}): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'db.example', port: 3306, user: 'app', color: 'none', readOnly: false,
  hasPassword: true, hasSshPassphrase: false, ...over,
});
const tab = (id: string, over: Partial<DbTab> = {}): DbTab => ({
  id, dataSourceId: 'local', kind: 'console', title: id, createdAt: 1, ...over,
});

const store = () => new SchemaTreeStore({
  schemas: vi.fn(async () => ({ items: [], offset: 0, hasMore: false })),
  objects: vi.fn(async () => ({ items: [], offset: 0, hasMore: false })),
  table: vi.fn(async () => ({ columns: [], indexes: [], foreignKeys: [] })),
});

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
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

async function render(activeId: string, connection?: DbConnectionState) {
  const h = { onSelectTab: vi.fn(), onCloseTab: vi.fn(), onOpenTable: vi.fn(), onNewConsole: vi.fn() };
  const active = tabs.find((t) => t.id === activeId)!;
  await act(async () => {
    root.render(
      <DatabaseSurface
        tabs={tabs}
        dataSources={sources}
        activeTab={active}
        dataSource={sources.find((s) => s.id === active.dataSourceId)!}
        connection={connection}
        treeStore={store()}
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

  it('a console tab shows the console placeholder and its breadcrumb', async () => {
    await render('Console 1');
    expect(container.textContent).toContain('Consoles aren’t here yet');
    expect(container.textContent).toContain('Running SQL arrives in a later Databases beta update.');
    expect(container.querySelector('[data-testid="db-breadcrumb"]')!.textContent).toContain('local › Console 1');
    expect(container.querySelector('[data-testid="db-breadcrumb"]')!.hasAttribute('data-prod')).toBe(false);
  });

  it('a table tab shows the table placeholder', async () => {
    await render('users');
    expect(container.textContent).toContain('Table data isn’t here yet');
    expect(container.textContent).toContain('Rows and editing arrive in a later Databases beta update.');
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
          tabs={tabs} dataSources={sources} activeTab={active} dataSource={sources[0]} treeStore={store()}
          tree={{ state: 'idle', onConnect }}
          onSelectTab={vi.fn()} onCloseTab={vi.fn()} onOpenTable={vi.fn()} onNewConsole={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[aria-label="local schemas"]')).toBeNull();
    expect(container.textContent).toContain('Disconnected');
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
