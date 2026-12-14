import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useOverlaySuppression } from '../../hooks/useOverlaySuppression.js';
import { Check } from 'lucide-react';
import { Icon } from './Icon.js';
import { Tooltip } from './Tooltip.js';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  shortcut?: string;
  /** A muted second line under the label (e.g. a beta caveat). */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** A choice or a toggle: shown with a check slot (✓ when true) and announced as checked. */
  checked?: boolean;
  /** A hover hint, e.g. why the item is disabled. */
  tooltip?: string;
  onClick: () => void;
}

export type ContextMenuEntry = ContextMenuItem | { separator: true } | { header: string };

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  onClose: () => void;
  /** 'above' opens upward from (x, y) — for menus anchored to a control near the bottom. */
  placement?: 'below' | 'above';
  /** The control that opened the menu: a press on it doesn't count as
   *  "outside", so its own click can toggle the menu closed. */
  anchor?: RefObject<HTMLElement | null>;
}

function isSeparator(entry: ContextMenuEntry): entry is { separator: true } {
  return 'separator' in entry;
}

function isHeader(entry: ContextMenuEntry): entry is { header: string } {
  return 'header' in entry;
}

const MENU_W = 200;

export function ContextMenu({ x, y, items, onClose, placement = 'below', anchor }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });

  // Callers only ever mount ContextMenu while it's actually shown, so this
  // component's own mount lifetime is its visible lifetime.
  useOverlaySuppression(() => ref.current?.getBoundingClientRect() ?? null);

  // Clamp inside the viewport once the real height is known.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.min(x, window.innerWidth - rect.width - 8);
    const ny = Math.min(placement === 'above' ? y - rect.height : y, window.innerHeight - rect.height - 8);
    setPos({ x: Math.max(8, nx), y: Math.max(8, ny) });
  }, [x, y, placement]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current && !ref.current.contains(t) && !anchor?.current?.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    // capture phase so a single right-click elsewhere closes then re-opens cleanly
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose, anchor]);

  return (
    <div
      ref={ref}
      role="menu"
      className="material-float"
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: 'fixed',
        left: pos.x,
        top: pos.y,
        zIndex: 'var(--z-pop)' as unknown as number,
        minWidth: MENU_W,
        background: 'var(--material-menu)',
        border: '1px solid var(--line-2)',
        borderRadius: 'var(--r-float)',
        boxShadow: 'var(--shadow-float)',
        padding: 'var(--s-1)',
        animation: 'argus-fade-in var(--dur-fast) var(--ease)',
      }}
    >
      {items.map((entry, i) => {
        if (isSeparator(entry)) {
          return <div key={`sep-${i}`} role="separator" className="argus-ctx-sep" />;
        }
        if (isHeader(entry)) {
          return (
            <div
              key={`hdr-${i}`}
              className="ds-float-heading"
              data-tone="muted"
              style={{ padding: 'var(--s-1-5) var(--s-2) var(--s-1)' }}
            >
              {entry.header}
            </div>
          );
        }
        const Glyph = entry.checked === undefined ? entry.icon : Check;
        const button = (
          <button
            key={entry.id}
            role={entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
            aria-checked={entry.checked}
            disabled={entry.disabled}
            onClick={() => {
              if (entry.disabled) return;
              onClose();
              entry.onClick();
            }}
            className="argus-ctx-item"
            data-danger={entry.danger ? '' : undefined}
          >
            {Glyph && (
              <Icon icon={Glyph} size="md" style={{ flexShrink: 0, visibility: entry.checked === false ? 'hidden' : undefined }} />
            )}
            {entry.hint ? (
              <span style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <span style={{ whiteSpace: 'nowrap' }}>{entry.label}</span>
                <span className="argus-ctx-hint" style={{ fontSize: 'var(--t-xs)', color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>
                  {entry.hint}
                </span>
              </span>
            ) : (
              <span style={{ flex: 1, whiteSpace: 'nowrap' }}>{entry.label}</span>
            )}
            {entry.shortcut && (
              <span style={{ marginLeft: 'auto', color: 'var(--fg-3)' }}>{entry.shortcut}</span>
            )}
          </button>
        );
        return entry.tooltip
          ? <Tooltip key={entry.id} content={entry.tooltip} position="right">{button}</Tooltip>
          : button;
      })}
    </div>
  );
}
