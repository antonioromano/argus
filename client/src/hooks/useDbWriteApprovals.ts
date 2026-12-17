import { useCallback, useEffect, useState } from 'react';
import type { DbWriteChangedHint, DbWriteDecision, PendingDbWriteView } from '@argus/shared';
import { pushToast } from '../components/primitives/Toast.js';

/** Main's answer to approving a card it no longer holds (electron dbWriteGate; check-dep-sync pins it). */
export const NO_SUCH_PENDING_WRITE = 'No such pending write';

/** Agent writes to prod data sources waiting for THIS window's approval. State lives in Electron
 *  main; `dbwrite:changed` is a hint to re-read it (like useLaunches). A hint naming an expired
 *  card toasts it: the card just vanished and the agent was told nobody answered. */
export function useDbWriteApprovals(): {
  pending: PendingDbWriteView[];
  approve(id: string): Promise<DbWriteDecision>;
  deny(id: string): Promise<void>;
} {
  const bridge = typeof window !== 'undefined' ? window.electronDbWrite : undefined;
  const [pending, setPending] = useState<PendingDbWriteView[]>([]);
  const refresh = useCallback(() => { void bridge?.list().then(setPending).catch(() => {}); }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    refresh();
    return bridge.onChanged((hint?: DbWriteChangedHint) => {
      if (hint?.expired) pushToast(`Database write request from ${hint.expired.requestedBy} expired.`, 'warn');
      refresh();
    });
  }, [bridge, refresh]);

  const approve = useCallback(async (id: string): Promise<DbWriteDecision> => {
    if (!bridge) return { ok: false, error: 'Unavailable' };
    try { return await bridge.approve(id); }
    catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  }, [bridge]);
  const deny = useCallback((id: string) => (bridge ? bridge.deny(id) : Promise.resolve()), [bridge]);
  return { pending, approve, deny };
}
