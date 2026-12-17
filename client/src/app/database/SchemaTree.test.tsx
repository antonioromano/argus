import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbObjectKind, DbTableDetail } from '@argus/shared';
import { SchemaTree } from './SchemaTree.js';
import { SchemaTreeStore, folderKey, schemaKey, tableKey, type SchemaTreeFetchers } from './schemaTreeStore.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const ds = (over: Partial<DataSourceView> = {}): DataSourceView => ({
  id: 'ds1', name: 'Local', engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: false, hasSshPassphrase: false, ...over,
});
const detail: DbTableDetail = {
  columns: [
    { name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false },
    { name: 'note', type: 'varchar(20)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false },
  ],
  indexes: [{ name: 'ix_note', unique: false, columns: ['note'] }],
  foreignKeys: [],
  engine: 'InnoDB',
};

function fetchers(over: Partial<SchemaTreeFetchers> = {}): SchemaTreeFetchers {
  return {
    schemas: vi.fn(async () => ({ items: [{ name: 'mysql', system: true }, { name: 's', system: false }, { name: 'other', system: false }], offset: 0, hasMore: false })),
    objects: vi.fn(async (_s: string, kind: DbObjectKind) => ({
      items: kind === 'table' ? [{ name: 't', kind }] : [{ name: 'v', kind }], offset: 0, hasMore: false,
    })),
    table: vi.fn(async () => detail),
    ...over,
  };
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function render(store: SchemaTreeStore, over: Partial<DataSourceView> = {}, selected?: { schema: string; table?: string }) {
  const h = { onOpenTable: vi.fn(), onNewConsole: vi.fn() };
  act(() => root.render(<SchemaTree dataSource={ds(over)} store={store} selected={selected} {...h} />));
  await settle();
  return h;
}
const item = (label: string) =>
  [...container.querySelectorAll('[role="treeitem"]')].find((e) => e.getAttribute('data-label') === label) as HTMLElement | undefined;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

describe('SchemaTree', () => {
  it('renders a tree with user schemas before muted system ones', async () => {
    await render(new SchemaTreeStore(fetchers()));
    expect(container.querySelector('[role="tree"]')).not.toBeNull();
    const names = [...container.querySelectorAll('[data-node="schema"]')].map((e) => e.getAttribute('data-label'));
    expect(names).toEqual(['s', 'other', 'mysql']);
    expect(item('mysql')?.hasAttribute('data-system')).toBe(true);
  });

  it('expands the default database schema on mount', async () => {
    const store = new SchemaTreeStore(fetchers());
    await render(store, { database: 's' });
    expect(store.getSnapshot().expanded.has(schemaKey('s'))).toBe(true);
    expect(item('s')?.getAttribute('aria-expanded')).toBe('true');
    expect(item('other')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('Tables');
    expect(container.textContent).toContain('Views');
  });

  it('double-click on a table calls onOpenTable', async () => {
    const store = new SchemaTreeStore(fetchers());
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'table'));
    const h = await render(store);
    act(() => { item('t')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(h.onOpenTable).toHaveBeenCalledWith('s', 't');
  });

  it('Enter on a view calls onOpenTable', async () => {
    const store = new SchemaTreeStore(fetchers());
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'view'));
    const h = await render(store);
    act(() => { item('v')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(h.onOpenTable).toHaveBeenCalledWith('s', 'v');
  });

  it('a table lists its columns with the primary key icon, nullable marker and an Indexes folder', async () => {
    const store = new SchemaTreeStore(fetchers());
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'table')); store.expand(tableKey('s', 't'));
    await render(store);
    const id = item('id')!;
    expect(id.querySelector('[aria-label="Primary key"]')).not.toBeNull();
    expect(id.textContent).toContain('int');
    expect(item('note')!.querySelector('[aria-label="Primary key"]')).toBeNull();
    expect(item('note')!.querySelector('[aria-label="Nullable"]')).not.toBeNull();
    expect(item('Indexes (1)')).toBeDefined();
    expect(item('Foreign keys (0)')).toBeUndefined();
  });

  it('a failed node shows an inline error with Retry on that node only', async () => {
    let fail = true;
    const f = fetchers({
      objects: vi.fn(async (_s: string, kind: DbObjectKind) => {
        if (kind === 'table' && fail) throw new Error('Table list failed');
        return { items: [{ name: kind === 'table' ? 't' : 'v', kind }], offset: 0, hasMore: false };
      }),
    });
    const store = new SchemaTreeStore(f);
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'table')); store.expand(folderKey('s', 'view'));
    await render(store);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(item('v')).toBeDefined();
    fail = false;
    const retry = [...alerts[0].querySelectorAll('button')].find((b) => b.textContent?.includes('Retry'))!;
    click(retry);
    await settle();
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(item('t')).toBeDefined();
  });

  it('Show 500 more appends the next page', async () => {
    const f = fetchers({
      objects: vi.fn(async (_s: string, kind: DbObjectKind, offset: number) =>
        offset === 0 ? { items: [{ name: 'a', kind }], offset, hasMore: true } : { items: [{ name: 'b', kind }], offset, hasMore: false }),
    });
    const store = new SchemaTreeStore(f);
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'table'));
    await render(store);
    const more = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Show 500 more')!;
    expect(more).toBeDefined();
    click(more);
    await settle();
    expect(item('a')).toBeDefined();
    expect(item('b')).toBeDefined();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Show 500 more')).toBe(false);
  });

  it('an empty folder reads None', async () => {
    const f = fetchers({ objects: vi.fn(async () => ({ items: [], offset: 0, hasMore: false })) });
    const store = new SchemaTreeStore(f);
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'view'));
    await render(store);
    expect(container.textContent).toContain('None');
  });

  it('the header refreshes the tree and opens a new console', async () => {
    const f = fetchers();
    const store = new SchemaTreeStore(f);
    const h = await render(store);
    click(container.querySelector('[aria-label="Refresh"]')!);
    await settle();
    expect(f.schemas).toHaveBeenCalledTimes(2);
    click(container.querySelector('[aria-label="New console"]')!);
    expect(h.onNewConsole).toHaveBeenCalled();
  });

  it('marks the selected table', async () => {
    const store = new SchemaTreeStore(fetchers());
    store.expand(schemaKey('s')); store.expand(folderKey('s', 'table'));
    await render(store, {}, { schema: 's', table: 't' });
    expect(item('t')?.getAttribute('aria-selected')).toBe('true');
  });

  it('names with slashes and quotes render under their own schema', async () => {
    const f = fetchers({
      schemas: vi.fn(async () => ({ items: [{ name: 'a/b', system: false }, { name: "q'`\"", system: false }], offset: 0, hasMore: false })),
      objects: vi.fn(async (s: string, kind: DbObjectKind) => ({ items: [{ name: `${s}%_ü`, kind }], offset: 0, hasMore: false })),
    });
    const store = new SchemaTreeStore(f);
    store.expand(schemaKey('a/b')); store.expand(folderKey('a/b', 'table'));
    const h = await render(store);
    act(() => { item('a/b%_ü')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    expect(h.onOpenTable).toHaveBeenCalledWith('a/b', 'a/b%_ü');
    expect(item("q'`\"%_ü")).toBeUndefined();
  });
});
