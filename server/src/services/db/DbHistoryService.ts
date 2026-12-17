import { randomUUID } from 'crypto';
import type { DbHistoryEntry } from '@argus/shared';
import type { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import { DB_HISTORY_ERROR_MAX_CHARS, DB_HISTORY_MAX_PER_SOURCE, DB_HISTORY_SQL_MAX_CHARS } from './limits.js';
import { redactErrorSecrets, redactSqlSecrets } from './redactSql.js';

/** `list` returns at most this many entries unless asked for another number. */
const DEFAULT_LIST_LIMIT = 200;

/** Cuts the SQL and error to their limits; redaction has already run on both. */
function limitText(e: DbHistoryEntry): DbHistoryEntry {
  const out = { ...e, sql: e.sql.slice(0, DB_HISTORY_SQL_MAX_CHARS) };
  if (e.error !== undefined) out.error = e.error.slice(0, DB_HISTORY_ERROR_MAX_CHARS);
  return out;
}

/** Keeps the newest DB_HISTORY_MAX_PER_SOURCE of each source (or of `only`), in order. */
function capPerSource(entries: DbHistoryEntry[], only?: string): DbHistoryEntry[] {
  const seen = new Map<string, number>();
  const keep: boolean[] = new Array(entries.length);
  for (let i = entries.length - 1; i >= 0; i--) {
    const ds = entries[i].dataSourceId;
    const n = (seen.get(ds) ?? 0) + 1;
    seen.set(ds, n);
    keep[i] = (only !== undefined && ds !== only) || n <= DB_HISTORY_MAX_PER_SOURCE;
  }
  return entries.filter((_, i) => keep[i]);
}

/**
 * Agent statement history, per data source (newest last in memory and on disk). Every write
 * runs through one promise chain, so concurrent appends from parallel agent calls each start
 * from the state the previous one left and none is lost. Each append redacts, then truncates
 * (so a cut never leaves half a secret behind), then caps that source at
 * DB_HISTORY_MAX_PER_SOURCE (the oldest go first) and rewrites the file atomically.
 */
export class DbHistoryService {
  private items: DbHistoryEntry[] = [];
  private loaded: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private store: DbHistoryStore;
  private now: () => number;
  private newId: () => string;

  constructor(deps: { store: DbHistoryStore; now?: () => number; newId?: () => string }) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /** Loads the file and re-applies the limits to it (a hand-edited or older file is capped too). */
  ready(): Promise<void> {
    this.loaded ??= this.store.load().then((l) => { this.items = capPerSource(l.map(limitText)); });
    return this.loaded;
  }

  /** Run writes one at a time, each starting from the state the previous one left. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => { await this.ready(); return fn(); });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Saves first: a failed write rejects and leaves memory as it was. */
  private async commit(next: DbHistoryEntry[]): Promise<void> {
    await this.store.save(next);
    this.items = next;
  }

  append(e: Omit<DbHistoryEntry, 'id' | 'at'>): Promise<void> {
    // Only the entry's own fields, so a caller's extra keys never reach memory, disk or GET /history.
    const entry: DbHistoryEntry = {
      id: this.newId(), dataSourceId: e.dataSourceId, at: this.now(), source: e.source,
      sessionId: e.sessionId, sessionName: e.sessionName,
      sql: redactSqlSecrets(e.sql), kind: e.kind, outcome: e.outcome,
    };
    if (e.rowCount !== undefined) entry.rowCount = e.rowCount;
    if (e.affectedRows !== undefined) entry.affectedRows = e.affectedRows;
    if (e.error !== undefined) entry.error = redactErrorSecrets(e.error, e.sql);
    const limited = limitText(entry);
    return this.locked(async () => {
      await this.commit(capPerSource([...this.items, limited], limited.dataSourceId));
    });
  }

  /** Newest first. */
  list(dataSourceId: string, limit = DEFAULT_LIST_LIMIT): DbHistoryEntry[] {
    const out: DbHistoryEntry[] = [];
    for (let i = this.items.length - 1; i >= 0 && out.length < limit; i--) {
      if (this.items[i].dataSourceId === dataSourceId) out.push({ ...this.items[i] });
    }
    return out;
  }

  /** Drops the entries of every data source not in `keep` (a delete whose cleanup failed). Writes only on a change. */
  prune(keep: Iterable<string>): Promise<void> {
    const ids = new Set(keep);
    return this.locked(async () => {
      if (this.items.every((x) => ids.has(x.dataSourceId))) return;
      await this.commit(this.items.filter((x) => ids.has(x.dataSourceId)));
    });
  }

  removeForDataSource(dataSourceId: string): Promise<void> {
    return this.locked(async () => {
      if (!this.items.some((x) => x.dataSourceId === dataSourceId)) return;
      await this.commit(this.items.filter((x) => x.dataSourceId !== dataSourceId));
    });
  }
}
