import type { TileQuickAction } from '@argus/shared';

/**
 * Session-header quick actions. Duplicated from @argus/shared (server code may
 * only `import type` from it — see CLAUDE.md); scripts/check-dep-sync.mjs keeps
 * TILE_QUICK_ACTIONS_MAX equal to the shared copy.
 */
export const TILE_QUICK_ACTIONS_MAX = 4;

export const TILE_QUICK_ACTIONS: readonly TileQuickAction[] = ['diff', 'files', 'shell', 'clone', 'restart', 'done', 'apply'];

export function isTileQuickAction(v: unknown): v is TileQuickAction {
  return typeof v === 'string' && (TILE_QUICK_ACTIONS as readonly string[]).includes(v);
}

/** A pinned-actions list: known actions, no repeats, at most TILE_QUICK_ACTIONS_MAX. Empty is valid. */
export function isTileQuickActionList(v: unknown): v is TileQuickAction[] {
  return Array.isArray(v)
    && v.length <= TILE_QUICK_ACTIONS_MAX
    && v.every(isTileQuickAction)
    && new Set(v).size === v.length;
}

/**
 * The list a config or profile from 0.36.1 or earlier meant with its single `tileQuickAction`:
 * that action alone, or nothing for 'none'. Undefined when the old value is
 * absent or unknown (the caller keeps its default).
 */
export function legacyQuickActions(old: unknown): TileQuickAction[] | undefined {
  if (old === 'none') return [];
  return isTileQuickAction(old) ? [old] : undefined;
}
