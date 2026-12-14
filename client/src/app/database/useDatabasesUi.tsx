import { useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Database } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, DataSourceView, ServerToClientEvents } from '@argus/shared';
import { useDataSources } from '../../hooks/useDataSources.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { toastError } from '../../errors/toastError.js';
import { DatabasesSection } from './DatabasesSection.js';
import { DataSourceSheet } from './DataSourceSheet.js';
import { DataSourcePicker } from './DataSourcePicker.js';

/** `opening` counts openings, so reopening the same source (Test Connection again) remounts the sheet. */
type SheetState = { initial?: DataSourceView; autoTest?: boolean; opening: number };

// Inert until the database surface is wired (Task 11): no tabs, no connections, nothing expanded.
const NO_EXPANDED: ReadonlySet<string> = new Set();
const NO_ERRORS: Readonly<Record<string, unknown>> = {};
const noop = () => {};

/**
 * Databases beta wiring for the app shell: the sidebar section, the data
 * source sheet, the picker behind "Edit data source…", the delete
 * confirmation and the ⌘K commands. While `enabled` is false nothing is
 * fetched, nothing renders and no command is registered.
 */
export function useDatabasesUi(
  enabled: boolean,
  socket: Socket<ServerToClientEvents, ClientToServerEvents>,
): { section: ReactNode; overlays: ReactNode } {
  const db = useDataSources(enabled, socket);
  const { dataSources, create, update, remove } = db;
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [picking, setPicking] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<DataSourceView | null>(null);
  const [deleting, setDeleting] = useState(false);

  const openNew = useCallback(() => setSheet((p) => ({ opening: (p?.opening ?? 0) + 1 })), []);
  const openEdit = useCallback((ds: DataSourceView) => setSheet((p) => ({ initial: ds, opening: (p?.opening ?? 0) + 1 })), []);
  const openTest = useCallback(
    (ds: DataSourceView) => setSheet((p) => ({ initial: ds, autoTest: true, opening: (p?.opening ?? 0) + 1 })),
    [],
  );

  const commands = useMemo<readonly Command[]>(() => (enabled ? [
    {
      id: 'database:new',
      title: 'New data source…',
      category: 'Beta',
      keywords: 'database mysql connection add data source',
      icon: Database,
      source: 'database',
      run: openNew,
    },
    {
      id: 'database:edit',
      title: 'Edit data source…',
      category: 'Beta',
      keywords: 'database mysql connection change data source',
      icon: Database,
      source: 'database',
      when: dataSources.length > 0,
      run: () => {
        if (dataSources.length === 1) openEdit(dataSources[0]);
        else setPicking(true);
      },
    },
  ] : []), [enabled, dataSources, openNew, openEdit]);
  useRegisterCommands('database', commands);

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await remove(pendingDelete.id);
      pushToast(`Deleted ${pendingDelete.name}`, 'ok');
      setPendingDelete(null);
    } catch (err) {
      toastError(err, 'Couldn’t delete the data source');
    } finally {
      setDeleting(false);
    }
  };

  if (!enabled) return { section: null, overlays: null };

  const section = (
    <DatabasesSection
      dataSources={dataSources}
      error={db.error}
      onRetry={() => { void db.reload(); }}
      onNew={openNew}
      onEdit={openEdit}
      onTest={openTest}
      onDelete={setPendingDelete}
      connections={[]}
      tabs={[]}
      activeTabId={null}
      expanded={NO_EXPANDED}
      connectErrors={NO_ERRORS}
      onToggleExpand={noop}
      onOpenTab={noop}
      onCloseTab={noop}
      onNewConsole={noop}
      onDisconnect={noop}
    />
  );

  const overlays = (
    <>
      {sheet && (
        <DataSourceSheet
          // A new key per opening: the form starts from `initial` every time,
          // and Test Connection on the source already open runs the test again.
          key={`${sheet.initial?.id ?? 'new'}:${sheet.opening}`}
          initial={sheet.initial}
          autoTest={sheet.autoTest}
          create={create}
          update={update}
          onClose={() => setSheet(null)}
          onSaved={() => setSheet(null)}
        />
      )}
      {picking && (
        <DataSourcePicker
          dataSources={dataSources}
          onClose={() => setPicking(false)}
          onPick={(ds) => { setPicking(false); openEdit(ds); }}
        />
      )}
      <AlertSheet
        isOpen={!!pendingDelete}
        title={`Delete “${pendingDelete?.name ?? ''}”?`}
        message="Its saved password is removed from the Keychain too. This can’t be undone."
        confirmLabel="Delete"
        confirmDestructive
        confirmLoading={deleting}
        onConfirm={() => { void confirmDelete(); }}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );

  return { section, overlays };
}
