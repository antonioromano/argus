import type { DbWriteChangedHint, PendingDbWriteView } from '@argus/shared';

export interface DbWriteAttentionDeps {
  /** Sends `dbwrite:changed` (with its hint) to the window. */
  send(windowId: string, hint: DbWriteChangedHint | undefined): void;
  /** True while any Argus window has focus. */
  appFocused(): boolean;
  /** Dock bounce (informational): asks for attention without activating Argus. */
  requestAttention(): void;
}

/**
 * The DB write gate's `changed` for main. Unlike a launch card (the user just clicked a link
 * aimed at Argus), a DB write card is agent-initiated: bringing Argus forward on each one would
 * let an agent's retries keep stealing focus and invite stray clicks. So a new card never focuses
 * or raises a window. In the background it bounces the dock; the gate's notifyIfBackground posts
 * the notification. A hidden window gets the card when it is shown (`dbwrite:list` refreshes).
 */
export function dbWriteChanged(deps: DbWriteAttentionDeps) {
  return (windowId: string, reason: 'added' | 'updated' | 'expired', view?: PendingDbWriteView): void => {
    if (reason === 'added' && !deps.appFocused()) deps.requestAttention();
    const hint: DbWriteChangedHint | undefined = reason === 'expired' && view
      ? { expired: { id: view.id, requestedBy: view.requestedBy } }
      : undefined;
    deps.send(windowId, hint);
  };
}
