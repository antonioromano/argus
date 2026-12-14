import type { DataSourceView } from '@argus/shared';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Stack, Text } from '../../components/primitives/Layout.js';

/** The picker behind ⌘K "Edit data source…" when there is more than one. */
export function DataSourcePicker({ dataSources, onClose, onPick }: {
  dataSources: DataSourceView[];
  onClose: () => void;
  onPick: (ds: DataSourceView) => void;
}) {
  return (
    <Sheet eyebrow="Pick a data source" title="Edit data source" onClose={onClose} width={420}>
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
