import { readFileSync } from 'fs';
import { atomicWrite } from '../utils/atomicWrite.js';

/**
 * A console transaction that is open right now. Left behind by a crash (or a kill), it means
 * MySQL rolled that transaction back: the next launch reports it once. Never SQL, rows or secrets.
 */
export interface DbTxMarker { tabId: string; dataSourceName: string; since: number }

const isMarker = (v: unknown): v is DbTxMarker => {
  const m = v as DbTxMarker;
  return !!m && typeof m === 'object'
    && typeof m.tabId === 'string' && m.tabId.length > 0
    && typeof m.dataSourceName === 'string'
    && Number.isFinite(m.since);
};

/** Copy only the marker keys: nothing a caller adds ever reaches disk. */
const strip = (m: DbTxMarker): DbTxMarker => ({ tabId: m.tabId, dataSourceName: m.dataSourceName, since: m.since });

/** `<dataDir>/dbtx.json`: the console transactions open now (see `DbTxMarker`). */
export class DbTxMarkerStore {
  constructor(private filePath: string) {}

  /** Read once at startup. A missing or unreadable file is no markers. */
  load(): DbTxMarker[] {
    try {
      const data: unknown = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(data) ? data.filter(isMarker).map(strip) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[DbTxMarkerStore] load failed:', err);
      return [];
    }
  }

  async save(markers: DbTxMarker[]): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(markers.map(strip), null, 2));
  }
}
