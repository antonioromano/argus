import type { DbObjectInfo, DbObjectKind, DbPage, DbSchemaInfo, DbTableDetail } from '@argus/shared';

/*
 * Databases beta: the lazy schema tree of one data source, as a plain store
 * (no React; SchemaTree reads it through useSyncExternalStore).
 *
 * Node keys are JSON arrays (`JSON.stringify([tag, ...names])`), never names
 * joined with `/`: schema and table names may hold `/`, quotes, backticks, `%`,
 * `_` or any Unicode, and ('a/b', 'c') must not meet ('a', 'b/c').
 *
 * Every load is tagged with the generation it started in; `refresh` bumps the
 * generation, so a response from before it is dropped. A failed load stores
 * only the error (nothing cached), and the next expand or Retry fetches again.
 */

/** 'schemas' (the root) or a JSON-array key from the helpers below. */
export type TreeNodeKey = string;
export type ObjectsKey = string;

export const ROOT_KEY = 'schemas';
export const schemaKey = (schema: string): TreeNodeKey => JSON.stringify(['s', schema]);
/** A schema's Tables or Views folder; it holds a paged object list. */
export const folderKey = (schema: string, kind: DbObjectKind): ObjectsKey => JSON.stringify(['f', schema, kind]);
/** A table or view; expanding it describes it. */
export const tableKey = (schema: string, table: string): TreeNodeKey => JSON.stringify(['t', schema, table]);
/** A table's Indexes / Foreign keys folders (expand state only; the data comes with the table). */
export const indexesKey = (schema: string, table: string): TreeNodeKey => JSON.stringify(['i', schema, table]);
export const foreignKeysKey = (schema: string, table: string): TreeNodeKey => JSON.stringify(['k', schema, table]);

type Parsed =
  | { tag: 'f'; schema: string; kind: DbObjectKind }
  | { tag: 't'; schema: string; table: string }
  | { tag: 'other' };

function parseKey(key: TreeNodeKey): Parsed {
  if (key === ROOT_KEY) return { tag: 'other' };
  let parts: unknown;
  try { parts = JSON.parse(key); } catch { return { tag: 'other' }; }
  if (!Array.isArray(parts)) return { tag: 'other' };
  const [tag, a, b] = parts as unknown[];
  if (tag === 'f' && typeof a === 'string' && (b === 'table' || b === 'view')) return { tag: 'f', schema: a, kind: b };
  if (tag === 't' && typeof a === 'string' && typeof b === 'string') return { tag: 't', schema: a, table: b };
  return { tag: 'other' };
}

export interface TreeLoad<T> {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data?: T;
  error?: unknown;
  /** A Show more page is in flight. */
  loadingMore?: boolean;
  /** The last Show more failed; the pages already loaded stay. */
  moreError?: unknown;
}
export interface Paged<T> {
  items: T[];
  hasMore: boolean;
  /** Where the next page starts: the offsets the server returned, not `items.length` (dedup drops repeats). */
  nextOffset: number;
}

export interface SchemaTreeState {
  expanded: ReadonlySet<TreeNodeKey>;
  schemas: TreeLoad<Paged<DbSchemaInfo>>;
  /** Keyed by `folderKey(schema, kind)`. */
  objects: Readonly<Record<ObjectsKey, TreeLoad<Paged<DbObjectInfo>>>>;
  /** Keyed by `tableKey(schema, table)`. */
  tables: Readonly<Record<TreeNodeKey, TreeLoad<DbTableDetail>>>;
}

export interface SchemaTreeFetchers {
  schemas(offset: number): Promise<DbPage<DbSchemaInfo>>;
  objects(schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>>;
  table(schema: string, table: string): Promise<DbTableDetail>;
}

/** Appends a page, skipping names already held (a list that shifted between pages). */
function append<T extends { name: string }>(held: T[], next: T[]): T[] {
  const seen = new Set(held.map((x) => x.name));
  return [...held, ...next.filter((x) => !seen.has(x.name))];
}

export class SchemaTreeStore {
  private state: SchemaTreeState = { expanded: new Set(), schemas: { status: 'idle' }, objects: {}, tables: {} };
  private readonly listeners = new Set<() => void>();
  private gen = 0;
  /** Bumped by forgetTables: a table detail in flight from before it lands nowhere. */
  private tableGen = 0;

  private readonly fetchers: SchemaTreeFetchers;

  constructor(fetchers: SchemaTreeFetchers) {
    this.fetchers = fetchers;
  }

