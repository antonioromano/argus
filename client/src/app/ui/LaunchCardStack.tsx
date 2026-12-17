import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useLaunches } from '../../hooks/useLaunches.js';
import { useDbWriteApprovals } from '../../hooks/useDbWriteApprovals.js';
import { useOverlaySuppression } from '../../hooks/useOverlaySuppression.js';
import { pushToast } from '../../components/primitives/index.js';
import { PendingLaunchCard } from './PendingLaunchCard.js';
import { PendingDbWriteCard } from './PendingDbWriteCard.js';
import { registerLaunchStack } from './launchFocus.js';

/** Distance from the window top: clears the WindowChrome toolbar. */
const STACK_TOP = 64;
const MAX_VISIBLE = 2;

/** Hides native terminal overlays under the stack for as long as it is shown.
 *  Live: tiles that register or reflow under it, window resizes (the stack is
 *  right-anchored, so it moves) and its own growth all re-evaluate the rect. */
function SuppressUnder({ stack }: { stack: RefObject<HTMLDivElement | null> }) {
  useOverlaySuppression(() => {
    const r = stack.current?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  }, { live: true, observe: stack });
  return null;
}

const SR_ONLY: CSSProperties = {
  position: 'absolute', width: 1, height: 1, padding: 0, margin: 'calc(-1 * var(--s-px))', overflow: 'hidden',
  clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
};

/** Pending approvals for this window, in one fixed stack: agent DB writes first (oldest first: the
 *  agent is waiting on each), then launches. Both count toward MAX_VISIBLE. */
export function LaunchCardStack() {
  const { pending, approve, discard } = useLaunches();
  const writes = useDbWriteApprovals();
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => window.electronLaunch?.onToast((t) => pushToast(t.message, t.tone)), []);
  // File → Review Pending Launch focuses this stack (one per window).
  useEffect(() => registerLaunchStack(ref.current));

  const dbCards = [...writes.pending].sort((a, b) => a.receivedAt - b.receivedAt);
  const total = dbCards.length + pending.length;
  if (total === 0) return null;
  const cards = [
    ...dbCards.map((v) => ({ kind: 'db' as const, v })),
    ...pending.map((v) => ({ kind: 'launch' as const, v })),
  ];
  const visible = expanded ? cards : cards.slice(0, MAX_VISIBLE);
  const hidden = total - visible.length;
  // Announce the newest request in one sentence, not the whole stack's content.
  const newest = cards.reduce((a, b) => (b.v.receivedAt > a.v.receivedAt ? b : a));
  const announce = newest.kind === 'db'
    ? `Database write request from ${newest.v.requestedBy}`
    : `Launch request: ${newest.v.agent} in ${newest.v.folder}`;

  return (
    <div
      ref={ref}
      aria-label="Pending approvals"
      style={{ position: 'fixed', top: STACK_TOP, right: 16, zIndex: 'var(--z-pop)' as unknown as number, display: 'flex', flexDirection: 'column', gap: 'var(--s-2)', maxHeight: `calc(100vh - ${STACK_TOP}px - 16px)`, overflowY: 'auto' }}
    >
      <SuppressUnder stack={ref} />
      <div aria-live="assertive" style={SR_ONLY}>{announce}</div>
      {visible.map((c, i) => (c.kind === 'db'
        ? <PendingDbWriteCard key={c.v.id} view={c.v} index={i} onApprove={writes.approve} onDeny={writes.deny} />
        : <PendingLaunchCard key={c.v.id} view={c.v} index={i} onApprove={approve} onDiscard={discard} />))}
      {hidden > 0 && (
        <button type="button" onClick={() => setExpanded(true)} style={{ alignSelf: 'flex-end', fontSize: 'var(--t-xs)' }}>
          +{hidden} more
        </button>
      )}
    </div>
  );
}
