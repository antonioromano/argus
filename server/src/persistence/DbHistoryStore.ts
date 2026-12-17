import { readFile, copyFile } from 'fs/promises';
import type { DbHistoryEntry } from '@argus/shared';
import { atomicWrite } from '../utils/atomicWrite.js';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isOptCount = (v: unknown): boolean => v === undefined || (typeof v === 'number' && Number.isFinite(v));
const KINDS = new Set(['read', 'write']);
const OUTCOMES = new Set(['ok', 'error', 'denied']);

/** True when `v` has every DbHistoryEntry field with the right shape. */
function isDbHistoryEntry(v: unknown): v is DbHistoryEntry {
  const e = v as DbHistoryEntry;
  return !!e && typeof e === 'object'
    && isStr(e.id) && ID_RE.test(e.id)
    && isStr(e.dataSourceId) && ID_RE.test(e.dataSourceId)
    && Number.isFinite(e.at)
    && e.source === 'agent'
    && isStr(e.sessionId) && isStr(e.sessionName) && isStr(e.sql)
    && KINDS.has(e.kind) && OUTCOMES.has(e.outcome)
    && isOptCount(e.rowCount) && isOptCount(e.affectedRows)
    && (e.error === undefined || isStr(e.error));
}

/** Copy only the DbHistoryEntry keys: nothing a caller adds ever reaches disk. */
function strip(e: DbHistoryEntry): DbHistoryEntry {
  const out: DbHistoryEntry = {
    id: e.id, dataSourceId: e.dataSourceId, at: e.at, source: e.source, sessionId: e.sessionId, sessionName: e.sessionName,
    sql: e.sql, kind: e.kind, outcome: e.outcome,
  };
  if (e.rowCount !== undefined) out.rowCount = e.rowCount;
  if (e.affectedRows !== undefined) out.affectedRows = e.affectedRows;
  if (e.error !== undefined) out.error = e.error;
  return out;
}

/**
 * Agent statement history for every data source, oldest first. The SQL is redacted and capped
 * by DbHistoryService before it gets here; no connection secrets live in this file.
 */
export class DbHistoryStore {
  constructor(private filePath: string) {}

  async load(): Promise<DbHistoryEntry[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf-8'));
      if (!Array.isArray(data)) {
        console.warn('[DbHistoryStore] file is not an array; backing up');
        await this.backup();
        return [];
      }
      const valid = data.filter(isDbHistoryEntry);
      if (valid.length !== data.length) {
        console.warn(`[DbHistoryStore] dropped ${data.length - valid.length} invalid entries; backing up`);
        await this.backup();
      }
      return valid.map(strip);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      console.warn('[DbHistoryStore] load failed:', err);
      // Unparseable: keep a copy before the next save() overwrites it.
      if (err instanceof SyntaxError) await this.backup();
      return [];
    }
  }

  private async backup(): Promise<void> {
    await copyFile(this.filePath, `${this.filePath}.bak`).catch((e) => console.warn('[DbHistoryStore] backup failed:', e));
  }

  async save(entries: DbHistoryEntry[]): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(entries.map(strip)));
  }
}
