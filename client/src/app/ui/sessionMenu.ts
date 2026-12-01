import { CircleX, History, Minus, Maximize2, ArrowDownToLine, Copy, GitBranch, FolderOpen, SquareTerminal, RotateCcw, CheckCircle2, Bug, Pencil, AppWindow, Combine, Flag, Forward, Link2, EyeOff, Palette, ClipboardCopy, type LucideIcon } from 'lucide-react';
import type { SessionInfo } from '@argus/shared';
import type { ContextMenuEntry } from '../../components/primitives/index.js';
import type { ShortcutActionId } from '../../keyboard/registry.js';
import type { ResolvedShortcuts } from '../../keyboard/useShortcuts.js';
import { formatCombo } from '../../keyboard/combo.js';

/**
 * Every action a live shell can be told to do. One list, four surfaces: the
 * mosaic tile's ⋯ button and the right-click menu on the tile header, the focus
 * header, the sidebar rows, and the minimized chips. Optional handlers collapse
 * their entry, so a surface that cannot minimize (a sidebar row) simply omits
 * `onToggleMinimize` rather than showing a dead item.
 */
export interface SessionMenuActions {
  onRename: (session: SessionInfo) => void;
  /** "Color & emoji…": opens the identity editor. Absent → no entry (mobile). */
  onEditIdentity?: (session: SessionInfo) => void;
  /** "Copy Path": puts the session's folder on the clipboard. Absent → no entry. */
  onCopyPath?: (session: SessionInfo) => void;
  onOpen: (id: string) => void;
  onKill: (session: SessionInfo) => void;
  onRestart: (session: SessionInfo) => void;
  /** Reopen the last Claude conversation; gated per session by `canResume`. */
  onResume?: (session: SessionInfo) => void;
  canResume?: (session: SessionInfo) => boolean;
  onToggleMinimize?: (id: string) => void;
  onDumpDiagnostics?: (session: SessionInfo) => void;
  showDiagnostics?: boolean;
  onMarkDone?: (session: SessionInfo) => void;
  /** Per-session gate: an entry only appears for a session it actually applies to. */
  canMarkDone?: (session: SessionInfo) => boolean;
  onMerge?: (session: SessionInfo) => void;
  canMerge?: (session: SessionInfo) => boolean;
  /** Beta F8 "Finish…" (commit / push / PR). Absent while the flag is off. */
  onFinish?: (session: SessionInfo) => void;
  canFinish?: (session: SessionInfo) => boolean;
  /** Beta F12 "Hand off…" to a new shell. Absent while the flag is off. */
  onHandoff?: (session: SessionInfo) => void;
  /** Beta F13 "Chain to…" another shell. Absent while the flag is off. */
  onChain?: (session: SessionInfo) => void;
  onClone?: (session: SessionInfo) => void;
  onFocusDiff?: (id: string) => void;
  onFocusExplorer?: (id: string) => void;
  onFocusTerminal?: (id: string) => void;
  onOpenDiff?: (id: string) => void;
  /** Multi-window: absent handlers collapse the entries (mobile surface omits them). */
  onMoveToNewWindow?: (session: SessionInfo) => void;
  /** Other windows this session could move to (excludes the current window). */
  moveTargets?: { id: string; label: string }[];
  onMoveToWindow?: (session: SessionInfo, windowId: string) => void;
  onMergeAllHere?: () => void;
  /** True when >1 window exists — gates the merge entry. */
  canMergeAllHere?: boolean;
  /** "Try … (beta)" entries that fit this session (discovery/betaPromos). Absent
   *  on surfaces that don't promote betas (mobile, tests). */
  betaPromos?: (session: SessionInfo) => SessionMenuPromo[];
  onHideBetaPromos?: () => void;
}

export interface SessionMenuPromo {
  id: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  onTry: (session: SessionInfo) => void;
}

/**
 * Build the session action menu. Shortcut labels come from the live bindings, so a
 * rebind in settings cannot leave the menu advertising a key that no longer does
 * anything.
 */
