import type { DbConsoleState, DbTab } from '@argus/shared';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import { CONSOLE_TEXT_MAX_BYTES } from './limits.js';

export const CONSOLE_TEXT_MESSAGES = {
  otherWindow: 'This console is open in another window.',
  tooLong: 'This console is too long to save (256 KB at most).',
  notFound: 'Console not found.',
} as const;

export type ConsoleSaveResult = { ok: true } | { ok: false; status: 404 | 409 | 413; error: string };

/** The open tabs, to tell a console's text from an orphan's. */
export interface ConsoleTabsView { ready(): Promise<void>; list(): DbTab[] }

/**
 * Console text (persisted) and console ownership (in memory: lost on restart).
 * Ownership is "last window wins": `claim` always takes the console; `save`
 * claims a console nobody owns and refuses one owned by another window.
 * Writes are serialized; `onChange` fires when an owner changes.
 */
export class ConsoleTextService {
  private texts: Record<string, string> = {};
  private owner = new Map<string, string>();
  private loaded: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private store: DbConsoleStore;
  private onChange: () => void;
  private tabs: ConsoleTabsView | null;

  /**
   * With `tabs`, text and owners of consoles that are not open are dropped (once loaded, and on
   * `sweep`), and a save for one is refused inside the write queue, so a PUT that passed its
   * route check just before a DELETE never writes the closed console's text back.
   */
  constructor(deps: { store: DbConsoleStore; onChange?: () => void; tabs?: ConsoleTabsView }) {
    this.store = deps.store;
    this.onChange = deps.onChange ?? (() => {});
    this.tabs = deps.tabs ?? null;
  }

  ready(): Promise<void> {
    this.loaded ??= (async () => {
      const [texts] = await Promise.all([this.store.load(), this.tabs?.ready()]);
      this.texts = texts;
      // Every write waits for ready(), so this one runs alone. A failed write keeps the
      // orphans until the next sweep rather than failing every request.
      try {
        await this.dropOrphans();
      } catch (err) {
        console.warn('[ConsoleTextService] dropping closed consoles\' text failed:', (err as Error)?.name ?? 'Error');
      }
    })();
    return this.loaded;
  }

  /** Drops the text and owner of every console that is not an open tab. */
  sweep(): Promise<void> {
    return this.locked(() => this.dropOrphans());
  }

  private isOpen(tabId: string): boolean {
    return !this.tabs || this.tabs.list().some((t) => t.id === tabId && t.kind === 'console');
  }

  private async dropOrphans(): Promise<void> {
    if (!this.tabs) return;
    const goneText = Object.keys(this.texts).filter((id) => !this.isOpen(id));
    if (goneText.length > 0) {
      const next = Object.fromEntries(Object.entries(this.texts).filter(([id]) => !goneText.includes(id)));
      await this.store.save(next);
      this.texts = next;
    }
    let ownersChanged = false;
    for (const id of [...this.owner.keys()]) {
      if (!this.isOpen(id)) ownersChanged = this.owner.delete(id) || ownersChanged;
    }
    if (ownersChanged) this.onChange();
  }

  get(tabId: string): DbConsoleState {
    return { text: Object.hasOwn(this.texts, tabId) ? this.texts[tabId] : '', owner: this.owner.get(tabId) ?? null };
  }

  ownerOf(tabId: string): string | undefined {
    return this.owner.get(tabId);
  }

  owners(): Record<string, string> {
    return Object.fromEntries(this.owner);
  }

  claim(tabId: string, windowId: string): void {
    if (this.owner.get(tabId) === windowId) return;
    this.owner.set(tabId, windowId);
    this.onChange();
  }

  /** One write at a time, each starting from the state the previous one left. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => { await this.ready(); return fn(); });
    this.chain = run.catch(() => undefined);
    return run;
  }

  save(tabId: string, windowId: string, text: string): Promise<ConsoleSaveResult> {
    return this.locked(async () => {
      // Checked in the queue: a close or a claim made while this save waited wins.
      if (!this.isOpen(tabId)) return { ok: false, status: 404, error: CONSOLE_TEXT_MESSAGES.notFound } as const;
      const current = this.owner.get(tabId);
      if (current !== undefined && current !== windowId) return { ok: false, status: 409, error: CONSOLE_TEXT_MESSAGES.otherWindow } as const;
      if (Buffer.byteLength(text, 'utf8') > CONSOLE_TEXT_MAX_BYTES) return { ok: false, status: 413, error: CONSOLE_TEXT_MESSAGES.tooLong } as const;
      const next = { ...this.texts, [tabId]: text };
      await this.store.save(next);
      this.texts = next;
      if (current === undefined) this.claim(tabId, windowId);
      return { ok: true } as const;
    });
  }

  /** Forget a closed console: its text and its owner. */
  remove(tabId: string): Promise<void> {
    return this.locked(async () => {
      if (Object.hasOwn(this.texts, tabId)) {
        const { [tabId]: _gone, ...rest } = this.texts;
        await this.store.save(rest);
        this.texts = rest;
      }
      if (this.owner.delete(tabId)) this.onChange();
    });
  }
}
