import { TILE_QUICK_ACTIONS_MAX, type TileQuickAction } from '@argus/shared';
import type { ShortcutActionId } from '../keyboard/registry.js';
import {
  GitBranch,
  FolderOpen,
  SquareTerminal,
  Copy,
  RotateCcw,
  CheckCircle2,
  ArrowDownToLine,
  type LucideIcon,
} from 'lucide-react';

/**
 * Single source of truth for the session header's pinnable quick actions.
 *
 * Minimize, Expand and Close are deliberately absent: they are permanent window
 * controls in every header, so offering them as a pin would only duplicate a
 * button the user already has.
 */
export interface TileActionMeta {
  id: TileQuickAction;
  label: string;
  /** One line shown in the picker under the label. */
  hint: string;
  icon: LucideIcon;
  /** Bound action this pin duplicates, so the label can be rendered from the
   *  live binding rather than a glyph that goes stale on a rebind. */
  shortcutId?: ShortcutActionId;
}

export const TILE_ACTION_META: Record<TileQuickAction, TileActionMeta> = {
  diff:    { id: 'diff',    label: 'Diff',      hint: 'Open the diff workbench for this session', icon: GitBranch,       shortcutId: 'open-diff' },
  files:   { id: 'files',   label: 'Files',     hint: 'Open the file explorer at this folder',  icon: FolderOpen,      shortcutId: 'open-files' },
  shell:   { id: 'shell',   label: 'Shell',     hint: 'Open a plain terminal in this folder',   icon: SquareTerminal,  shortcutId: 'open-shell' },
  clone:   { id: 'clone',   label: 'Clone',     hint: 'Start a new session in the same folder', icon: Copy },
  restart: { id: 'restart', label: 'Restart',   hint: 'Restart the agent process',              icon: RotateCcw },
  done:    { id: 'done',    label: 'Mark done', hint: 'Flag the run as finished',               icon: CheckCircle2 },
  apply:   { id: 'apply',   label: 'Apply',     hint: 'Apply this worktree to the project',     icon: ArrowDownToLine },
};

export { TILE_QUICK_ACTIONS_MAX };

export const DEFAULT_TILE_QUICK_ACTIONS: readonly TileQuickAction[] = ['diff'];

/** Every pinnable action, in the order the picker lists the unpinned ones. */
export const ALL_QUICK_ACTIONS: readonly TileQuickAction[] = ['diff', 'files', 'shell', 'clone', 'restart', 'done', 'apply'];

export function tileActionMeta(id: TileQuickAction): TileActionMeta {
  return TILE_ACTION_META[id];
}

/**
 * The pinned list a config carries, made safe to render: known actions only,
 * no repeats, at most TILE_QUICK_ACTIONS_MAX. Absent means the default.
 */
export function pinnedQuickActions(value: readonly TileQuickAction[] | undefined): readonly TileQuickAction[] {
  if (!value) return DEFAULT_TILE_QUICK_ACTIONS;
  const out: TileQuickAction[] = [];
  for (const id of value) {
    if (id in TILE_ACTION_META && !out.includes(id)) out.push(id);
    if (out.length === TILE_QUICK_ACTIONS_MAX) break;
  }
  return out;
}

/** `list` with the item at `from` moved to `to`. */
export function moveAction(list: readonly TileQuickAction[], from: number, to: number): TileQuickAction[] {
  const next = [...list];
  if (from < 0 || to < 0 || from >= next.length || to >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
