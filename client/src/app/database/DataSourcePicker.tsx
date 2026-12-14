import { SquareTerminal, Table2 } from 'lucide-react';
import type { DataSourceView, DbTab } from '@argus/shared';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Icon } from '../../components/primitives/Icon.js';
import { Stack, Text } from '../../components/primitives/Layout.js';

/** The picker behind ⌘K "Edit data source…" / "New console…" when there is more than one. */
export function DataSourcePicker({ dataSources, title = 'Edit data source', onClose, onPick }: {
  dataSources: DataSourceView[];
  title?: string;
  onClose: () => void;
  onPick: (ds: DataSourceView) => void;
}) {
  return (
    <Sheet eyebrow="Pick a data source" title={title} onClose={onClose} width={420}>
      <Stack gap={1}>
        {dataSources.map((ds) => (
          <button
            key={ds.id}
            type="button"
            className="argus-db-row argus-db-pick"
            data-prod={ds.color === 'prod' || undefined}
            onClick={() => onPick(ds)}
          >
            <span className="argus-db-engine" aria-label="MySQL">My</span>
            <Text truncate className="argus-db-name">{ds.name}</Text>
            <Text size="caption" tone="faint" mono truncate>{`${ds.user}@${ds.host}`}</Text>
          </button>
        ))}
      </Stack>
    </Sheet>
  );
}

/** The picker behind ⌘K "Switch to database tab…". */
export function DbTabPicker({ tabs, dataSources, onClose, onPick }: {
  tabs: DbTab[];
  dataSources: DataSourceView[];
  onClose: () => void;
  onPick: (tab: DbTab) => void;
}) {
  const byId = new Map(dataSources.map((d) => [d.id, d]));
  return (
    <Sheet eyebrow="Pick a tab" title="Switch to database tab" onClose={onClose} width={420}>
      <Stack gap={1}>
        {tabs.map((t) => {
          const ds = byId.get(t.dataSourceId);
          return (
            <button
              key={t.id}
              type="button"
              className="argus-db-row argus-db-pick"
              data-prod={ds?.color === 'prod' || undefined}
              onClick={() => onPick(t)}
            >
              <Icon icon={t.kind === 'console' ? SquareTerminal : Table2} size="sm" aria-hidden="true" />
              <Text truncate className="argus-db-name">{t.title}</Text>
              {ds && <Text size="caption" tone="faint" truncate>{ds.name}</Text>}
            </button>
          );
        })}
      </Stack>
    </Sheet>
  );
}
