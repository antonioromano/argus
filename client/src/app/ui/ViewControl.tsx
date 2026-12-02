import { PanelLeft, PanelTop } from 'lucide-react';
import type { ReactNode } from 'react';
import { Icon, Tooltip } from '../../components/primitives/index.js';

interface ViewControlProps {
  sidebarShown: boolean;
  onToggleSidebar: () => void;
  /** The Mosaic minimized row. Omit outside Mosaic: there is no row to show. */
  minimized?: { count: number; shown: boolean; onToggle: () => void };
}

function Segment({ pressed, label, tip, onClick, testId, children, after }: {
  pressed: boolean;
  label: string;
  tip: string;
  onClick: () => void;
  testId?: string;
  children: ReactNode;
  /** Rendered after the label (a count). */
  after?: ReactNode;
}) {
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        className="argus-viewctl-seg"
        aria-pressed={pressed}
        onClick={onClick}
        data-testid={testId}
      >
        {children}
        <span>{label}</span>
        {after}
      </button>
    </Tooltip>
  );
}

/**
 * The title bar's View control: one labelled segment per panel the window can
 * show or hide. A pressed segment means that panel is on screen. It replaces
 * the sidebar's own collapse button and the minimized row's toggle, so both
 * show/hides live in one place with a word on each.
 */
export function ViewControl({ sidebarShown, onToggleSidebar, minimized }: ViewControlProps) {
  return (
    <div className="argus-viewctl" role="group" aria-label="View">
      <Segment
        pressed={sidebarShown}
        label="Sidebar"
        tip={sidebarShown ? 'Hide sidebar' : 'Show sidebar'}
        onClick={onToggleSidebar}
        testId="toggle-sidebar"
      >
        <Icon icon={PanelLeft} size="sm" />
      </Segment>
      {minimized && (
        <Segment
          pressed={minimized.shown}
          label="Minimized"
          tip={minimized.shown ? 'Hide minimized sessions' : 'Show minimized sessions'}
          onClick={minimized.onToggle}
          testId="toggle-minimized-row"
          after={<span className="argus-viewctl-count num">{minimized.count}</span>}
        >
          <Icon icon={PanelTop} size="sm" />
        </Segment>
      )}
    </div>
  );
}
