import { NO_EDITS, type PendingEdits } from './editModel.js';

/*
 * Databases beta (Plan 4): the pending grid changes of one result, as a plain store (no React;
 * the grid reads it through useSyncExternalStore). The window's DbRunRegistry owns one per
 * (tab, run, result index), so a console's edits survive a tab switch; a new run of the tab,
 * closing the tab, or the registry going away disposes it.
 */

/** A rolled-back Submit: `change` indexes the changeset sent, null when no single change failed. */
export interface EditFailure { change: number | null; message: string }
export interface EditState { pending: PendingEdits; submitting: boolean; failure: EditFailure | null }

const EMPTY_EDITS: EditState = Object.freeze({ pending: NO_EDITS, submitting: false, failure: null });

export class EditStore {
  private state: EditState = EMPTY_EDITS;
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  private readonly onSaved: (() => void) | undefined;

  /** `onSaved`: a Submit of this store was applied (the registry reports it as a write of the tab). */
  constructor(onSaved?: () => void) {
    this.onSaved = onSaved;
  }

  getSnapshot = (): EditState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /**
   * Changes the pending edits; any change clears the last failure (it described other edits).
   * Refused while a Submit runs: its answer (applied → reset, failed → a change index) is about
   * exactly the edits that were sent.
   */
  update(fn: (p: PendingEdits) => PendingEdits): void {
    if (this.disposed || this.state.submitting) return;
    const pending = fn(this.state.pending);
    if (pending === this.state.pending) return;
    this.set({ ...this.state, pending, failure: null });
  }

  setSubmitting(submitting: boolean): void {
    if (this.disposed || this.state.submitting === submitting) return;
    this.set({ ...this.state, submitting });
  }

  setFailure(failure: EditFailure | null): void {
    if (this.disposed || (failure === null && this.state.failure === null)) return;
    this.set({ ...this.state, failure });
  }

  /** No edits, not submitting, no failure. */
  reset(): void {
    if (this.disposed || this.state === EMPTY_EDITS) return;
    this.set(EMPTY_EDITS);
  }

  /**
   * A Submit was applied: the edits are now the table's rows. Resets, and reports the write so
   * the tab's data source forgets its table details (Copy as SQL UPDATE describes them again);
   * reported even after dispose.
   */
  saved(): void {
    // A Submit can be applied after its tab closed (the store is disposed): the write still
    // happened, so the data source must still forget its table details.
    if (!this.disposed) this.reset();
    this.onSaved?.();
  }

  /** The result is gone (its run was replaced, or its tab closed): edits are ignored. */
  isDisposed(): boolean {
    return this.disposed;
  }

  /** Registry: the result is gone. Empties the store (listeners see it) and ignores every later change. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.state !== EMPTY_EDITS) this.set(EMPTY_EDITS);
    this.listeners.clear();
  }

  private set(next: EditState): void {
    this.state = next;
    for (const fn of [...this.listeners]) fn();
  }
}
