import type { KeyboardEvent } from 'react';
import { SquareTerminal, Table2, X } from 'lucide-react';
import type { DataSourceView, DbTab } from '@argus/shared';
import { Icon } from '../../components/primitives/Icon.js';
import { IconButton } from '../../components/primitives/IconButton.js';
import { Text } from '../../components/primitives/Layout.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';

interface DbTabStripProps {
  /** Every open tab, from every data source. */
  tabs: DbTab[];
  dataSources: DataSourceView[];
  activeTabId: string;
  onSelect: (tab: DbTab) => void;
  onClose: (tab: DbTab) => void;
}

/**
 * Databases beta: the strip across the top of the Database surface. Each tab
 * shows its kind, title and (muted) data source; a prod source's tabs are
 * tinted red. The × is always laid out and only fades in on hover, so nothing
 * reflows; a crowded strip scrolls sideways.
 */
export function DbTabStrip({ tabs, dataSources, activeTabId, onSelect, onClose }: DbTabStripProps) {
  const byId = new Map(dataSources.map((d) => [d.id, d]));
  const onKey = (t: DbTab) => (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(t); }
  };
  return (
    <div className="argus-db-strip" role="tablist" aria-label="Database tabs">
      {tabs.map((t) => {
        const ds = byId.get(t.dataSourceId);
        const prod = ds?.color === 'prod';
        const active = t.id === activeTabId;
        return (
          <Tooltip key={t.id} content={ds ? `${t.title} · ${ds.name}` : t.title} position="bottom">
          <div
            role="tab"
            tabIndex={0}
            aria-selected={active}
            data-title={t.title}
            data-prod={prod || undefined}
            className="argus-db-strip-tab"
            onClick={() => onSelect(t)}
            onKeyDown={onKey(t)}
          >
            <Icon icon={t.kind === 'console' ? SquareTerminal : Table2} size="sm" aria-hidden="true" />
            <Text truncate className="argus-db-strip-title">{t.title}</Text>
            {ds && <Text size="caption" tone="faint" truncate className="argus-db-strip-source">{ds.name}</Text>}
            <IconButton
              icon={X}
              label={`Close ${t.title}`}
              size="sm"
              tooltip={false}
              className="argus-db-tab-close"
              onClick={(e) => { e.stopPropagation(); onClose(t); }}
            />
          </div>
          </Tooltip>
        );
      })}
    </div>
  );
}
