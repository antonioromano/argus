import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { pendingCount } from './editModel.js';
import type { EditStore } from './editStore.js';
import type { RunStore } from './runStore.js';
import { changesLabel, SAVING_MESSAGE } from './useGridEdits.js';

/*
 * Databases beta (Plan 4): pending grid changes are never lost silently. Every action that would
 * drop them (a new run of the tab, Refresh, a filter or sort, closing the tab, Disconnect, a
 * reconnecting save of the data source, turning the beta off) goes through `guard`: it runs at
 * once when nothing is pending, else after an AlertSheet whose focus starts on Cancel. Losing the
 * changes can't be undone, so it is asked, never toasted. A Load more keeps the run (and its
 * edits), so it isn't guarded.
 *
 * A Submit in flight in scope refuses the action (SAVING_MESSAGE): its answer is about exactly
 * the edits it sent. The sheet's Discard checks again (a Submit may have started meanwhile); one
 * that finished meanwhile leaves nothing pending, and the action simply runs, once.
 *
 * Not guarded, by design: a tab closed in another window, a data source deleted or changed in
 * another window, and the registry being rebuilt (beta off elsewhere, a new socket or window id)
 * drop their edits without asking: nothing in this window started them.
 */

export const REPLACE_MESSAGE = 'The rows will be replaced, so these changes will be lost.';
export const CLOSE_TAB_MESSAGE = 'Closing the tab loses these changes.';
export const DISCONNECT_MESSAGE = 'Disconnecting loses these changes.';
export const BETA_OFF_MESSAGE = 'Turning off the Databases beta loses these changes.';
export const RECONNECT_MESSAGE = 'Saving reconnects, so these changes will be lost.';

export interface GuardOptions {
  /** The changes at stake, read when asked and again on Discard; default: the hook's `count`. */
  count?: () => number;
  /** A Submit is in flight in scope; default: the hook's `submitting`. */
  submitting?: () => boolean;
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

/** A Submit of a result of the store's current run is in flight. */
export function submittingInRun(store: RunStore, edits: ((runId: string, index: number) => EditStore) | undefined): boolean {
  if (!edits) return false;
  const { runId, results } = store.getSnapshot();
  if (runId === null) return false;
  return results.some((r) => r.status === 'rows' && edits(runId, r.index).getSnapshot().submitting);
}

interface Asking {
  n: number; message: string; action: () => void; onCancel?: () => void; submitting: () => boolean;
  /** Runs its argument the first time only: a second click (before the sheet unmounts) does nothing. */
  once(f: () => void): void;
}

function onceOnly(): (f: () => void) => void {
  let done = false;
  return (f) => { if (done) return; done = true; f(); };
}

const NEVER = () => false;
const refuse = (onCancel?: () => void) => { pushToast(SAVING_MESSAGE, 'warn'); onCancel?.(); };

export function useDiscardGuard(count: () => number, submitting: () => boolean = NEVER): DiscardGuard {
  const scope = useRef({ count, submitting });
  useEffect(() => { scope.current = { count, submitting }; });
  const [asking, setAsking] = useState<Asking | null>(null);
  // Read by guard (an event handler) only; the sheet's buttons use the state.
  const askingRef = useRef<Asking | null>(null);
  useEffect(() => { askingRef.current = asking; }, [asking]);

  const guard = useCallback((action: () => void, options: GuardOptions = {}) => {
    const busy = options.submitting ?? scope.current.submitting;
    if (busy()) { refuse(options.onCancel); return; }
    const n = (options.count ?? scope.current.count)();
    if (n <= 0) { action(); return; }
    // One question at a time: an earlier one still open counts as cancelled.
    const before = askingRef.current;
    const next: Asking = { n, message: options.message ?? REPLACE_MESSAGE, action, onCancel: options.onCancel, submitting: busy, once: onceOnly() };
    askingRef.current = next;
    setAsking(next);
    before?.once(() => before.onCancel?.());
  }, []);

  const confirm = useCallback(() => {
    setAsking(null);
    asking?.once(() => {
      // A Submit started while the sheet was open: its answer decides what is left.
      if (asking.submitting()) refuse(asking.onCancel);
      else asking.action();
    });
  }, [asking]);
  const cancel = useCallback(() => {
    setAsking(null);
    asking?.once(() => asking.onCancel?.());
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
