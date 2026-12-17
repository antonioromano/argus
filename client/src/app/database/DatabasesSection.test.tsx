import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbConnectionState, DbTab } from '@argus/shared';
import { DatabasesSection } from './DatabasesSection.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view = (id: string, over: Partial<DataSourceView> = {}): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: false, hasSshPassphrase: false, ...over,
});

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

const tab = (id: string, dataSourceId: string, over: Partial<DbTab> = {}): DbTab => ({
  id, dataSourceId, kind: 'table', title: id, createdAt: 1, ...over,
});
const conn = (dataSourceId: string): DbConnectionState => ({ dataSourceId, serverVersion: '8.0.36' });

interface Extra {
  connections?: DbConnectionState[];
  tabs?: DbTab[];
  activeTabId?: string | null;
  expanded?: string[];
  connectErrors?: Record<string, unknown>;
  pending?: string[];
}

function render(dataSources: DataSourceView[], extra: Extra = {}) {
  const h = {
    onNew: vi.fn(), onEdit: vi.fn(), onTest: vi.fn(), onDelete: vi.fn(),
    onToggleExpand: vi.fn(), onOpenTab: vi.fn(), onCloseTab: vi.fn(), onNewConsole: vi.fn(), onDisconnect: vi.fn(),
  };
  act(() => root.render(
    <DatabasesSection
      dataSources={dataSources}
      connections={extra.connections ?? []}
      tabs={extra.tabs ?? []}
      activeTabId={extra.activeTabId ?? null}
      expanded={new Set(extra.expanded ?? [])}
      connectErrors={extra.connectErrors ?? {}}
      pendingTabIds={new Set(extra.pending ?? [])}
      {...h}
    />,
  ));
  return h;
}
const tabRows = () => [...container.querySelectorAll('[data-testid="db-tab-row"]')] as HTMLElement[];
const openMenu = () => act(() => {
  rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
});
const menuLabels = () => [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent?.trim());
const menuItem = (label: string) =>
  [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent?.trim() === label) as HTMLElement;
const rows = () => [...container.querySelectorAll('[data-testid="datasource-row"]')] as HTMLElement[];
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined;

