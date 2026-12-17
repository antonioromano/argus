import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_CONFIG, type AppConfig, type DataSourceView } from '@argus/shared';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../../../../services/api.js', () => ({ api: { listDataSources: mocks.list } }));

import { ArgusMcpPane } from './ArgusMcpPane.js';
import { DATABASE_TOOLS, SESSION_TOOLS } from './mcpTools.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const ds = (id: string, extra: Partial<DataSourceView> = {}): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: true, hasSshPassphrase: false, ...extra,
});

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.list.mockReset().mockResolvedValue([]);
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
async function render(config: Partial<AppConfig>, onSave = vi.fn(async () => null)) {
  await act(async () => { root.render(<ArgusMcpPane config={{ ...DEFAULT_CONFIG, ...config }} onSave={onSave} />); });
  await flush();
  return onSave;
}
const text = () => container.textContent ?? '';

describe('Settings → Argus MCP', () => {
  it('the switch writes mcpServerEnabled', async () => {
    const onSave = await render({ mcpServerEnabled: false });
    expect(container.querySelector('[data-setting-id="mcpServerEnabled"]')).toBeTruthy();
    act(() => (container.querySelector('[data-setting-id="mcpServerEnabled"] label > span') as HTMLElement).click());
    expect(onSave).toHaveBeenCalledWith({ mcpServerEnabled: true });
  });

  it('says running sessions need a restart only while it is on', async () => {
    await render({ mcpServerEnabled: false });
    expect(container.querySelector('[data-testid="mcp-restart-hint"]')).toBeNull();
    await render({ mcpServerEnabled: true });
    expect(container.querySelector('[data-testid="mcp-restart-hint"]')?.textContent).toContain('need a restart');
  });

  it('lists every session and database tool', async () => {
    await render({});
    for (const t of [...SESSION_TOOLS, ...DATABASE_TOOLS]) expect(text()).toContain(t.name);
    expect(text()).toContain('Opens an approval card first.');
  });

  it('lists the data sources open to agents, with their access', async () => {
    mocks.list.mockResolvedValue([
      ds('closed'),
      ds('reads', { agentAccess: 'read' }),
      ds('live', { agentAccess: 'readwrite', color: 'prod' }),
    ]);
    await render({ betaDatabase: true });
    const box = container.querySelector('[data-testid="mcp-sources"]')!.textContent ?? '';
    expect(box).not.toContain('closed');
    expect(box).toContain('readsRead only');
    expect(box).toContain('Read and write · writes wait for approval');
  });

  it('says how to open one when none is', async () => {
    await render({ betaDatabase: true });
    expect(text()).toContain('None yet.');
  });

  it('with Databases off: no data source list, and the database tools say why', async () => {
    await render({ betaDatabase: false });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mcp-sources"]')).toBeNull();
    expect(text()).toContain('Offered while Databases is on');
  });
});
