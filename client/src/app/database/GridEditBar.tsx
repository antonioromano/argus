import { Button } from '../../components/primitives/Button.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { formatCombo } from '../../keyboard/combo.js';
import { changesLabel } from './useGridEdits.js';

/*
 * Databases beta (Plan 4): the bar above an editable grid. Left: how many rows the pending
 * changes touch (muted at 0), and the last Submit's failure. Right: Preview SQL…, Revert and
 * Submit (primary). Nothing to submit, or a Submit in flight, turns the actions off: a second
 * Submit would race the first on the server. In a console with an open transaction, a muted line
 * says a Submit goes into it (a failure or a notice takes its place).
 */

export const IN_TRANSACTION_LINE = 'Changes go into the open transaction.';

export function GridEditBar({ count, submitting, failure, notice = null, inTransaction = false, onSubmit, onRevert, onPreview }: {
  count: number;
  submitting: boolean;
  /** The failure line (`Row 3: … Nothing was saved.`), or null. */
  failure: string | null;
  /** A status line (saved, not reloaded), shown when there is no failure. */
  notice?: string | null;
  /** A Submit goes into the console's open transaction. */
  inTransaction?: boolean;
  onSubmit(): void;
  onRevert(): void;
  onPreview(): void;
}) {
  const none = count === 0;
  return (
    <Row gap={2} className="argus-db-edit-bar" data-testid="db-edit-bar">
      <Text size="caption" tone={none ? 'muted' : 'default'} data-testid="db-edit-count" data-muted={none || undefined}>
        {changesLabel(count)}
      </Text>
      {failure && (
        <Text size="caption" tone="danger" className="argus-db-edit-failure" role="alert" truncate title={failure}>{failure}</Text>
      )}
      {!failure && notice && (
        <Text size="caption" tone="muted" role="status" truncate title={notice}>{notice}</Text>
      )}
      {!failure && !notice && inTransaction && (
        <Text size="caption" tone="muted" truncate title={IN_TRANSACTION_LINE} data-testid="db-edit-in-tx">{IN_TRANSACTION_LINE}</Text>
      )}
      <Spacer />
      <Button size="sm" variant="ghost" disabled={none} onClick={onPreview}>Preview SQL…</Button>
      <Button size="sm" variant="ghost" disabled={none || submitting} onClick={onRevert}>Revert</Button>
      <Tooltip content="Submit" shortcut={formatCombo('mod+s')} position="bottom">
        <Button size="sm" variant="primary" disabled={none || submitting} loading={submitting} onClick={onSubmit}>Submit</Button>
      </Tooltip>
    </Row>
  );
}
