import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbTab } from '@argus/shared';
import { DbTabStrip } from './DbTabStrip.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view = (id: string): DataSourceView => ({
  id, name: id, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: false, hasSshPassphrase: false,
});
const tab = (id: string): DbTab => ({ id, dataSourceId: 'a', kind: 'table', title: id, createdAt: 1 });

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

function render(pending: string[]) {
  act(() => root.render(
    <DbTabStrip
      tabs={[tab('t1'), tab('t2'), tab('t3')]}
      dataSources={[view('a')]}
      activeTabId="t1"
      pendingTabIds={new Set(pending)}
      onSelect={vi.fn()}
      onClose={vi.fn()}
    />,
  ));
}
const items = () => [...container.querySelectorAll('.argus-db-strip-item')] as HTMLElement[];
const dotted = () => items().filter((i) => i.querySelector('[aria-label="Unsaved changes"]')).map((i) => i.querySelector('[role="tab"]')!.getAttribute('data-title'));

describe('DbTabStrip unsaved-changes dot', () => {
  it('shows the dot only for tabs in pendingTabIds', () => {
    render(['t2']);
    expect(dotted()).toEqual(['t2']);
    render([]);
    expect(dotted()).toEqual([]);
    render(['t1', 't3', 'gone']);
    expect(dotted()).toEqual(['t1', 't3']);
  });

  it('the dot slot is laid out on every tab, after the title, so a dot never reflows the strip', () => {
    render(['t2']);
    for (const item of items()) {
      const slot = item.querySelector('.argus-db-tab-dot');
      expect(slot).not.toBeNull();
      const title = item.querySelector('.argus-db-strip-title')!;
      expect(title.compareDocumentPosition(slot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(items().map((i) => i.querySelector('.argus-db-tab-dot')!.hasAttribute('data-pending'))).toEqual([false, true, false]);
  });
});
