import { useState, useEffect, useCallback, useRef } from 'react';
import type { Socket } from 'socket.io-client';
import type { AppConfig, ClientToServerEvents, ServerToClientEvents } from '@argus/shared';
import { api } from '../services/api.js';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

/**
 * The app config, kept in step across windows: every save on the server is
 * broadcast as `config:changed` and each window re-reads it (pass `socket`).
 * Without that a setting changed in one window — the Databases beta, the MCP
 * server, a theme — stayed stale in every other window until it reloaded.
 */
export function useConfig(socket?: TypedSocket) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [loading, setLoading] = useState(true);
  // When this window last changed config itself (not a reload of another
  // window's change): profiles write back only after a local edit.
  const [localEditAt, setLocalEditAt] = useState(0);
  // Bumped by every save and every re-read: a re-read answers only if nothing
  // newer started meanwhile, so a slow GET can't undo this window's own save.
  const gen = useRef(0);

  useEffect(() => {
    api.getConfig().then(setConfig).catch(console.error).finally(() => setLoading(false));
  }, []);

  const updateConfig = useCallback(async (data: Partial<AppConfig>): Promise<AppConfig> => {
    gen.current += 1;
    const updated = await api.updateConfig(data);
    setConfig(updated);
    setLocalEditAt(Date.now());
    return updated;
  }, []);

  /** Re-read config from the server (another window saved, or switched profile). */
  const reload = useCallback(async (): Promise<void> => {
    const mine = ++gen.current;
    try {
      const next = await api.getConfig();
      if (gen.current === mine) setConfig(next);
    } catch (err) { console.error(err); }
  }, []);

  useEffect(() => {
    if (!socket) return;
    const onChanged = () => { void reload(); };
    socket.on('config:changed', onChanged);
    // A window that was disconnected missed the broadcasts: catch up on reconnect.
    socket.io.on('reconnect', onChanged);
    return () => {
      socket.off('config:changed', onChanged);
      socket.io.off('reconnect', onChanged);
    };
  }, [socket, reload]);

  return { config, loading, updateConfig, reload, localEditAt };
}