describe('DatabasesSection', () => {
  it('lists data sources with an engine badge and their names', () => {
    render([view('Staging'), view('Local')]);
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Staging'), expect.stringContaining('Local')]);
    expect(rows()[0].textContent).toContain('My');
    expect(container.textContent).toContain('Databases');
  });

  it('tags only prod-colored sources with PROD', () => {
    render([view('Live', { color: 'prod' }), view('QA', { color: 'test' }), view('Dev')]);
    const tagged = rows().map((r) => r.textContent?.includes('PROD'));
    expect(tagged).toEqual([true, false, false]);
    expect(rows()[0].getAttribute('data-prod')).toBe('true');
  });

  it('shows an empty state whose link starts a new data source', () => {
    const h = render([]);
    expect(container.textContent).toContain('No data sources yet');
    act(() => button('New data source…')!.click());
    expect(h.onNew).toHaveBeenCalledTimes(1);
  });

  it('the ＋ button starts a new data source', () => {
    const h = render([view('a')]);
    act(() => button('New data source')!.click());
    expect(h.onNew).toHaveBeenCalledTimes(1);
  });

  it('clicking a row toggles its expansion', () => {
    const a = view('a');
    const h = render([a]);
    expect(rows()[0].getAttribute('aria-expanded')).toBe('false');
    act(() => rows()[0].click());
    expect(h.onToggleExpand).toHaveBeenCalledWith(a);
    expect(h.onEdit).not.toHaveBeenCalled();
  });

  it('an expanded source lists only its own tabs, then New console', () => {
    const a = view('a'); const b = view('b');
    const h = render([a, b], {
      connections: [conn('a')],
      expanded: ['a'],
      tabs: [tab('users', 'a'), tab('Console 1', 'a', { kind: 'console' }), tab('orders', 'b')],
    });
    expect(rows()[0].getAttribute('aria-expanded')).toBe('true');
    expect(tabRows().map((r) => r.textContent)).toEqual(['users', 'Console 1']);
    act(() => button('New console')!.click());
    expect(h.onNewConsole).toHaveBeenCalledWith(a);
  });

  it('clicking a tab row opens it; its × closes it without opening', () => {
    const users = tab('users', 'a');
    const h = render([view('a')], { connections: [conn('a')], expanded: ['a'], tabs: [users] });
    act(() => tabRows()[0].click());
    expect(h.onOpenTab).toHaveBeenCalledWith(users);
    h.onOpenTab.mockClear();
    act(() => button('Close users')!.click());
    expect(h.onCloseTab).toHaveBeenCalledWith(users);
    expect(h.onOpenTab).not.toHaveBeenCalled();
  });

  it('highlights only the active tab', () => {
    render([view('a')], {
      connections: [conn('a')], expanded: ['a'], tabs: [tab('t1', 'a'), tab('t2', 'a')], activeTabId: 't2',
    });
    expect(tabRows().map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true']);
  });

  it('a tab row shows the unsaved-changes dot only when its id is in pendingTabIds; the slot is always laid out', () => {
    render([view('a')], {
      connections: [conn('a')], expanded: ['a'], tabs: [tab('t1', 'a'), tab('t2', 'a'), tab('t3', 'a')], pending: ['t2', 'other'],
    });
    expect(tabRows().map((r) => !!r.querySelector('[aria-label="Unsaved changes"]'))).toEqual([false, true, false]);
    expect(tabRows().every((r) => r.querySelector('.argus-db-tab-dot'))).toBe(true);
    // A data source row never gets one.
    expect(rows()[0].querySelector('.argus-db-tab-dot')).toBeNull();
  });

  it('the dot has data-connected only for connected sources', () => {
    render([view('a'), view('b')], { connections: [conn('b')] });
    const dots = rows().map((r) => r.querySelector('.argus-db-dot')!.getAttribute('data-connected'));
    expect(dots).toEqual([null, 'true']);
  });

  it('an expanded source that is not connected yet shows Connecting…', () => {
    render([view('a')], { expanded: ['a'] });
    expect(container.textContent).toContain('Connecting…');
    expect(tabRows()).toEqual([]);
  });

  it('connect failure shows retry', () => {
    const a = view('a');
    const h = render([a], { expanded: ['a'], connectErrors: { a: new Error('ECONNREFUSED 10.0.0.1:3306') } });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t connect');
    expect(container.textContent).not.toContain('Connecting…');
    act(() => button('Retry')!.click());
    expect(h.onToggleExpand).toHaveBeenCalledWith(a);
  });

  it('the row menu offers Edit…, Test Connection, New Console and Delete', () => {
    const a = view('a');
    const h = render([a]);
    openMenu();
    expect(menuLabels()).toEqual(['Edit…', 'Test Connection', 'New Console', 'Delete']);
    act(() => menuItem('Edit…').click());
    expect(h.onEdit).toHaveBeenCalledWith(a);
    openMenu();
    act(() => menuItem('Test Connection').click());
    expect(h.onTest).toHaveBeenCalledWith(a);
    openMenu();
    act(() => menuItem('New Console').click());
    expect(h.onNewConsole).toHaveBeenCalledWith(a);
    openMenu();
    act(() => menuItem('Delete').click());
    expect(h.onDelete).toHaveBeenCalledWith(a);
  });

  it('the row menu adds Disconnect only while connected', () => {
    const a = view('a');
    const h = render([a], { connections: [conn('a')] });
    openMenu();
    expect(menuLabels()).toEqual(['Edit…', 'Test Connection', 'New Console', 'Disconnect', 'Delete']);
    act(() => menuItem('Disconnect').click());
    expect(h.onDisconnect).toHaveBeenCalledWith(a);
  });
});
