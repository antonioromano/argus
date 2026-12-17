import type { DbWriteApprovalRequest, DbWriteDecision, PendingDbWriteView } from '@argus/shared';

/**
 * Approval cards for an agent's write to a prod-colored data source (MCP db_execute).
 * A sibling of launchGate's MCP path: a pending map, expiry, abort withdraws the card,
 * a cap. No dedupe (two identical calls are two writes) and no "don't ask again":
 * every prod write is approved on its own.
 */
export const DB_WRITE_LIMITS = { maxPending: 3, expiryMs: 600_000 } as const;
/** The renderer arms Run this long after a card appears (client PendingLaunchCard's arming, the
 *  same value, pinned by check-dep-sync). Main refuses an earlier approve too, so a renderer that
 *  skips its arming still can't turn a stray click into a prod write. */
export const START_DELAY_MS = 1000;

/** The renderer matches this to skip an error toast (the card expired; its own toast explains). */
export const NO_SUCH_PENDING_WRITE = 'No such pending write';

export const DB_WRITE_MESSAGES = {
  denied: 'The user denied this statement in Argus.',
  expired: 'Nobody approved this statement in time.',
  cancelled: 'Cancelled.',
  tooMany: 'Too many database writes are waiting for approval in Argus.',
  noSuch: NO_SUCH_PENDING_WRITE,
  tooSoon: 'Too soon to approve: the request just arrived.',
} as const;

export interface DbWriteGateDeps {
  now(): number;
  newId(): string;
  targetWindow(): string;
  /** Pending cards of `windowId` changed. `added` = a card appeared; `expired` = `view` left
   *  because nobody answered it in time (tick); `updated` = approved, denied, withdrawn, rehomed. */
  changed(windowId: string, reason: 'added' | 'updated' | 'expired', view?: PendingDbWriteView): void;
  notifyIfBackground(view: PendingDbWriteView, windowId: string): void;
}

export interface DbWriteGate {
  /** Resolves once the user approves or denies the card, it expires, or `signal` aborts. */
  request(req: DbWriteApprovalRequest, signal?: AbortSignal): Promise<DbWriteDecision>;
  list(windowId: string): PendingDbWriteView[];
  approve(id: string): DbWriteDecision;
  deny(id: string): void;
  tick(): void;
  windowOf(id: string): string | undefined;
  rehome(closedWindowId: string): void;
}

interface Entry { view: PendingDbWriteView; windowId: string; resolve(d: DbWriteDecision): void }

export function createDbWriteGate(deps: DbWriteGateDeps): DbWriteGate {
  const entries = new Map<string, Entry>();

  /** Removes the card and answers its waiter. False when it was already settled. */
  const settle = (id: string, d: DbWriteDecision, expired = false): boolean => {
    const e = entries.get(id);
    if (!e) return false;
    entries.delete(id);
    e.resolve(d);
    if (expired) deps.changed(e.windowId, 'expired', { ...e.view });
    else deps.changed(e.windowId, 'updated');
    return true;
  };
  const isExpired = (e: Entry) => deps.now() - e.view.receivedAt > DB_WRITE_LIMITS.expiryMs;

  return {
    request(req, signal) {
      if (signal?.aborted) return Promise.resolve({ ok: false, error: DB_WRITE_MESSAGES.cancelled });
      // One cap across every source and window: a runaway agent can't stack up cards.
      if (entries.size >= DB_WRITE_LIMITS.maxPending) return Promise.resolve({ ok: false, error: DB_WRITE_MESSAGES.tooMany });
      const windowId = deps.targetWindow();
      const view: PendingDbWriteView = {
        id: deps.newId(), dataSourceName: req.dataSourceName, target: req.target,
        statement: req.statement, requestedBy: req.requester.name, receivedAt: deps.now(),
      };
      return new Promise<DbWriteDecision>((resolve) => {
        entries.set(view.id, { view, windowId, resolve });
        // The caller went away (Esc in the agent, client timeout, the source closed):
        // withdraw the card rather than let a later click approve a write nobody runs.
        signal?.addEventListener('abort', () => { settle(view.id, { ok: false, error: DB_WRITE_MESSAGES.cancelled }); }, { once: true });
        deps.changed(windowId, 'added');
        deps.notifyIfBackground({ ...view }, windowId);
      });
    },

    list(windowId) {
      return [...entries.values()].filter((e) => e.windowId === windowId).map((e) => ({ ...e.view }));
    },

    approve(id) {
      const e = entries.get(id);
      if (!e) return { ok: false, error: DB_WRITE_MESSAGES.noSuch };
      // Not yet armed: refused, the card stays (the renderer's Run is disabled this long anyway).
      if (deps.now() - e.view.receivedAt < START_DELAY_MS) return { ok: false, error: DB_WRITE_MESSAGES.tooSoon };
      // Past its time but not yet ticked: the card is stale, the agent hears it expired.
      if (isExpired(e)) {
        settle(id, { ok: false, error: DB_WRITE_MESSAGES.expired });
        return { ok: false, error: DB_WRITE_MESSAGES.expired };
      }
      settle(id, { ok: true });
      return { ok: true };
    },

    deny(id) {
      settle(id, { ok: false, error: DB_WRITE_MESSAGES.denied });
    },

    tick() {
      for (const [id, e] of [...entries]) if (isExpired(e)) settle(id, { ok: false, error: DB_WRITE_MESSAGES.expired }, true);
    },

    windowOf: (id) => entries.get(id)?.windowId,

    rehome(closed) {
      let moved = false;
      for (const e of entries.values()) if (e.windowId === closed) { e.windowId = 'main'; moved = true; }
      if (moved) deps.changed('main', 'updated');
    },
  };
}
