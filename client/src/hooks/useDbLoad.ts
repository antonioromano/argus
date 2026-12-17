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
 * new load settles instead of showing the old one. A failed load keeps the
 * last good snapshot and only sets `error` (it is cleared only when the first
 * load fails). `db:changed` / `connect` arriving while a load is in flight
 * mark it dirty and run exactly one more load when it settles. `update` applies a local
 * change (ignored while off); the next `db:changed` reload reconciles it.
 * `empty` must be a stable value.
 */
export function useDbLoad<T>(enabled: boolean, socket: TypedSocket, fetcher: () => Promise<T>, empty: T) {
  const [data, setData] = useState<T>(empty);
  const [settled, setSettled] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** n: latest load; busy: it is in flight; dirty: an event arrived meanwhile; good: a load succeeded. */
  const seq = useRef({ n: 0, busy: false, dirty: false, good: false });
  const enabledRef = useRef(false);
  const fetchRef = useRef(fetcher);
  useEffect(() => { fetchRef.current = fetcher; });

  const reload = useCallback(async (): Promise<void> => {
    if (!enabledRef.current) return;
    const box = seq.current;
    setReloading(true);
    // Loops once more for each burst of events that arrived while a load ran.
    for (;;) {
      const mine = ++box.n;
      box.busy = true;
      box.dirty = false;
      try {
        const next = await fetchRef.current();
        if (mine !== box.n) return;
        box.good = true;
        setData(next);
        setError(null);
      } catch (e) {
        if (mine !== box.n) return;
        if (!box.good) setData(empty);
        setError(e);
      }
      if (!box.dirty) break;
    }
    box.busy = false;
    setReloading(false);
    setSettled(true);
  }, [empty]);

  useEffect(() => {
    if (!enabled) return;
    enabledRef.current = true;
    const counter = seq.current;
    // Coalesce bursts: one trailing load, never a dropped event.
    const onChanged = () => {
      if (counter.busy) counter.dirty = true;
      else void reload();
    };
    void reload();
    socket.on('db:changed', onChanged);
    // Events sent while disconnected are lost: catch up on (re)connect.
    socket.on('connect', onChanged);
    return () => {
      socket.off('db:changed', onChanged);
      socket.off('connect', onChanged);
      enabledRef.current = false;
      counter.n++; // drop whatever is in flight
      counter.busy = false;
      counter.dirty = false;
      counter.good = false;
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
