import { useSyncExternalStore } from 'react';
import type { CopyFormat } from './copyFormats.js';

/*
 * Databases beta: the grid's copy format and "Copy with headers", kept in localStorage
 * `argus.dbCopy` for every grid in every window (global, not per window). A stored value that
 * isn't valid falls back to its default on its own: a bad format keeps a good headers flag.
 */

const KEY = 'argus.dbCopy';

export const COPY_FORMATS: readonly CopyFormat[] = ['tsv', 'csv', 'json', 'markdown', 'sql-insert', 'sql-update', 'lines'];

export interface CopyPrefs { format: CopyFormat; headers: boolean }
export interface CopyPrefsApi extends CopyPrefs {
  setFormat(f: CopyFormat): void;
  setHeaders(b: boolean): void;
}

const DEFAULTS: CopyPrefs = { format: 'tsv', headers: true };

function parse(raw: string | null): CopyPrefs {
  if (raw === null) return DEFAULTS;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return DEFAULTS; }
  if (typeof v !== 'object' || v === null) return DEFAULTS;
  const o = v as Record<string, unknown>;
  return {
    format: COPY_FORMATS.includes(o.format as CopyFormat) ? (o.format as CopyFormat) : DEFAULTS.format,
    headers: typeof o.headers === 'boolean' ? o.headers : DEFAULTS.headers,
  };
}

function readRaw(): string | null {
  try { return localStorage.getItem(KEY); } catch { return null; }
}

// The snapshot is re-parsed only when the stored text changes, so it stays referentially stable.
let lastRaw: string | null | undefined;
let snapshot: CopyPrefs = DEFAULTS;
function getSnapshot(): CopyPrefs {
  const raw = readRaw();
  if (raw !== lastRaw) { lastRaw = raw; snapshot = parse(raw); }
  return snapshot;
}

const listeners = new Set<() => void>();
function notify() { for (const l of [...listeners]) l(); }
function onStorage(e: StorageEvent) { if (e.key === null || e.key === KEY) notify(); }

function subscribe(l: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(l);
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function write(next: CopyPrefs) {
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage full or off: keep the old value */ }
  notify();
}

function setFormat(format: CopyFormat) { write({ ...getSnapshot(), format }); }
function setHeaders(headers: boolean) { write({ ...getSnapshot(), headers }); }

export function useCopyPrefs(): CopyPrefsApi {
  const prefs = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULTS);
  return { ...prefs, setFormat, setHeaders };
}
