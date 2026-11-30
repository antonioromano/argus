import type { ReactNode } from 'react';
import type { TileQuickAction } from '@argus/shared';
import { Minus, Maximize2, MoreHorizontal, CircleX } from 'lucide-react';
import { StatusDot, Icon, Row, Text } from '../../components/primitives/index.js';
import { AgentGlyph } from '../ui/AgentGlyph.js';
import { tileActionMeta } from '../../constants/tileActions.js';
import { STATUS_LABELS } from '../../constants/status.js';
import { KIND_LABEL, type TerminalKind } from '../ui/terminalKind.js';

/**
 * Static mock of a mosaic tile header. Mirrors the real control order in
 * views/Mosaic — pinned actions ┃ minimize expand close ┃ ⋯ — so the settings
 * preview does not drift from the thing it previews. `runningIndicator` and
 * `terminalKind` let the same widget preview those settings too, instead of a
 * second mockup of one header.
 */
export function QuickActionPreview({
  actions,
  runningIndicator = 'hairline',
  terminalKind,
  agent = 'claude',
  name = 'argus',
  chip,
}: {
  actions: readonly TileQuickAction[];
  runningIndicator?: 'hairline' | 'off';
  /** The terminal badge to show by the name; absent when the badge is off. */
  terminalKind?: TerminalKind;
  /** Agent glyph in the preview header. */
  agent?: string;
  name?: string;
  /** Optional header chip (the usage meter preview). */
  chip?: ReactNode;
}) {
  return (
    <div style={{ border: '1px solid var(--line-2)', borderRadius: 'var(--r-2)', overflow: 'hidden', background: 'var(--bg-0)' }}>
      <div className="eyebrow" style={{ padding: 'var(--s-1-5) var(--s-2) var(--s-1)', color: 'var(--fg-4)' }}>preview</div>
      <Row
        gap={2}
        style={{
          position: 'relative',
          height: 28,
          padding: '0 var(--s-2) 0 var(--s-3)',
          background: 'var(--bg-1)',
          borderTop: '1px solid var(--line-2)',
        }}
      >
        <AgentGlyph agent={agent} size={14} />
        <StatusDot status="running" size={7} />
        <Text mono size="caption" truncate style={{ flex: 1, color: 'var(--fg-0)' }}>
          {name}
        </Text>
        {terminalKind && <span className="argus-tile-kind" data-kind={terminalKind}>{KIND_LABEL[terminalKind]}</span>}
        {chip}
        <span className="argus-tile-status argus-status" data-status="running">{STATUS_LABELS.running}</span>
        <span style={{ display: 'flex', alignItems: 'center', color: 'var(--fg-2)' }} data-testid="preview-actions">
          {actions.map((id) => (
            <Row key={id} as="span" align="stretch" justify="center" style={{ width: 22 }} data-action={id}>
              <Icon icon={tileActionMeta(id).icon} size="md" />
            </Row>
          ))}
          {actions.length > 0 && <span className="argus-tile-winsep" />}
          <Row as="span" align="stretch" justify="center" style={{ width: 22 }}><Icon icon={Minus} size="md" /></Row>
          <Row as="span" align="stretch" justify="center" style={{ width: 22 }}><Icon icon={Maximize2} size="md" /></Row>
          <Row as="span" align="stretch" justify="center" style={{ width: 22 }}><Icon icon={CircleX} size="md" /></Row>
          <span className="argus-tile-winsep" />
          <Row as="span" align="stretch" justify="center" style={{ width: 22 }}><Icon icon={MoreHorizontal} size="md" /></Row>
        </span>
        {runningIndicator === 'hairline' && <span className="argus-tile-prog"><i /></span>}
      </Row>
    </div>
  );
}
