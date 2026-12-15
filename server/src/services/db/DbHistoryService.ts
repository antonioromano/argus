import { randomUUID } from 'crypto';
import type { DbHistoryEntry } from '@argus/shared';
import type { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import { DB_HISTORY_ERROR_MAX_CHARS, DB_HISTORY_MAX_PER_SOURCE, DB_HISTORY_SQL_MAX_CHARS } from './limits.js';

/** `list` returns at most this many entries unless asked for another number. */
const DEFAULT_LIST_LIMIT = 200;

/**
 * A quoted SQL string literal: single or double quotes, with backslash escapes and doubled
 * quotes inside (`'a\'b'`, `'a''b'`), so an escaped quote never ends the match early.
 */
const LIT = String.raw`(?:'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"\\]|\\[\s\S]|"")*")`;
const re = (prefix: string, suffix = '') => new RegExp(`(${prefix})${LIT}${suffix ? `(${suffix})` : ''}`, 'gi');

/** Each pattern keeps its first group, replaces the literal with '***', and keeps a closing group if any. */
const SECRET_PATTERNS: RegExp[] = [
  // CREATE / ALTER USER … IDENTIFIED [WITH plugin] BY|AS [PASSWORD] '…'
  re(String.raw`\bIDENTIFIED\s+(?:WITH\s+\S+\s+)?(?:BY|AS)\s+(?:PASSWORD\s+)?`),
  // ALTER USER … IDENTIFIED BY 'new' REPLACE 'old'
  re(String.raw`\bREPLACE\s+`),
  // PASSWORD('…') (MySQL 5.7 and older)
  re(String.raw`\bPASSWORD\s*\(\s*`, String.raw`\s*\)`),
  // SET PASSWORD [FOR user] = '…' (MySQL 8)
  re(String.raw`\bSET\s+PASSWORD\b[^=;]*=\s*`),
  // MASTER_PASSWORD = '…', SOURCE_PASSWORD='…' and any other *PASSWORD assignment
  re(String.raw`\b\w*PASSWORD\s*=\s*`),
];

/**
 * Best-effort redaction of password literals in SQL (G15): the literal after `IDENTIFIED BY`,
 * `REPLACE`, `PASSWORD(…)`, `SET PASSWORD … =` and `…PASSWORD =` becomes `'***'`. Other quoted
 * strings are left as they are.
 */
export function redactSqlSecrets(sql: string): string {
  let out = sql;
  for (const p of SECRET_PATTERNS) out = out.replace(p, (_m, pre: string, ...rest: unknown[]) => {
    const post = typeof rest[0] === 'string' ? rest[0] : '';
    return `${pre}'***'${post}`;
  });
  return out;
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

  ready(): Promise<void> {
    this.loaded ??= this.store.load().then((l) => { this.items = l; });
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
    const entry: DbHistoryEntry = {
      ...e,
      id: this.newId(),
      at: this.now(),
      sql: redactSqlSecrets(e.sql).slice(0, DB_HISTORY_SQL_MAX_CHARS),
    };
    if (e.error !== undefined) entry.error = redactSqlSecrets(e.error).slice(0, DB_HISTORY_ERROR_MAX_CHARS);
    return this.locked(async () => {
      let next = [...this.items, entry];
      const ofSource = next.filter((x) => x.dataSourceId === entry.dataSourceId);
      const excess = ofSource.length - DB_HISTORY_MAX_PER_SOURCE;
      if (excess > 0) {
        const drop = new Set(ofSource.slice(0, excess));
        next = next.filter((x) => !drop.has(x));
      }
      await this.commit(next);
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

  removeForDataSource(dataSourceId: string): Promise<void> {
    return this.locked(async () => {
      if (!this.items.some((x) => x.dataSourceId === dataSourceId)) return;
      await this.commit(this.items.filter((x) => x.dataSourceId !== dataSourceId));
    });
  }
}
