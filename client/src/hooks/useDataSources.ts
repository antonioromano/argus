import { useCallback } from 'react';
import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, DataSourceInput, DataSourceView, ServerToClientEvents } from '@argus/shared';
import { api } from '../services/api.js';
import { useDbLoad } from './useDbLoad.js';

const NONE: DataSourceView[] = [];
const fetchList = () => api.listDataSources();

/**
 * Databases beta: the saved data sources. While `enabled` is false nothing is
 * fetched and the list is empty. Reloads on `db:changed`, so every local
 * window's list follows a create / update / delete made in another one; stale
 * and disabled loads are dropped (see `useDbLoad`). `error` is the raw thrown
 * value of the last failed load; render it through `describeError`. Mutations
 * reject on failure (so a form can show it) and leave the list untouched.
 */
export function useDataSources(enabled: boolean, socket: Socket<ServerToClientEvents, ClientToServerEvents>) {
  const { data: dataSources, loading, error, reload, update: apply } = useDbLoad(enabled, socket, fetchList, NONE);

  const create = useCallback(async (input: DataSourceInput) => {
    const ds = await api.createDataSource(input);
    // A reload already in flight may land after this and drop it; the db:changed this mutation emits reloads again and heals it.
    apply((l) => (l.some((x) => x.id === ds.id) ? l : [...l, ds]));
    return ds;
  }, [apply]);

  const update = useCallback(async (id: string, input: DataSourceInput) => {
    const ds = await api.updateDataSource(id, input);
    apply((l) => l.map((x) => (x.id === id ? ds : x)));
    return ds;
  }, [apply]);

  const remove = useCallback(async (id: string) => {
    await api.deleteDataSource(id);
    apply((l) => l.filter((x) => x.id !== id));
  }, [apply]);

  return { dataSources, loading, error, reload, create, update, remove };
}
