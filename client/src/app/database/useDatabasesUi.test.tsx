import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView } from '@argus/shared';
import { contributedCommands } from '../../commands/registry.js';
import { useDatabasesUi } from './useDatabasesUi.js';

const mocks = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn(), test: vi.fn() }));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: { listDataSources: mocks.list, deleteDataSource: mocks.remove, testDataSourceInput: mocks.test },
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view = (id: string): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: true, hasSshPassphrase: false,
});

const socket = { on: () => {}, off: () => {} };
function Host({ enabled }: { enabled: boolean }) {
  const { section, overlays } = useDatabasesUi(enabled, socket as never);
  return <>{section}{overlays}</>;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.remove.mockReset().mockResolvedValue(undefined);
  mocks.test.mockReset().mockResolvedValue({ ok: true, steps: [], serverVersion: '8.0' });
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const ids = () => contributedCommands().filter((c) => c.when !== false).map((c) => c.id);
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

describe('useDatabasesUi', () => {
  it('renders nothing, fetches nothing and registers no command while the flag is off', async () => {
    await act(async () => { root.render(<Host enabled={false} />); });
    await flush();
    expect(container.innerHTML).toBe('');
    expect(mocks.list).not.toHaveBeenCalled();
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
});
