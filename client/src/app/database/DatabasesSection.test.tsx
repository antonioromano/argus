import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView } from '@argus/shared';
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

function render(dataSources: DataSourceView[]) {
  const h = { onNew: vi.fn(), onEdit: vi.fn(), onTest: vi.fn(), onDelete: vi.fn() };
  act(() => root.render(<DatabasesSection dataSources={dataSources} {...h} />));
  return h;
}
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

  it('clicking a row edits it', () => {
    const a = view('a');
    const h = render([a]);
    act(() => rows()[0].click());
    expect(h.onEdit).toHaveBeenCalledWith(a);
  });

  it('the row menu offers Edit…, Test Connection and Delete', () => {
    const a = view('a');
    const h = render([a]);
    act(() => { rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
    const labels = [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent?.trim());
    expect(labels).toEqual(['Edit…', 'Test Connection', 'Delete']);
    act(() => (document.querySelectorAll('[role="menuitem"]')[1] as HTMLElement).click());
    expect(h.onTest).toHaveBeenCalledWith(a);
    act(() => { rows()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
    act(() => (document.querySelectorAll('[role="menuitem"]')[2] as HTMLElement).click());
    expect(h.onDelete).toHaveBeenCalledWith(a);
  });
});
