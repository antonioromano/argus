import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { pendingCount } from './editModel.js';
import type { EditStore } from './editStore.js';
import type { RunStore } from './runStore.js';
import { changesLabel } from './useGridEdits.js';

/*
 * Databases beta (Plan 4): pending grid changes are never lost silently. Every action that would
 * drop them (a new run of the tab, Refresh, closing the tab, Disconnect, turning the beta off)
 * goes through `guard`: it runs at once when nothing is pending, else after an AlertSheet whose
 * focus starts on Cancel. Losing the changes can't be undone, so it is asked, never toasted.
 * A Load more keeps the run (and its edits), so it isn't guarded.
 */

export const REPLACE_MESSAGE = 'The rows will be replaced, so these changes will be lost.';
export const CLOSE_TAB_MESSAGE = 'Closing the tab loses these changes.';
export const DISCONNECT_MESSAGE = 'Disconnecting loses these changes.';
export const BETA_OFF_MESSAGE = 'Turning off the Databases beta loses these changes.';

export interface GuardOptions {
  /** The changes at stake; default: the hook's `count()`. */
  count?: number;
  /** The sheet's message; default REPLACE_MESSAGE. */
  message?: string;
  /** The question was answered Cancel (or replaced by another one). */
  onCancel?(): void;
}

export interface DiscardGuard {
  guard(action: () => void, options?: GuardOptions): void;
  /** The AlertSheet; render it once. */
  sheet: ReactNode;
}

/** The pending changes of every result of the store's current run. */
export function pendingInRun(store: RunStore, edits: ((runId: string, index: number) => EditStore) | undefined): number {
  if (!edits) return 0;
  const { runId, results } = store.getSnapshot();
  if (runId === null) return 0;
  return results.reduce((n, r) => (r.status === 'rows' ? n + pendingCount(edits(runId, r.index).getSnapshot().pending) : n), 0);
}

interface Asking { n: number; message: string; action: () => void; onCancel?: () => void }

export function useDiscardGuard(count: () => number): DiscardGuard {
  const countRef = useRef(count);
  useEffect(() => { countRef.current = count; });
  const [asking, setAsking] = useState<Asking | null>(null);
  // Read by guard (an event handler) only; the sheet's buttons use the state.
  const askingRef = useRef<Asking | null>(null);
  useEffect(() => { askingRef.current = asking; }, [asking]);

  const guard = useCallback((action: () => void, options: GuardOptions = {}) => {
    const n = options.count ?? countRef.current();
    if (n <= 0) { action(); return; }
    // One question at a time: an earlier one still open counts as cancelled.
    const before = askingRef.current;
    const next = { n, message: options.message ?? REPLACE_MESSAGE, action, onCancel: options.onCancel };
    askingRef.current = next;
    setAsking(next);
    before?.onCancel?.();
  }, []);

  const confirm = useCallback(() => {
    setAsking(null);
    asking?.action();
  }, [asking]);
  const cancel = useCallback(() => {
    setAsking(null);
    asking?.onCancel?.();
  }, [asking]);

  const sheet = createElement(AlertSheet, {
    isOpen: asking !== null,
    title: `Discard ${changesLabel(asking?.n ?? 0)}?`,
    message: asking?.message ?? '',
    confirmLabel: 'Discard changes',
    confirmDestructive: true,
    focusCancel: true,
    onConfirm: confirm,
    onCancel: cancel,
  });
  return { guard, sheet };
}
