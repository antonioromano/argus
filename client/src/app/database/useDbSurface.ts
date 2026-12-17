import { useCallback, useEffect, useRef, useState } from 'react';
import type { DbTab } from '@argus/shared';
import { myWindowId } from '../../utils/windowId.js';
import { dbSurfaceKey } from '../state/windowUiState.js';

export type DbSurface = 'sessions' | 'database';

interface SurfaceState {
  surface: DbSurface;
  /** The database tab shown, or remembered while on Sessions. */
  activeTabId: string | null;
}

const SESSIONS: SurfaceState = { surface: 'sessions', activeTabId: null };

function load(windowId: string): SurfaceState {
  try {
    const raw = localStorage.getItem(dbSurfaceKey(windowId));
    if (!raw) return SESSIONS;
    const p = JSON.parse(raw) as Partial<SurfaceState>;
    const activeTabId = typeof p.activeTabId === 'string' && p.activeTabId ? p.activeTabId : null;
    const surface = p.surface === 'database' && activeTabId ? 'database' : 'sessions';
    return { surface, activeTabId };
  } catch {
    return SESSIONS;
  }
}

function persist(windowId: string, s: SurfaceState): void {
  try {
    if (s.surface === 'sessions' && !s.activeTabId) localStorage.removeItem(dbSurfaceKey(windowId));
    else localStorage.setItem(dbSurfaceKey(windowId), JSON.stringify(s));
  } catch {
    /* best-effort persistence */
  }
}

/**
 * The tab to show once `activeId` is gone from `next`: the first survivor after
 * it in `prev`, else the nearest one before it; an id `prev` never held (a
 * remembered tab deleted while the window was closed) gets the first tab.
 * Null when no tab is left.
 */
export function nextActiveTab(prev: readonly DbTab[], next: readonly DbTab[], activeId: string): string | null {
  const alive = new Set(next.map((t) => t.id));
  const at = prev.findIndex((t) => t.id === activeId);
  if (at >= 0) {
    for (let i = at + 1; i < prev.length; i++) if (alive.has(prev[i].id)) return prev[i].id;
    for (let i = at - 1; i >= 0; i--) if (alive.has(prev[i].id)) return prev[i].id;
  }
  return next[0]?.id ?? null;
}

/**
 * Databases beta: which surface this window shows (Sessions or Database) and
 * which database tab, kept per window in `argus.dbSurface.<windowId>`.
 *
 * While `enabled` is false the surface is always Sessions and the actions do
 * nothing (the stored choice is kept for when the beta comes back on). Tabs
 * that disappear are only acted on once `ready` (the workspace has loaded at
 * least once), so the empty list of a window still loading never reads as
 * "every tab closed". When the active tab goes, the window moves to its
 * neighbour (see `nextActiveTab`), or back to Sessions when none is left; on
 * Sessions the remembered tab moves the same way.
 */
export function useDbSurface(enabled: boolean, tabs: DbTab[], ready: boolean, windowId: string = myWindowId): {
  surface: DbSurface;
  activeTabId: string | null;
  showSessions(): void;
  /** No tab id → the remembered one, else the first tab; no tabs → stays on Sessions. */
  showDatabase(tabId?: string): void;
  toggle(): void;
} {
  const [state, setState] = useState<SurfaceState>(() => load(windowId));
  // The last tab list seen while ready: where a removed tab used to sit.
  const [seen, setSeen] = useState<DbTab[] | null>(null);

  // Adjust during render (not in an effect) so no frame shows a closed tab.
  if (enabled && ready && seen !== tabs) {
    setSeen(tabs);
    const active = state.activeTabId;
    if (active && !tabs.some((t) => t.id === active)) {
      const next = nextActiveTab(seen ?? [], tabs, active);
      setState(next ? { ...state, activeTabId: next } : SESSIONS);
    }
  }

  useEffect(() => { persist(windowId, state); }, [windowId, state]);

  const live = useRef({ enabled, tabs });
  useEffect(() => { live.current = { enabled, tabs }; });

  const showSessions = useCallback(() => {
    if (!live.current.enabled) return;
    setState((s) => (s.surface === 'sessions' ? s : { ...s, surface: 'sessions' }));
  }, []);

  const showDatabase = useCallback((tabId?: string) => {
    const { enabled: on, tabs: current } = live.current;
    if (!on) return;
    setState((s) => {
      // An explicit id is trusted: a tab just opened may not be in `tabs` yet.
      const remembered = s.activeTabId && current.some((t) => t.id === s.activeTabId) ? s.activeTabId : null;
      const id = tabId ?? remembered ?? current[0]?.id ?? null;
      return id ? { surface: 'database', activeTabId: id } : s;
    });
  }, []);

  const toggle = useCallback(() => {
    if (!live.current.enabled) return;
    if (state.surface === 'database') showSessions();
    else showDatabase();
  }, [state.surface, showSessions, showDatabase]);

  return {
    surface: enabled ? state.surface : 'sessions',
    activeTabId: enabled ? state.activeTabId : null,
    showSessions,
    showDatabase,
    toggle,
  };
}
