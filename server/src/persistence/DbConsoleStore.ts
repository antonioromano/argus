import { readFile, copyFile } from 'fs/promises';
import { atomicWrite } from '../utils/atomicWrite.js';
import { CONSOLE_TEXT_MAX_BYTES } from '../services/db/limits.js';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

// Counted in characters on load, a looser bound than the byte cap saves enforce: text saved
// when the cap still counted characters loads (and shows "too long to save") instead of vanishing.
const validEntry = ([id, text]: [string, unknown]): boolean =>
  ID_RE.test(id) && typeof text === 'string' && text.length <= CONSOLE_TEXT_MAX_BYTES;

/** Console text by console tab id (`dbconsoles.json`). Only SQL text lives here, never secrets. */
export class DbConsoleStore {
  constructor(private filePath: string) {}

  async load(): Promise<Record<string, string>> {
    try {
      const data: unknown = JSON.parse(await readFile(this.filePath, 'utf-8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        console.warn('[DbConsoleStore] file is not an object; backing up');
        await this.backup();
        return {};
      }
      const entries = Object.entries(data as Record<string, unknown>);
      const valid = entries.filter(validEntry) as Array<[string, string]>;
      if (valid.length !== entries.length) {
        console.warn(`[DbConsoleStore] dropped ${entries.length - valid.length} invalid entries; backing up`);
        await this.backup();
      }
      return Object.fromEntries(valid);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      console.warn('[DbConsoleStore] load failed:', err);
      // Unparseable: keep a copy before the next save() overwrites it.
      if (err instanceof SyntaxError) await this.backup();
      return {};
    }
  }

  private async backup(): Promise<void> {
    await copyFile(this.filePath, `${this.filePath}.bak`).catch((e) => console.warn('[DbConsoleStore] backup failed:', e));
  }

  async save(texts: Record<string, string>): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(texts));
  }
}
