import { describe, it, expect, vi } from 'vitest';
import type { DbObjectInfo, DbObjectKind, DbPage, DbSchemaInfo, DbTableDetail } from '@argus/shared';
import { SchemaTreeStore, folderKey, schemaKey, tableKey, type SchemaTreeFetchers } from './schemaTreeStore.js';

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const page = <T,>(items: T[], offset = 0, hasMore = false): DbPage<T> => ({ items, offset, hasMore });
const schema = (name: string, system = false): DbSchemaInfo => ({ name, system });
const obj = (name: string, kind: DbObjectKind = 'table'): DbObjectInfo => ({ name, kind });
const detail: DbTableDetail = {
  columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false }],
  indexes: [], foreignKeys: [], engine: 'InnoDB',
};

function fakes(over: Partial<SchemaTreeFetchers> = {}) {
  const f = {
    schemas: vi.fn<SchemaTreeFetchers['schemas']>(async () => page([schema('app'), schema('mysql', true)])),
    objects: vi.fn<SchemaTreeFetchers['objects']>(async (_s, kind) => page([obj(kind === 'table' ? 't' : 'v', kind)])),
    table: vi.fn<SchemaTreeFetchers['table']>(async () => detail),
    ...over,
  };
  return f;
}

describe('SchemaTreeStore', () => {
  it('describe loads a table detail once without expanding it, and again after an error', async () => {
    const f = fakes({ table: vi.fn<SchemaTreeFetchers['table']>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(detail) });
    const store = new SchemaTreeStore(f);
    await store.describe('app', 't');
    expect(store.getSnapshot().tables[tableKey('app', 't')]).toMatchObject({ status: 'error' });
    await store.describe('app', 't');
    await store.describe('app', 't');
    expect(f.table).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().tables[tableKey('app', 't')]).toEqual({ status: 'ready', data: detail });
    expect(store.getSnapshot().expanded.size).toBe(0);
  });

  it('loads the root once', async () => {
    const f = fakes();
    const store = new SchemaTreeStore(f);
    await store.loadRoot();
    await store.loadRoot();
    expect(f.schemas).toHaveBeenCalledTimes(1);
    expect(f.schemas).toHaveBeenCalledWith(0);
    expect(store.getSnapshot().schemas).toMatchObject({ status: 'ready', data: { items: [schema('app'), schema('mysql', true)], hasMore: false } });
  });

  it('expanding a node fetches once; collapse and expand again does not refetch', async () => {
    const f = fakes();
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k);
    expect(store.getSnapshot().expanded.has(k)).toBe(true);
    expect(store.getSnapshot().objects[k]?.status).toBe('loading');
    await flush();
    expect(store.getSnapshot().objects[k]).toMatchObject({ status: 'ready', data: { items: [obj('t')], hasMore: false } });
    store.toggle(k);
    expect(store.getSnapshot().expanded.has(k)).toBe(false);
    store.toggle(k);
    await flush();
    expect(f.objects).toHaveBeenCalledTimes(1);
    expect(f.objects).toHaveBeenCalledWith('app', 'table', 0);

    const t = tableKey('app', 't');
    store.toggle(t); await flush(); store.toggle(t); store.toggle(t); await flush();
    expect(f.table).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().tables[t]).toMatchObject({ status: 'ready', data: detail });
  });

  it('a schema node loads nothing itself', () => {
    const f = fakes();
    const store = new SchemaTreeStore(f);
    store.toggle(schemaKey('app'));
    expect(store.getSnapshot().expanded.has(schemaKey('app'))).toBe(true);
    expect(f.objects).not.toHaveBeenCalled();
    expect(f.table).not.toHaveBeenCalled();
  });

  it('show more appends the next page', async () => {
    const first = Array.from({ length: 500 }, (_, i) => obj(`t${i}`));
    const f = fakes({
      objects: vi.fn(async (_s: string, _k: DbObjectKind, offset: number) =>
        offset === 0 ? page(first, 0, true) : page([obj('t500'), obj('t501')], offset, false)),
    });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k); await flush();
    expect(store.getSnapshot().objects[k]?.data?.hasMore).toBe(true);
    await store.loadMore(k);
    expect(f.objects).toHaveBeenLastCalledWith('app', 'table', 500);
    const data = store.getSnapshot().objects[k]?.data;
    expect(data?.items).toHaveLength(502);
    expect(data?.items.at(-1)).toEqual(obj('t501'));
    expect(data?.hasMore).toBe(false);
    // No more pages: a further call fetches nothing.
    await store.loadMore(k);
    expect(f.objects).toHaveBeenCalledTimes(2);
  });

  it('show more on the root appends schemas and drops ones already held', async () => {
    const f = fakes({
      schemas: vi.fn(async (offset: number) =>
        offset === 0 ? page([schema('a'), schema('b')], 0, true) : page([schema('b'), schema('c')], offset, false)),
    });
    const store = new SchemaTreeStore(f);
    await store.loadRoot();
    await store.loadMore('schemas');
    expect(f.schemas).toHaveBeenLastCalledWith(2);
    expect(store.getSnapshot().schemas.data?.items.map((s) => s.name)).toEqual(['a', 'b', 'c']);
  });

  it('show more advances by the server page, not by what survived dedup', async () => {
    const f = fakes({
      schemas: vi.fn(async (offset: number) =>
        offset === 0 ? page([schema('a'), schema('b')], 0, true)
          // The list shifted: this page repeats names already held.
          : offset === 2 ? page([schema('a'), schema('b')], 2, true)
            : page([schema('c')], offset, false)),
    });
    const store = new SchemaTreeStore(f);
    await store.loadRoot();
    await store.loadMore('schemas');
    expect(store.getSnapshot().schemas.data?.items.map((s) => s.name)).toEqual(['a', 'b']);
    await store.loadMore('schemas');
    expect(f.schemas).toHaveBeenLastCalledWith(4);
    expect(store.getSnapshot().schemas.data?.items.map((s) => s.name)).toEqual(['a', 'b', 'c']);
  });

  it('show more on a folder advances by the server page too', async () => {
    const f = fakes({
      objects: vi.fn(async (_s: string, _k: DbObjectKind, offset: number) =>
        offset === 0 ? page([obj('a')], 0, true) : offset === 1 ? page([obj('a')], 1, true) : page([obj('b')], offset, false)),
    });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k); await flush();
    await store.loadMore(k);
    await store.loadMore(k);
    expect(f.objects).toHaveBeenLastCalledWith('app', 'table', 2);
    expect(store.getSnapshot().objects[k]?.data?.items.map((o) => o.name)).toEqual(['a', 'b']);
  });

  it('two show more clicks in flight fetch the next page once', async () => {
    const more = deferred<DbPage<DbObjectInfo>>();
    const f = fakes({
      objects: vi.fn((_s: string, _k: DbObjectKind, offset: number) =>
        offset === 0 ? Promise.resolve(page([obj('a')], 0, true)) : more.promise),
    });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k); await flush();
    const p1 = store.loadMore(k); const p2 = store.loadMore(k);
    expect(store.getSnapshot().objects[k]?.loadingMore).toBe(true);
    more.resolve(page([obj('b')], 1, false));
    await Promise.all([p1, p2]);
    expect(f.objects).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().objects[k]?.data?.items.map((o) => o.name)).toEqual(['a', 'b']);
  });

  it('a failed show more keeps the loaded page and records the error', async () => {
    const boom = new Error('boom');
    const f = fakes({
      objects: vi.fn(async (_s: string, _k: DbObjectKind, offset: number) => {
        if (offset === 0) return page([obj('a')], 0, true);
        throw boom;
      }),
    });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k); await flush();
    await store.loadMore(k);
    const load = store.getSnapshot().objects[k];
    expect(load).toMatchObject({ status: 'ready', moreError: boom, loadingMore: false });
    expect(load?.data?.items).toEqual([obj('a')]);
  });

  it('a fetch error sets status error, caches nothing, and a fresh expand retries', async () => {
    const boom = new Error('boom');
    let fail = true;
    const f = fakes({
      objects: vi.fn(async () => { if (fail) throw boom; return page([obj('t')]); }),
    });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k); await flush();
    expect(store.getSnapshot().objects[k]).toEqual({ status: 'error', error: boom });
    fail = false;
    store.toggle(k); // collapse
    store.toggle(k); // fresh expand
    await flush();
    expect(f.objects).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().objects[k]?.status).toBe('ready');
  });

  it('retry reloads a failed node in place and leaves others alone', async () => {
    let fail = true;
    const f = fakes({
      table: vi.fn(async () => { if (fail) throw new Error('x'); return detail; }),
    });
    const store = new SchemaTreeStore(f);
    const a = tableKey('app', 'a'); const b = tableKey('app', 'b');
    store.toggle(a); store.toggle(b); await flush();
    expect(store.getSnapshot().tables[a]?.status).toBe('error');
    fail = false;
    await store.retry(a);
    expect(store.getSnapshot().tables[a]?.status).toBe('ready');
    expect(store.getSnapshot().tables[b]?.status).toBe('error');
    expect(store.getSnapshot().expanded.has(a)).toBe(true);
  });

  it('a failed root load can be retried', async () => {
    let fail = true;
    const f = fakes({ schemas: vi.fn(async () => { if (fail) throw new Error('x'); return page([schema('a')]); }) });
    const store = new SchemaTreeStore(f);
    await store.loadRoot();
    expect(store.getSnapshot().schemas.status).toBe('error');
    fail = false;
    await store.retry('schemas');
    expect(store.getSnapshot().schemas.status).toBe('ready');
  });

  it('refresh refetches the root and only the expanded nodes', async () => {
    const f = fakes();
    const store = new SchemaTreeStore(f);
    await store.loadRoot();
    const open = folderKey('app', 'table'); const closed = folderKey('app', 'view');
    const t = tableKey('app', 't'); const gone = tableKey('app', 'u');
    store.toggle(schemaKey('app'));
    store.toggle(open); store.toggle(closed); store.toggle(t); store.toggle(gone);
    await flush();
    store.toggle(closed); store.toggle(gone);
    vi.mocked(f.schemas).mockClear(); vi.mocked(f.objects).mockClear(); vi.mocked(f.table).mockClear();

    await store.refresh();
    expect(f.schemas).toHaveBeenCalledTimes(1);
    expect(f.schemas).toHaveBeenCalledWith(0);
    expect(f.objects).toHaveBeenCalledTimes(1);
    expect(f.objects).toHaveBeenCalledWith('app', 'table', 0);
    expect(f.table).toHaveBeenCalledTimes(1);
    expect(f.table).toHaveBeenCalledWith('app', 't');
    const s = store.getSnapshot();
    expect(s.objects[closed]).toBeUndefined();
    expect(s.tables[gone]).toBeUndefined();
    expect(s.objects[open]?.status).toBe('ready');
    expect(s.expanded.has(schemaKey('app'))).toBe(true);
  });

  it('a response arriving after refresh started for the old generation is dropped', async () => {
    const old = deferred<DbPage<DbObjectInfo>>();
    const fresh = deferred<DbPage<DbObjectInfo>>();
    const calls = [old, fresh];
    const f = fakes({ objects: vi.fn(() => calls.shift()!.promise) });
    const store = new SchemaTreeStore(f);
    const k = folderKey('app', 'table');
    store.toggle(k);
    const refreshing = store.refresh();
    old.resolve(page([obj('stale')]));
    await flush();
    expect(store.getSnapshot().objects[k]?.status).toBe('loading');
    fresh.resolve(page([obj('new')]));
    await refreshing;
    expect(store.getSnapshot().objects[k]?.data?.items).toEqual([obj('new')]);
  });

  it('an old-generation failure does not mark the new load as failed', async () => {
    const old = deferred<void>();
    let n = 0;
    const f = fakes({
      schemas: vi.fn(async () => {
        n += 1;
        if (n === 1) { await old.promise; throw new Error('old'); }
        return page([schema('a')]);
      }),
    });
    const store = new SchemaTreeStore(f);
    const first = store.loadRoot();
    await store.refresh();
    old.resolve();
    await first;
    expect(store.getSnapshot().schemas).toMatchObject({ status: 'ready', data: { items: [schema('a')] } });
  });

  it('notifies subscribers with a new snapshot and stops after unsubscribe', async () => {
    const store = new SchemaTreeStore(fakes());
    const fn = vi.fn();
    const off = store.subscribe(fn);
    const before = store.getSnapshot();
    store.toggle(schemaKey('app'));
    expect(fn).toHaveBeenCalled();
    expect(store.getSnapshot()).not.toBe(before);
    off();
    fn.mockClear();
    store.toggle(schemaKey('app'));
    expect(fn).not.toHaveBeenCalled();
  });

  it('expand is idempotent and never collapses', () => {
    const store = new SchemaTreeStore(fakes());
    store.expand(schemaKey('app'));
    store.expand(schemaKey('app'));
    expect(store.getSnapshot().expanded.has(schemaKey('app'))).toBe(true);
  });

  it('keys never collide for names with separators, quotes and non-ASCII', async () => {
    const weird = ['a/b', 'a', 'b/c', "q'`\"", '%_x', 'ünï/çødé', ''];
    // ('a/b','c') vs ('a','b/c') would collide with naive `${schema}/${table}` keys.
    expect(tableKey('a/b', 'c')).not.toBe(tableKey('a', 'b/c'));
    expect(folderKey('a/table', 'view')).not.toBe(folderKey('a', 'table'));
    expect(schemaKey('a/table')).not.toBe(folderKey('a', 'table'));
    const keys = new Set<string>();
    for (const s of weird) {
      keys.add(schemaKey(s)); keys.add(folderKey(s, 'table')); keys.add(folderKey(s, 'view'));
      for (const t of weird) keys.add(tableKey(s, t));
    }
    expect(keys.size).toBe(weird.length * 3 + weird.length * weird.length);

    const f = fakes();
    const store = new SchemaTreeStore(f);
    store.toggle(tableKey('a/b', 'c'));
    store.toggle(tableKey('a', 'b/c'));
    await flush();
    expect(f.table).toHaveBeenCalledWith('a/b', 'c');
    expect(f.table).toHaveBeenCalledWith('a', 'b/c');
    expect(f.table).toHaveBeenCalledTimes(2);
  });

  it('forgetTables drops every table detail, reloads the expanded ones, and a describe in flight lands nowhere', async () => {
    const first = deferred<DbTableDetail>();
    const wide: DbTableDetail = { ...detail, columns: [...detail.columns, { name: 'v', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false }] };
    const table = vi.fn<SchemaTreeFetchers['table']>().mockImplementationOnce(() => first.promise).mockResolvedValue(wide);
    const store = new SchemaTreeStore(fakes({ table }));
    const shown = tableKey('app', 'shown');
    const other = tableKey('app', 'other');
    void store.describe('app', 'other'); // in flight across the forget
    store.toggle(shown);
    await flush();
    store.forgetTables();
    expect(store.getSnapshot().tables[other]).toBeUndefined();
    first.resolve(detail);
    await flush();
    expect(store.getSnapshot().tables[other]).toBeUndefined();
    expect(store.getSnapshot().tables[shown]).toEqual({ status: 'ready', data: wide });
    expect(store.getSnapshot().expanded.has(shown)).toBe(true);
    await store.describe('app', 'other');
    expect(store.getSnapshot().tables[other]).toEqual({ status: 'ready', data: wide });
  });
});
