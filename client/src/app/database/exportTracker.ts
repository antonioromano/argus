import type { DbExportStatus } from '@argus/shared';
import { api, ApiError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { pushToast, type ToastTone } from '../../components/primitives/Toast.js';

/*
 * Databases beta: the window's running exports, polled in one place.
 *
 * An export outlives the panel that started it (ruling A): closing its tab, or a table tab
 * unmounting when another is shown, does not cancel it, and its finish or fail toast still comes.
 * Panels only read the progress of their own export (by key: the tab's run store).
 *
 * Every 500 ms while anything runs, each running export's status is fetched, one round at a
 * time. Done → a toast with Reveal in Finder (by export id: the renderer never holds a path);
 * error → toastError; cancelled → nothing. An id the server no longer knows (404: finished
 * statuses are kept 10 min) is dropped silently (ruling B). Polling stops when nothing runs and
 * when the window unloads.
 */

export const EXPORT_POLL_MS = 500;
export const EXPORT_FAILED = 'Couldn’t export';

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The done toast: rows and file, then what was cut or changed (any of which makes it a warning). */
export function exportDoneMessage(s: DbExportStatus): { text: string; tone: ToastTone } {
  const head = `Exported ${plural(s.rows, 'row', 'rows')} to ${s.fileName}`;
  const notes: string[] = [];
  const cut = s.truncatedCells ?? 0;
  if (cut > 0) notes.push(`${plural(cut, 'value was', 'values were')} written cut at 64 KB.`);
  if (s.warning) notes.push(s.warning);
  return notes.length > 0 ? { text: `${head}. ${notes.join(' ')}`, tone: 'warn' } : { text: head, tone: 'ok' };
}

/** Tells the user how a finished export ended; a cancelled one says nothing. */
export function announceExport(s: DbExportStatus): void {
  if (s.state === 'done') {
    const { text, tone } = exportDoneMessage(s);
    pushToast(text, tone, {
      action: {
        label: 'Reveal in Finder',
        run: () => api.revealDbExport(s.id).catch((err: unknown) => { toastError(err, 'Couldn’t show the file'); }),
      },
    });
  } else if (s.state === 'error') {
    toastError(new Error(s.error ?? 'The export failed.'), EXPORT_FAILED);
  }
}

const isGone = (err: unknown) => err instanceof ApiError && err.status === 404;

export class DbExportTracker {
  /** Running exports by id, with the key of the panel that started each. */
  private entries = new Map<string, { status: DbExportStatus; key: object }>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private unloadHooked = false;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** The running export a panel started, or null. */
  forKey(key: object): DbExportStatus | null {
    for (const e of this.entries.values()) if (e.key === key) return e.status;
    return null;
  }

  /** Follows an export the server has started, until it ends. */
  track(status: DbExportStatus, key: object): void {
    if (status.state !== 'running') { announceExport(status); return; }
    this.entries.set(status.id, { status, key });
    this.hookUnload();
    this.emit();
    this.schedule();
  }

  /**
   * Cancels an export. It stays shown until the server answers; then a fresh status says how it
   * ended: an export that finished first gets its toast, a cancelled or unknown one ends quietly.
   */
  async cancel(id: string): Promise<void> {
    if (!this.entries.has(id)) return;
    try {
      await api.cancelDbExport(id);
    } catch (err) {
      if (!isGone(err)) { toastError(err, 'Couldn’t cancel the export'); return; }
    }
    if (!this.entries.has(id)) return; // a poll already ended it (and said so)
    this.remove(id);
    let s: DbExportStatus | null = null;
    try { s = await api.getDbExport(id); } catch { /* gone: nothing to say */ }
    if (s && (s.state === 'done' || s.state === 'error')) announceExport(s);
  }

  /** Stops polling and forgets every export (the window is unloading). */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.entries.clear();
    this.emit();
  }

  private remove(id: string): void {
    if (this.entries.delete(id)) this.emit();
  }

  private emit(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private hookUnload(): void {
    if (this.unloadHooked || typeof window === 'undefined') return;
    this.unloadHooked = true;
    window.addEventListener('pagehide', () => this.stop());
  }

  private schedule(): void {
    if (this.timer || this.polling || this.entries.size === 0) return;
    this.timer = setTimeout(() => { this.timer = null; void this.poll(); }, EXPORT_POLL_MS);
  }

  private async poll(): Promise<void> {
    this.polling = true;
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map(async (id) => {
      let s: DbExportStatus;
      try {
        s = await api.getDbExport(id);
      } catch (err) {
        if (!this.entries.has(id)) return;
        this.remove(id);
        if (!isGone(err)) toastError(err, EXPORT_FAILED);
        return;
      }
      const entry = this.entries.get(id);
      if (!entry) return;
      if (s.state === 'running') {
        entry.status = s;
        this.emit();
      } else {
        this.remove(id);
        announceExport(s);
      }
    }));
    this.polling = false;
    this.schedule();
  }
}

/** This window's exports. */
export const dbExports = new DbExportTracker();
