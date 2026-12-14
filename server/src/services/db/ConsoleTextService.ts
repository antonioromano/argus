import type { DbConsoleState } from '@argus/shared';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import { CONSOLE_TEXT_MAX_BYTES } from './limits.js';

export const CONSOLE_TEXT_MESSAGES = {
  otherWindow: 'This console is open in another window.',
  tooLong: 'This console is too long to save (256 KB at most).',
} as const;

export type ConsoleSaveResult = { ok: true } | { ok: false; status: 409 | 413; error: string };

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

  constructor(deps: { store: DbConsoleStore; onChange?: () => void }) {
    this.store = deps.store;
    this.onChange = deps.onChange ?? (() => {});
  }

  ready(): Promise<void> {
    this.loaded ??= this.store.load().then((t) => { this.texts = t; });
    return this.loaded;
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
      // Checked in the queue: a claim made while this save waited wins.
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
