import { readFile, copyFile } from 'fs/promises';
import type { DbTab } from '@argus/shared';
import { atomicWrite } from '../utils/atomicWrite.js';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isName = (v: unknown): v is string => isStr(v) && v.length >= 1 && v.length <= 64;

/** First failing rule as a user-facing message, or null when valid. */
export function validateDbTab(v: unknown): string | null {
  const t = v as DbTab;
  if (!t || typeof t !== 'object') return 'Tab must be an object.';
  if (!isStr(t.id) || !ID_RE.test(t.id)) return 'Invalid tab id.';
  if (!isStr(t.dataSourceId) || !ID_RE.test(t.dataSourceId)) return 'Invalid data source id.';
  if (t.kind !== 'table' && t.kind !== 'console') return 'Invalid tab kind.';
  if (!isName(t.title)) return 'Title must be 1 to 64 characters.';
  if (!Number.isFinite(t.createdAt)) return 'Invalid createdAt.';
  if (t.kind === 'table' && (!isName(t.schema) || !isName(t.table))) return 'A table tab needs a schema and table of 1 to 64 characters.';
  return null;
}

const isDbTab = (v: unknown): v is DbTab => validateDbTab(v) === null;

/** Copy only the DbTab keys: nothing a caller adds ever reaches disk. */
function strip(t: DbTab): DbTab {
  const out: DbTab = { id: t.id, dataSourceId: t.dataSourceId, kind: t.kind, title: t.title, createdAt: t.createdAt };
  if (t.kind === 'table') { out.schema = t.schema; out.table = t.table; }
  return out;
}

/** Open database tabs (global, not per window). Tabs reference data sources by id; no secrets live here. */
export class DbTabStore {
  constructor(private filePath: string) {}

  async load(): Promise<DbTab[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf-8'));
      if (!Array.isArray(data)) {
        console.warn('[DbTabStore] file is not an array; backing up');
        await this.backup();
        return [];
      }
      const valid = data.filter(isDbTab);
      if (valid.length !== data.length) {
        console.warn(`[DbTabStore] dropped ${data.length - valid.length} invalid entries; backing up`);
        await this.backup();
      }
      return valid.map(strip);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      console.warn('[DbTabStore] load failed:', err);
      // Unparseable: keep a copy before the next save() overwrites it with [].
      if (err instanceof SyntaxError) await this.backup();
      return [];
    }
  }

  private async backup(): Promise<void> {
    await copyFile(this.filePath, `${this.filePath}.bak`).catch((e) => console.warn('[DbTabStore] backup failed:', e));
  }

  async save(tabs: DbTab[]): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(tabs.map(strip), null, 2));
  }
}
