import { useCallback, useEffect, useState } from 'react';
import type { DataSourceInput, DataSourceView } from '@argus/shared';
import { api } from '../services/api.js';

const NONE: DataSourceView[] = [];

/**
 * Databases beta: the saved data sources. While `enabled` is false nothing is
 * fetched and the list is empty. `error` is the raw thrown value of the last
 * failed load; render it through `describeError`. Mutations reject on failure
 * (so a form can show it) and leave the list untouched.
 */
export function useDataSources(enabled: boolean) {
  const [list, setList] = useState<DataSourceView[]>(NONE);
  const [reloading, setReloading] = useState(false);
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const reload = useCallback(async () => {
    setReloading(true);
    try {
      setList(await api.listDataSources());
      setError(null);
    } catch (e) {
      setList(NONE);
      setError(e);
    } finally {
      setReloading(false);
      setSettled(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    api.listDataSources().then(
      (l) => { if (!cancelled) { setList(l); setError(null); setSettled(true); } },
      (e) => { if (!cancelled) { setList(NONE); setError(e); setSettled(true); } },
    );
    return () => { cancelled = true; };
  }, [enabled]);

  const create = useCallback(async (input: DataSourceInput) => {
    const ds = await api.createDataSource(input);
    setList((l) => [...l, ds]);
    return ds;
  }, []);

  const update = useCallback(async (id: string, input: DataSourceInput) => {
    const ds = await api.updateDataSource(id, input);
    setList((l) => l.map((x) => (x.id === id ? ds : x)));
    return ds;
  }, []);

  const remove = useCallback(async (id: string) => {
    await api.deleteDataSource(id);
    setList((l) => l.filter((x) => x.id !== id));
  }, []);

  // Off ⇒ nothing, even if a list was fetched while it was on.
  return { dataSources: enabled ? list : NONE, loading: enabled && (reloading || !settled), error: enabled ? error : null, reload, create, update, remove };
}
