import { useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { SquareTerminal, Table2, X } from 'lucide-react';
import type { DataSourceView, DbTab } from '@argus/shared';
import { Icon } from '../../components/primitives/Icon.js';
import { IconButton } from '../../components/primitives/IconButton.js';
import { Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { UnsavedDot } from './UnsavedDot.js';

interface DbTabStripProps {
  /** Every open tab, from every data source. */
  tabs: DbTab[];
  dataSources: DataSourceView[];
  activeTabId: string;
  /** Tabs with unsaved grid changes: they get a dot after the title. */
  pendingTabIds: ReadonlySet<string>;
  onSelect: (tab: DbTab) => void;
  onClose: (tab: DbTab) => void;
}

/**
 * Databases beta: the strip across the top of the Database surface. Each tab
 * shows its kind, title and (muted) data source; a prod source's tabs are
 * tinted red. The strip is one tab stop (roving tabindex): ←/→ (wrapping),
 * Home and End move focus, Enter / Space select, Delete closes. The × sits
 * beside the tab, not inside it, and is out of the tab order; it is always
 * laid out and only fades in on hover, so nothing reflows. A tab with unsaved
 * grid changes shows a dot after its title; the dot's slot is laid out on every
 * tab, so it never reflows either. A crowded strip scrolls sideways.
 */
export function DbTabStrip({ tabs, dataSources, activeTabId, pendingTabIds, onSelect, onClose }: DbTabStripProps) {
  const byId = new Map(dataSources.map((d) => [d.id, d]));
  const listRef = useRef<HTMLDivElement>(null);

  const focusAt = (i: number) => {
    const els = listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    if (!els || els.length === 0) return;
    els[(i + els.length) % els.length].focus();
  };

  const onKey = (t: DbTab, i: number) => (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    switch (e.key) {
      case 'Enter':
      case ' ': e.preventDefault(); onSelect(t); break;
      case 'Delete':
      case 'Backspace': e.preventDefault(); onClose(t); break;
      case 'ArrowRight': e.preventDefault(); focusAt(i + 1); break;
      case 'ArrowLeft': e.preventDefault(); focusAt(i - 1); break;
      case 'Home': e.preventDefault(); focusAt(0); break;
      case 'End': e.preventDefault(); focusAt(tabs.length - 1); break;
      default: break;
    }
  };

  return (
    <div className="argus-db-strip" role="tablist" aria-label="Database tabs" ref={listRef}>
      {tabs.map((t, i) => {
        const ds = byId.get(t.dataSourceId);
        const prod = ds?.color === 'prod';
        const active = t.id === activeTabId;
        return (
          <div
            key={t.id}
            role="presentation"
            className="argus-db-strip-item"
            data-active={active || undefined}
            data-prod={prod || undefined}
          >
            <Tooltip content={ds ? `${t.title} · ${ds.name}` : t.title} position="bottom">
              <div
                role="tab"
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                data-title={t.title}
                data-prod={prod || undefined}
                className="argus-db-strip-tab"
                onClick={() => onSelect(t)}
                onKeyDown={onKey(t, i)}
              >
                <Icon icon={t.kind === 'console' ? SquareTerminal : Table2} size="sm" aria-hidden="true" />
                <Text truncate className="argus-db-strip-title">{t.title}</Text>
                <UnsavedDot pending={pendingTabIds.has(t.id)} />
                {ds && <Text size="caption" tone="faint" truncate className="argus-db-strip-source">{ds.name}</Text>}
              </div>
            </Tooltip>
            <IconButton
              icon={X}
              label={`Close ${t.title}`}
              size="sm"
              tooltip={false}
              tabIndex={-1}
              className="argus-db-tab-close"
              onClick={() => onClose(t)}
            />
          </div>
        );
      })}
    </div>
  );
}