export function buildSessionMenuItems(
  session: SessionInfo,
  a: SessionMenuActions,
  shortcuts?: ResolvedShortcuts,
): ContextMenuEntry[] {
  const comboLabel = (id: ShortcutActionId): string | undefined =>
    shortcuts ? formatCombo(shortcuts[id]) : undefined;

  return [
    { header: 'Navigate' },
    {
      id: 'diff',
      label: session.hasGitChanges ? 'Diff (Changed)' : 'Diff',
      icon: GitBranch,
      shortcut: comboLabel('open-diff'),
      disabled: !a.onFocusDiff && !a.onOpenDiff,
      onClick: () => { if (a.onFocusDiff) a.onFocusDiff(session.id); else a.onOpenDiff?.(session.id); },
    },
    ...(a.onFocusExplorer ? [{ id: 'files', label: 'Files', icon: FolderOpen, shortcut: comboLabel('open-files'), onClick: () => a.onFocusExplorer!(session.id) }] : []),
    ...(a.onFocusTerminal ? [{ id: 'shell', label: 'Shell', icon: SquareTerminal, shortcut: comboLabel('open-shell'), onClick: () => a.onFocusTerminal!(session.id) }] : []),
    { id: 'focus', label: 'Open in Focus', icon: Maximize2, onClick: () => a.onOpen(session.id) },
    { separator: true },
    { header: 'Session' },
    { id: 'rename', label: 'Rename Session…', icon: Pencil, onClick: () => a.onRename(session) },
    ...(a.onCopyPath ? [{ id: 'copy-path', label: 'Copy Path', icon: ClipboardCopy, onClick: () => a.onCopyPath!(session) }] : []),
    ...(a.onEditIdentity ? [{ id: 'identity', label: 'Color & Emoji…', icon: Palette, onClick: () => a.onEditIdentity!(session) }] : []),
    ...(a.onToggleMinimize ? [{ id: 'minimize', label: 'Minimize', icon: Minus, onClick: () => a.onToggleMinimize!(session.id) }] : []),
    ...(a.onMoveToNewWindow ? [{ id: 'move-new-window', label: 'Move to New Window', icon: AppWindow, onClick: () => a.onMoveToNewWindow!(session) }] : []),
    ...(a.onMoveToWindow
      ? (a.moveTargets ?? []).map((t) => ({
          id: `move-window-${t.id}`,
          label: `Move to ${t.label}`,
          icon: AppWindow,
          onClick: () => a.onMoveToWindow!(session, t.id),
        }))
      : []),
    ...(a.onMergeAllHere && a.canMergeAllHere ? [{ id: 'merge-all-windows', label: 'Merge All Windows Here', icon: Combine, onClick: () => a.onMergeAllHere!() }] : []),
    ...(a.onClone ? [{ id: 'clone', label: 'Clone Session…', icon: Copy, onClick: () => a.onClone!(session) }] : []),
    ...(a.onMerge && a.canMerge?.(session) ? [{ id: 'apply', label: 'Apply Changes to Project…', icon: ArrowDownToLine, onClick: () => a.onMerge!(session) }] : []),
    ...(a.onHandoff ? [{ id: 'handoff', label: 'Hand Off…', icon: Forward, onClick: () => a.onHandoff!(session) }] : []),
    ...(a.onChain && session.status !== 'exited' ? [{ id: 'chain', label: 'Add Follow-up Prompt…', icon: Link2, onClick: () => a.onChain!(session) }] : []),
    ...(a.onFinish && a.canFinish?.(session) ? [{ id: 'finish', label: 'Finish…', icon: Flag, onClick: () => a.onFinish!(session) }] : []),
    ...(a.onMarkDone && a.canMarkDone?.(session) ? [{ id: 'done', label: 'Mark as Done', icon: CheckCircle2, onClick: () => a.onMarkDone!(session) }] : []),
    ...(a.onResume && a.canResume?.(session) ? [{ id: 'resume', label: 'Resume Conversation', icon: History, onClick: () => a.onResume!(session) }] : []),
    { id: 'restart', label: 'Restart Session', icon: RotateCcw, onClick: () => a.onRestart(session) },
    ...(a.showDiagnostics && a.onDumpDiagnostics ? [{ id: 'diag', label: 'Save Diagnostics', icon: Bug, onClick: () => a.onDumpDiagnostics!(session) }] : []),
    ...promoEntries(session, a),
    { separator: true },
    { header: 'Danger' },
    { id: 'close', label: 'Close Session', icon: CircleX, shortcut: comboLabel('close-shell'), danger: true, onClick: () => a.onKill(session) },
  ];
}

/** The "Try (beta)" block: one entry per promo, then a way to hide them all. */
function promoEntries(session: SessionInfo, a: SessionMenuActions): ContextMenuEntry[] {
  const promos = a.betaPromos?.(session) ?? [];
  if (promos.length === 0) return [];
  return [
    { separator: true },
    { header: 'Try (Beta)' },
    ...promos.map((p) => ({ id: p.id, label: p.label, hint: p.hint, icon: p.icon, onClick: () => p.onTry(session) })),
    ...(a.onHideBetaPromos ? [{ id: 'hide-beta-promos', label: 'Hide Beta Suggestions', icon: EyeOff, onClick: a.onHideBetaPromos }] : []),
  ];
}
