import { useState } from 'react';
import type { DbWriteDecision, PendingDbWriteView } from '@argus/shared';
import { Button, Row, Stack, Text } from '../../components/primitives/index.js';
import { toastError } from '../../errors/toastError.js';
import { useArming } from './useArming.js';

interface Props {
  view: PendingDbWriteView;
  /** Position in the stack: Run re-arms when the card moves. */
  index?: number;
  onApprove: (id: string) => Promise<DbWriteDecision>;
  onDeny: (id: string) => Promise<void> | void;
}

/**
 * An agent's write to a prod data source, waiting for the user (MCP db_execute). The statement is
 * shown in full, as text, in its own scrolling block: approving a shortened statement would hide
 * what runs (the server caps it at 50k chars). Run arms like a launch card's Start (useArming).
 */
export function PendingDbWriteCard({ view, index = 0, onApprove, onDeny }: Props) {
  const { armed, isArmed } = useArming(index);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (!isArmed() || busy) return;
    setBusy(true);
    try {
      const res = await onApprove(view.id);
      if (!res.ok) toastError(new Error(res.error), 'Couldn’t approve the database write');
    } catch (err) {
      toastError(err, 'Couldn’t approve the database write');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="dbwrite-card"
      role="group"
      aria-label={`Database write request from ${view.requestedBy}`}
      style={{
        width: 460, maxHeight: '70vh', display: 'flex', flexDirection: 'column',
        background: 'var(--bg-2)', border: '1px solid var(--line-2)', borderRadius: 'var(--r-3)',
        boxShadow: '0 8px 24px rgba(0,0,0,.35)',
      }}
    >
      <Stack gap={2} style={{ padding: 'var(--s-3) var(--s-4)', minHeight: 0 }}>
        <Row gap={2}>
          <Text size="eyebrow" tone="muted" weight={600}>Database write</Text>
          <span className="argus-db-prod">PROD</span>
        </Row>
        <Text as="div" size="small">{`${view.requestedBy} wants to run this on ${view.target}`}</Text>
        {/* About 12 lines tall, then it scrolls on its own; text only, never markup. */}
        <div
          data-testid="dbwrite-statement"
          tabIndex={0}
          aria-label="Statement"
          className="mono"
          style={{
            fontSize: 'var(--t-xs)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.5,
            maxHeight: '18em', overflowY: 'auto', background: 'var(--bg-1)', padding: 'var(--s-1-5)', borderRadius: 'var(--r-2)',
          }}
        >{view.statement}</div>
      </Stack>
      <Row justify="end" gap={2} style={{ borderTop: '1px solid var(--line-2)', padding: 'var(--s-3) var(--s-4)' }}>
        <Button variant="secondary" onClick={() => void onDeny(view.id)}>Deny</Button>
        <Button variant="danger" disabled={!armed} loading={busy} onClick={() => void run()}>Run</Button>
      </Row>
    </div>
  );
}
