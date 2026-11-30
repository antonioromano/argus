import type { RunMode } from '@argus/shared';
import { Tooltip } from '../../components/primitives/index.js';
import { KIND_LABEL, KIND_TAGLINE, kindOf } from './terminalKind.js';

/**
 * The session's terminal kind — Universal, Advanced or Native — as a pill next
 * to its name in the Mosaic tile and Focus headers. Each kind has its own tint
 * (`.argus-tile-kind[data-kind]`) so a mosaic can be scanned by kind. Shown
 * unless Settings → Session header → Terminal badge is off.
 *
 * `nativeEngine` is the resolved engine (resolveTerminalEngine), not the stored
 * choice: a session that asked for the native view but fell back to the web
 * terminal reads as Universal, because that is what is on screen.
 */
export function TerminalBadge({ runMode, nativeEngine }: { runMode: RunMode | undefined; nativeEngine: boolean }) {
  const kind = kindOf(runMode, nativeEngine ? 'native' : 'web');
  return (
    <Tooltip content={`${KIND_LABEL[kind]} terminal`} detail={KIND_TAGLINE[kind]}>
      <span className="argus-tile-kind" data-kind={kind} data-testid="terminal-badge">{KIND_LABEL[kind]}</span>
    </Tooltip>
  );
}