  getSnapshot = (): SchemaTreeState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  private set(patch: Partial<SchemaTreeState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  private setObjects(key: ObjectsKey, load: TreeLoad<Paged<DbObjectInfo>>) {
    this.set({ objects: { ...this.state.objects, [key]: load } });
  }

  private setTable(key: TreeNodeKey, load: TreeLoad<DbTableDetail>) {
    this.set({ tables: { ...this.state.tables, [key]: load } });
  }

  /** Loads the schema list unless it is loaded or loading. */
  loadRoot = async (): Promise<void> => {
    const s = this.state.schemas.status;
    if (s === 'loading' || s === 'ready') return;
    const gen = this.gen;
    this.set({ schemas: { status: 'loading' } });
    try {
      const p = await this.fetchers.schemas(0);
      if (gen !== this.gen) return;
      this.set({ schemas: { status: 'ready', data: { items: p.items, hasMore: p.hasMore, nextOffset: p.items.length } } });
    } catch (error) {
      if (gen !== this.gen) return;
      this.set({ schemas: { status: 'error', error } });
    }
  };

  /** Loads a node's data unless it is loaded or loading. Nodes without data are a no-op. */
  private load(key: TreeNodeKey): Promise<void> {
    if (key === ROOT_KEY) return this.loadRoot();
    const p = parseKey(key);
    if (p.tag === 'f') return this.loadObjects(key, p.schema, p.kind);
    if (p.tag === 't') return this.loadTable(key, p.schema, p.table);
    return Promise.resolve();
  }

  private async loadObjects(key: ObjectsKey, schema: string, kind: DbObjectKind) {
    const s = this.state.objects[key]?.status;
    if (s === 'loading' || s === 'ready') return;
    const gen = this.gen;
    this.setObjects(key, { status: 'loading' });
    try {
      const p = await this.fetchers.objects(schema, kind, 0);
      if (gen !== this.gen) return;
      this.setObjects(key, { status: 'ready', data: { items: p.items, hasMore: p.hasMore, nextOffset: p.items.length } });
    } catch (error) {
      if (gen !== this.gen) return;
      this.setObjects(key, { status: 'error', error });
    }
  }

  private async loadTable(key: TreeNodeKey, schema: string, table: string) {
    const s = this.state.tables[key]?.status;
    if (s === 'loading' || s === 'ready') return;
    const gen = this.gen;
    const tableGen = this.tableGen;
    const stale = () => gen !== this.gen || tableGen !== this.tableGen;
    this.setTable(key, { status: 'loading' });
    try {
      const d = await this.fetchers.table(schema, table);
      if (stale()) return;
      this.setTable(key, { status: 'ready', data: d });
    } catch (error) {
      if (stale()) return;
      this.setTable(key, { status: 'error', error });
    }
  }

  /** Expands or collapses a node; expanding loads its data once (and again after an error). */
  toggle = (key: TreeNodeKey): void => {
    const expanded = new Set(this.state.expanded);
    if (expanded.has(key)) {
      expanded.delete(key);
      this.set({ expanded });
      return;
    }
    expanded.add(key);
    this.set({ expanded });
    void this.load(key);
  };

  /** Expands a node if it is collapsed (never collapses). */
  expand = (key: TreeNodeKey): void => {
    if (!this.state.expanded.has(key)) this.toggle(key);
  };

  /**
   * Loads a table's detail without expanding its node (Copy as SQL UPDATE needs the table's
   * primary key). A no-op when it is loaded or loading; after an error it fetches again.
   */
  describe = (schema: string, table: string): Promise<void> => this.loadTable(tableKey(schema, table), schema, table);

  /** Fetches a failed node again, in place. */
  retry = (key: TreeNodeKey): Promise<void> => this.load(key);

  /** Appends the next page of the root or of a Tables / Views folder. */
  loadMore = async (key: TreeNodeKey): Promise<void> => {
    const gen = this.gen;
    if (key === ROOT_KEY) {
      const cur = this.state.schemas;
      if (cur.status !== 'ready' || !cur.data?.hasMore || cur.loadingMore) return;
      this.set({ schemas: { ...cur, loadingMore: true, moreError: undefined } });
      try {
        const offset = cur.data.nextOffset;
        const p = await this.fetchers.schemas(offset);
        if (gen !== this.gen) return;
        const now = this.state.schemas;
        const items = append(now.data?.items ?? [], p.items);
        const nextOffset = offset + p.items.length;
        this.set({ schemas: { status: 'ready', data: { items, hasMore: p.hasMore, nextOffset }, loadingMore: false } });
      } catch (error) {
        if (gen !== this.gen) return;
        this.set({ schemas: { ...this.state.schemas, loadingMore: false, moreError: error } });
      }
      return;
    }
    const parsed = parseKey(key);
    if (parsed.tag !== 'f') return;
    const cur = this.state.objects[key];
    if (cur?.status !== 'ready' || !cur.data?.hasMore || cur.loadingMore) return;
    this.setObjects(key, { ...cur, loadingMore: true, moreError: undefined });
    try {
      const offset = cur.data.nextOffset;
      const p = await this.fetchers.objects(parsed.schema, parsed.kind, offset);
      if (gen !== this.gen) return;
      const items = append(this.state.objects[key]?.data?.items ?? [], p.items);
      const nextOffset = offset + p.items.length;
      this.setObjects(key, { status: 'ready', data: { items, hasMore: p.hasMore, nextOffset }, loadingMore: false });
    } catch (error) {
      if (gen !== this.gen) return;
      this.setObjects(key, { ...this.state.objects[key], status: 'ready', loadingMore: false, moreError: error });
    }
  };

  /**
   * A console statement changed something (a write or DDL): every table detail may be stale (an
   * ALTER can change a primary key). Drops them all and reloads the expanded table nodes; anything
   * else that needs one (Copy as SQL UPDATE) describes it again.
   */
  forgetTables = (): void => {
    this.tableGen += 1;
    this.set({ tables: {} });
    for (const k of this.state.expanded) {
      const p = parseKey(k);
      if (p.tag === 't') void this.loadTable(k, p.schema, p.table);
    }
  };

  /** Drops all data, then reloads the root and every still-expanded node. */
  refresh = async (): Promise<void> => {
    this.gen += 1;
    this.set({ schemas: { status: 'idle' }, objects: {}, tables: {} });
    await Promise.all([this.loadRoot(), ...[...this.state.expanded].map((k) => this.load(k))]);
  };
}
