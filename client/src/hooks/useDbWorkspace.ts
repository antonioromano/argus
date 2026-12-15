import { useCallback } from 'react';
import type { Socket } from 'socket.io-client';
import type {
  ClientToServerEvents, DbConnectionState, DbOpenTabRequest, DbTab, DbTxState, DbWorkspace, ServerToClientEvents,
} from '@argus/shared';
import { api } from '../services/api.js';
import { useDbLoad } from './useDbLoad.js';

const EMPTY: DbWorkspace = { tabs: [], connections: [], owners: {}, transactions: {} };
const fetchWorkspace = () => api.getDbWorkspace();

/**
 * Databases beta: the server's open database tabs and live connections.
 * While `enabled` is false nothing is fetched or listened to. Reloads on
 * `db:changed`; stale and disabled loads are dropped (see `useDbLoad`).
 * `openTab` / `closeTab` / `connect` / `disconnect` apply their result locally at once (a tab
 * the server already had is replaced, never duplicated) and reject on failure
 * without touching state. `error` is the raw value of the last failed load;
 * render it through `describeError`.
 *
 * `tabs` keeps its identity until the next load or local change: pass it to
 * `useDbSurface` as is. A copy made per render (`[...tabs]`, `.filter`) makes
 * useDbSurface see a new list every render and re-render forever.
 */
export function useDbWorkspace(enabled: boolean, socket: Socket<ServerToClientEvents, ClientToServerEvents>): {
  tabs: DbTab[];
  connections: DbConnectionState[];
  /** Console tab id → id of the window that owns it. */
  owners: Record<string, string>;
  /** Console tab id → its transaction state as of this load (a new object per load). */
  transactions: Record<string, DbTxState>;
  /** Data source names of transactions a crash lost; only the first load after it carries them (same array until the next load). */
  lostTransactions: string[] | undefined;
  loading: boolean;
  error: unknown;
  reload(): Promise<void>;
  openTab(r: DbOpenTabRequest): Promise<DbTab>;
  closeTab(tabId: string): Promise<void>;
  connect(id: string): Promise<DbConnectionState>;
  disconnect(id: string): Promise<void>;
} {
  const { data, loading, error, reload, update } = useDbLoad(enabled, socket, fetchWorkspace, EMPTY);

  const openTab = useCallback(async (r: DbOpenTabRequest) => {
    const tab = await api.openDbTab(r);
    // A reload already in flight may land after this and drop it; the db:changed this mutation emits reloads again and heals it.
    update((w) => ({
      ...w,
      tabs: w.tabs.some((t) => t.id === tab.id) ? w.tabs.map((t) => (t.id === tab.id ? tab : t)) : [...w.tabs, tab],
    }));
    return tab;
  }, [update]);

  const closeTab = useCallback(async (tabId: string) => {
    await api.closeDbTab(tabId);
    update((w) => ({ ...w, tabs: w.tabs.filter((t) => t.id !== tabId) }));
  }, [update]);

  const connect = useCallback(async (id: string) => {
    const state = await api.connectDataSource(id);
    update((w) => ({
      ...w,
      connections: w.connections.some((c) => c.dataSourceId === state.dataSourceId)
        ? w.connections.map((c) => (c.dataSourceId === state.dataSourceId ? state : c))
        : [...w.connections, state],
    }));
    return state;
  }, [update]);

  const disconnect = useCallback(async (id: string) => {
    await api.disconnectDataSource(id);
    update((w) => ({ ...w, connections: w.connections.filter((c) => c.dataSourceId !== id) }));
  }, [update]);

  return { tabs: data.tabs, connections: data.connections, owners: data.owners ?? EMPTY.owners, transactions: data.transactions ?? EMPTY.transactions, lostTransactions: data.lostTransactions, loading, error, reload, openTab, closeTab, connect, disconnect };
}
