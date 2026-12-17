import { randomUUID } from 'crypto';
import type { DbTab, DbOpenTabRequest } from '@argus/shared';
import { DbTabStore, validateDbTab } from '../../persistence/DbTabStore.js';

export type DbOpenTabResult =
  | { ok: true; tab: DbTab; created: boolean }
  | { ok: false; status: 400 | 404; error: string };

/** Open database tabs. Mutations are serialized; onChange fires after each persisted change. */
export class DbTabService {
  private items: DbTab[] = [];
  private loaded: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private store: DbTabStore;
  private newId: () => string;
  private now: () => number;
  private onChange: () => void;

  constructor(deps: { store: DbTabStore; newId?: () => string; now?: () => number; onChange?: () => void }) {
    this.store = deps.store;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? Date.now;
    this.onChange = deps.onChange ?? (() => {});
  }

  ready(): Promise<void> {
    this.loaded ??= this.store.load().then((l) => { this.items = l; });
    return this.loaded;
  }

  list(): DbTab[] {
    return [...this.items];
  }

  /** Run writes one at a time, each starting from the state the previous one left. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => { await this.ready(); return fn(); });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async commit(next: DbTab[]): Promise<void> {
    await this.store.save(next);
    this.items = next;
    this.onChange();
  }

  private consoleTitle(dataSourceId: string): string {
    const used = new Set(this.items.filter((t) => t.kind === 'console' && t.dataSourceId === dataSourceId).map((t) => t.title));
    let n = 1;
    while (used.has(`Console ${n}`)) n++;
    return `Console ${n}`;
  }

  open(req: DbOpenTabRequest, dataSourceExists: boolean): Promise<DbOpenTabResult> {
    return this.locked(async () => {
      const { dataSourceId, kind, schema, table } = req ?? ({} as DbOpenTabRequest);
      if (kind !== 'table' && kind !== 'console') return { ok: false, status: 400, error: 'Invalid tab kind.' } as const;
      // Shape check through the store's rules, with a placeholder title.
      const probe: DbTab = { id: 'probe', dataSourceId, kind, title: kind === 'table' ? String(table) : 'Console', schema, table, createdAt: 0 };
      const invalid = validateDbTab(probe);
      if (invalid) return { ok: false, status: 400, error: invalid } as const;
      if (!dataSourceExists) return { ok: false, status: 404, error: 'Data source not found.' } as const;

      if (kind === 'table') {
        const existing = this.items.find((t) => t.kind === 'table' && t.dataSourceId === dataSourceId && t.schema === schema && t.table === table);
        if (existing) return { ok: true, tab: existing, created: false } as const;
      }
      const tab: DbTab = kind === 'table'
        ? { id: this.newId(), dataSourceId, kind, title: table as string, schema, table, createdAt: this.now() }
        : { id: this.newId(), dataSourceId, kind, title: this.consoleTitle(dataSourceId), createdAt: this.now() };
      await this.commit([...this.items, tab]);
      return { ok: true, tab, created: true } as const;
    });
  }

  close(tabId: string): Promise<boolean> {
    return this.locked(async () => {
      if (!this.items.some((t) => t.id === tabId)) return false;
      await this.commit(this.items.filter((t) => t.id !== tabId));
      return true;
    });
  }

  removeForDataSource(dataSourceId: string): Promise<void> {
    return this.locked(async () => {
      if (!this.items.some((t) => t.dataSourceId === dataSourceId)) return;
      await this.commit(this.items.filter((t) => t.dataSourceId !== dataSourceId));
    });
  }
}
