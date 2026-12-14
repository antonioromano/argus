import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@argus/shared';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/**
 * Databases beta: one server snapshot that follows the flag and `db:changed`.
 * While `enabled` is false nothing is fetched or listened to and `reload` is a
 * no-op. Every load takes a sequence number: a load that resolves after a
 * newer one started, or after the flag went off, is dropped. Turning the flag
 * off forgets the snapshot, so turning it back on reports `loading` until the
 * new load settles instead of showing the old one. `update` applies a local
 * change (ignored while off); the next `db:changed` reload reconciles it.
 * `empty` must be a stable value.
 */
export function useDbLoad<T>(enabled: boolean, socket: TypedSocket, fetcher: () => Promise<T>, empty: T) {
  const [data, setData] = useState<T>(empty);
  const [settled, setSettled] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef({ n: 0 });
  const enabledRef = useRef(false);
  const fetchRef = useRef(fetcher);
  useEffect(() => { fetchRef.current = fetcher; });

  const reload = useCallback(async () => {
    if (!enabledRef.current) return;
    const mine = ++seq.current.n;
    setReloading(true);
    try {
      const next = await fetchRef.current();
      if (mine !== seq.current.n) return;
      setData(next);
      setError(null);
    } catch (e) {
      if (mine !== seq.current.n) return;
      setData(empty);
      setError(e);
    }
    setReloading(false);
    setSettled(true);
  }, [empty]);

  useEffect(() => {
    if (!enabled) return;
    enabledRef.current = true;
    const counter = seq.current;
    const onChanged = () => { void reload(); };
    void reload();
    socket.on('db:changed', onChanged);
    // Events sent while disconnected are lost: catch up on (re)connect.
    socket.on('connect', onChanged);
    return () => {
      socket.off('db:changed', onChanged);
      socket.off('connect', onChanged);
      enabledRef.current = false;
      counter.n++; // drop whatever is in flight
      setReloading(false);
      setSettled(false);
      setData(empty);
      setError(null);
    };
  }, [enabled, socket, reload, empty]);

  const update = useCallback((fn: (prev: T) => T) => {
    if (enabledRef.current) setData(fn);
  }, []);

  return {
    data: enabled ? data : empty,
    loading: enabled && (reloading || !settled),
    error: enabled ? error : null,
    reload,
    update,
  };
}
