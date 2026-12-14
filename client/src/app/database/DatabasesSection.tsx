import { useState } from 'react';
import { Pencil, Plug, Plus, Trash2 } from 'lucide-react';
import type { DataSourceView } from '@argus/shared';
import { IconButton } from '../../components/primitives/IconButton.js';
import { ContextMenu } from '../../components/primitives/ContextMenu.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';

interface DatabasesSectionProps {
  dataSources: DataSourceView[];
  /** The last failed load, if any (rendered through describeError). */
  error?: unknown;
  onRetry?: () => void;
  onNew: () => void;
  onEdit: (ds: DataSourceView) => void;
  onTest: (ds: DataSourceView) => void;
  onDelete: (ds: DataSourceView) => void;
}

/**
 * Databases beta: the sidebar section listing saved data sources. Rows change
 * background on hover only; the header's ＋ is always laid out and only fades
 * in, so nothing reflows.
 */
export function DatabasesSection({ dataSources, error, onRetry, onNew, onEdit, onTest, onDelete }: DatabasesSectionProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; ds: DataSourceView } | null>(null);

  return (
    <section className="argus-db-section" aria-label="Databases">
      <Row gap={2} className="argus-db-head">
        <span className="eyebrow">Databases</span>
        <Spacer />
        <IconButton icon={Plus} label="New data source" size="sm" className="argus-db-add" onClick={onNew} />
      </Row>

      {error !== null && error !== undefined ? (
        <InlineErrorState error={error} fallbackTitle="Couldn’t load data sources" onRetry={onRetry} />
      ) : dataSources.length === 0 ? (
        <div className="argus-tree-empty">
          <span>No data sources yet</span>
          <button type="button" className="argus-tree-empty-action" onClick={onNew}>New data source…</button>
        </div>
      ) : (
        dataSources.map((ds) => {
          const prod = ds.color === 'prod';
          return (
            <Tooltip key={ds.id} content={`${ds.user}@${ds.host}:${ds.port}`} position="right">
              <div
                role="button"
                tabIndex={0}
                data-testid="datasource-row"
                data-prod={prod || undefined}
                className="argus-db-row"
                onClick={() => onEdit(ds)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEdit(ds); } }}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, ds }); }}
              >
                <span className="argus-db-engine" aria-label="MySQL">My</span>
                <Text truncate className="argus-db-name">{ds.name}</Text>
                {prod && <span className="argus-db-prod">PROD</span>}
                {/* Reserved for "connected" (live connections arrive with the explorer). */}
                <span className="argus-db-dot" aria-hidden="true" />
              </div>
            </Tooltip>
          );
        })
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { id: 'edit', label: 'Edit…', icon: Pencil, onClick: () => onEdit(menu.ds) },
            { id: 'test', label: 'Test Connection', icon: Plug, onClick: () => onTest(menu.ds) },
            { separator: true },
            { id: 'delete', label: 'Delete', icon: Trash2, danger: true, onClick: () => onDelete(menu.ds) },
          ]}
        />
      )}
    </section>
  );
}
