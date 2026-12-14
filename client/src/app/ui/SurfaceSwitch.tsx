import { Database, SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { Icon, Tooltip } from '../../components/primitives/index.js';
import type { DbSurface } from '../database/useDbSurface.js';

interface SurfaceSwitchProps {
  surface: DbSurface;
  /** Open database tabs; with none the Database segment is disabled. */
  tabCount: number;
  onSessions: () => void;
  onDatabase: () => void;
  /** The ⌘⇧D binding, already formatted, shown on the segment that switches. */
  shortcut?: string;
}

function Segment({ pressed, label, tip, shortcut, disabled, onClick, testId, children, after }: {
  pressed: boolean;
  label: string;
  tip: string;
  shortcut?: string;
  disabled?: boolean;
  onClick: () => void;
  testId: string;
  children: ReactNode;
  after?: ReactNode;
}) {
  return (
    // The tip hangs on a wrapper: a disabled button gets no pointer events,
    // and the disabled Database segment is the one that most needs its tip.
    <Tooltip content={tip} shortcut={shortcut}>
      <span className="argus-surfacectl-item">
        <button
          type="button"
          className="argus-viewctl-seg"
          aria-pressed={pressed}
          disabled={disabled}
          onClick={onClick}
          data-testid={testId}
        >
          {children}
          <span>{label}</span>
          {after}
        </button>
      </span>
    </Tooltip>
  );
}

/**
 * Databases beta: the title bar's `Sessions | Database N` switch. The pressed
 * segment is the surface this window shows; N counts the open database tabs.
 * With no tab open there is nothing to show, so Database is disabled and says why.
 */
export function SurfaceSwitch({ surface, tabCount, onSessions, onDatabase, shortcut }: SurfaceSwitchProps) {
  const onDb = surface === 'database';
  return (
    <div className="argus-viewctl argus-surfacectl" role="group" aria-label="Surface">
      <Segment
        pressed={!onDb}
        label="Sessions"
        tip="Show sessions"
        shortcut={onDb ? shortcut : undefined}
        onClick={onSessions}
        testId="surface-sessions"
      >
        <Icon icon={SquareTerminal} size="sm" />
      </Segment>
      <Segment
        pressed={onDb}
        label="Database"
        tip={tabCount === 0 ? 'Open a table or console first' : 'Show database tabs'}
        shortcut={!onDb && tabCount > 0 ? shortcut : undefined}
        disabled={tabCount === 0}
        onClick={onDatabase}
        testId="surface-database"
        after={tabCount > 0 ? <span className="argus-viewctl-count num">{tabCount}</span> : undefined}
      >
        <Icon icon={Database} size="sm" />
      </Segment>
    </div>
  );
}
