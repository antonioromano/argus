import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { SessionInfo, MosaicWaitingStyle, MosaicOrientation, TileQuickAction, TileRunningIndicator, TerminalEngine, AgentDefinition } from '@argus/shared';
import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@argus/shared';
import { Square as SquareIcon, CircleX, Minus, Maximize2, MoreHorizontal } from 'lucide-react';
import { AgentGlyph } from '../ui/AgentGlyph.js';
import { ShellGitChip } from '../ui/ShellGitChip.js';
import { UsageChip } from '../ui/UsageChip.js';
import { SHED, shedInfo, shedKey, shedRows, usageOmit, useHeaderShed, visibleQuickActions } from '../ui/headerShed.js';
import { ShedTooltip } from '../ui/ShedTooltip.js';
import { planFor, type UsageMeterState } from '../../utils/usageFormat.js';
import { PrChip } from '../ui/PrChip.js';
import { ChipMarks } from '../ui/MinimizedChip.js';
import { chipClass } from '../ui/chipFormat.js';
import { ChainChip } from '../ui/ChainChip.js';
import { StaleChip } from '../ui/StaleChip.js';
import { AgentsChip } from '../ui/AgentsChip.js';
import { canResume } from '../../utils/resume.js';
import { TerminalShell } from '../ui/TerminalShell.js';
import { ExitedCard } from '../ui/ExitedCard.js';
import { exitedCardExitProps } from '../../utils/agentExit.js';
import { resolveAgentDef } from '../../constants/builtinAgents.js';
import { ModalPlaceholder } from '../ui/ModalPlaceholder.js';
import { useFullScreenSuppressed } from '../../hooks/useFullScreenSuppressed.js';
import { useOverlayHidden } from '../../hooks/useOverlayHidden.js';
import { StatusDot, EmptyState, ErrorState, IconButton, Tooltip, Button } from '../../components/primitives/index.js';
import { STATUS_LABELS } from '../../constants/status.js';
import { DEFAULT_TILE_QUICK_ACTIONS, tileActionMeta } from '../../constants/tileActions.js';
import { TerminalBadge } from '../ui/TerminalBadge.js';
import { kindOf } from '../ui/terminalKind.js';
import { Landing, type LandingPromo } from './Landing.js';
import { ErrorBoundary } from '../../components/ErrorBoundary.js';
import { filterSessions } from '../../utils/sessionFilter.js';
import { shellLabel } from '../../utils/sessionLabel.js';
import { useSessionMenu } from '../ui/sessionMenuContext.js';
import { SessionRenameInput } from '../ui/SessionRenameInput.js';
import { SessionIdentity } from '../ui/SessionIdentity.js';
import { identityEdgeProps } from '../../utils/sessionIdentity.js';
import { mosaicLayout } from '../../utils/mosaicLayout.js';
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
} from '@dnd-kit/core';
import { WindowDropShelf } from './WindowDropShelf.js';
import { MAX_TILES } from './mosaicTiles.js';
import { parseWindowDrop, tileCollision, type WindowDropTarget } from './windowDrop.js';
import type { DragStartEvent, DragEndEvent } from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  rectSortingStrategy,
  arrayMove,
  sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { ResolvedShortcuts } from '../../keyboard/useShortcuts.js';
import type { ShortcutActionId } from '../../keyboard/registry.js';
import { formatCombo } from '../../keyboard/combo.js';
import { useNativeTerminalAvailable, resolveTerminalEngine } from '../../hooks/useNativeEngine.js';
import { displayStatus, sortStatus } from '../../utils/displayStatus.js';

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface MosaicProps {
  onOpenDiff?: (id: string) => void;
  sessions: SessionInfo[];
  /** Persist a new full ordering of session ids (mosaic-only order). */
  onReorder: (newOrderedIds: string[]) => void;
  filter: string;
  socket: TypedSocket;
  theme: 'dark' | 'light';
  /** When set, only these session ids stay as active tiles; the rest are forced-minimized. */
  groupFilterIds?: Set<string> | null;
  /** Active group id — resets the per-shell "force shown" override when the filter changes. */
  activeGroupId?: string | null;
  groupColorOf?: (sessionId: string) => string | null;
  toggleMinimize: (id: string) => void;
  restoreFromFilter: (id: string, currentGroup: string | null) => void;
  restoreAll: (ids: string[], currentGroup: string | null) => void;
  isMinimized: (id: string, groupFilterIds: Set<string> | null | undefined, activeGroupId: string | null | undefined) => boolean;
  /** True when a session is owned by a different window (multi-window). */
  isForeign: (id: string) => boolean;
  /** The minimized row is hidden from the title bar's View control: no chips render. */
  minRowHidden?: boolean;
  /** Label of the window that owns a foreign session, for the chip badge. */
  foreignLabel: (id: string) => string;
  /** Jump to (focus) the window that owns a foreign session. */
  onFocusForeign: (id: string) => void;
  onOpenSession: (id: string) => void;
  /** Dragged past the window edge and released outside → spawn a new window owning it. */
  onTearOff: (sessionId: string) => void;
  /** Other windows, offered as drop targets on the "Move to" shelf while a tile is dragged. */
  windowTargets?: WindowDropTarget[];
  /** Dropped on a window's box on the shelf. */
  onMoveToWindow?: (sessionId: string, windowId: string) => void;
  onCreate: () => void;
  onKill: (session: SessionInfo) => void;
  onRestart: (session: SessionInfo) => void;
  /** Reopen the last Claude conversation (offered only when canResume). */
  onResume?: (session: SessionInfo) => void;
  onMarkDone?: (session: SessionInfo) => void;
  onMerge?: (session: SessionInfo) => void;
  /** Beta F13: chains per source session id (tile ⛓ chip); absent while the flag is off. */
  chainCounts?: Record<string, number>;
  onClone?: (session: SessionInfo) => void;
  onFocusDiff?: (id: string) => void;
  onFocusExplorer?: (id: string) => void;
  onFocusTerminal?: (id: string) => void;
  mergingSessionId?: string | null;
  shortcuts?: ResolvedShortcuts;
  /** Session id whose terminal search bar is open (null = none). */
  searchSessionId?: string | null;
  /** Open the search bar for a given session's terminal. */
  onRequestSearch?: (id: string) => void;
  /** Close the open search bar. */
  onCloseSearch?: () => void;
  /** Report which tile's terminal currently holds keyboard focus (null when none). */
  onActiveTerminalChange?: (id: string | null) => void;
  /** Session id to highlight + focus via notification click (null = none). */
  notifiedTileId?: string | null;
  /** Visual treatment for a waiting-for-input tile (default: breathing). */
  waitingStyle?: MosaicWaitingStyle;
  /** Actions pinned in each tile header, left to right (default: diff). Must be
   *  a stable reference (it is a memoized tile prop). */
  quickActions?: readonly TileQuickAction[];
  /** Universal / Advanced / Native pill by the name (default: shown). */
  showTerminalBadge?: boolean;
  /** Progress hairline under the header while running (default: hairline). */
  runningIndicator?: TileRunningIndicator;
  /** App-wide fallback when a session has no stored engine preference. */
  defaultTerminalEngine?: TerminalEngine;
  /** Side by side columns ('horizontal') or stacked rows ('vertical') (default: horizontal). */
  orientation?: MosaicOrientation;
  /** Usage chip in tile headers (Claude, Codex); null/absent when the meter is off. */
  usageMeter?: UsageMeterState | null;
  /** The user's custom agents (config), to name a missing agent command on the exited card. */
  customAgents?: AgentDefinition[];
  /** Set when the session list could not be loaded at all: shown instead of the landing. */
  loadError?: string | null;
  onRetryLoad?: () => void;
  /** Clears the sidebar filter (the "nothing matches" state's one action). */
  onClearFilter?: () => void;
  /** The empty landing's beta suggestion (main window, flag off, not dismissed). */
  landingPromo?: LandingPromo;
}

// px beyond the window edge required to count as a deliberate drag-out —
// distinguishes tear-off from sloppy edge-adjacent in-grid drops.
const TEAR_OFF_MARGIN = 40;
const TILE_MEASURING = { droppable: { strategy: MeasuringStrategy.Always } };

export function Mosaic({ sessions, onReorder, filter, socket, theme, groupFilterIds, activeGroupId, groupColorOf, toggleMinimize, restoreFromFilter, restoreAll, isMinimized, minRowHidden = false, isForeign, foreignLabel, onFocusForeign, onOpenSession, onTearOff, windowTargets, onMoveToWindow, onCreate, onKill, onRestart, onResume, onMarkDone, onMerge, chainCounts, onClone, onFocusDiff, onFocusExplorer, onFocusTerminal, mergingSessionId, onOpenDiff, shortcuts, searchSessionId, onRequestSearch, onCloseSearch, onActiveTerminalChange, notifiedTileId, waitingStyle = 'breathing', quickActions = DEFAULT_TILE_QUICK_ACTIONS, showTerminalBadge = true, runningIndicator = 'hairline', orientation = 'horizontal', defaultTerminalEngine, usageMeter, customAgents, loadError, onRetryLoad, onClearFilter, landingPromo }: MosaicProps) {
  // Availability is resolved once here (not per-tile) so every tile agrees
  // while the async probe is in flight — a fresh per-tile hook call could
  // resolve availability at different times and momentarily disagree across
  // tiles. The per-session decision on top of that goes through
  // resolveTerminalEngine at each tile below, so tiles CAN legitimately
  // render different engines once availability itself has settled.
  const nativeAvailable = useNativeTerminalAvailable();
  const filtered = useMemo(() => filterSessions(sessions, filter), [sessions, filter]);
  const activeTileCount = useMemo(() => {
    const ts = filtered.slice(0, MAX_TILES);
    return ts.filter(s => !isMinimized(s.id, groupFilterIds, activeGroupId)).length;
  }, [filtered, isMinimized, groupFilterIds, activeGroupId]);
  useEffect(() => {
    const t = setTimeout(() => window.dispatchEvent(new Event('terminal:refit')), 150);
    return () => clearTimeout(t);
  }, [activeTileCount]);
  const currentGroup = activeGroupId ?? null;
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [windowFocused, setWindowFocused] = useState(true);
  // Session whose native overlay holds key focus, or null. Used ONLY to answer
  // "is the app still active" — never to decide which tile is selected.
  //
  // A native terminal is a child NSWindow, so clicking one makes IT the key
  // window and Argus's web contents fires `blur`. The app has not lost focus;
  // a different window of it has gained one. Without this the whole mosaic
  // dimmed, including the tile being typed in.
  const [nativeKeyId, setNativeKeyId] = useState<string | null>(null);
  // Tile just restored from the minimized row — its terminal should grab
  // keyboard focus on mount. Cleared once the xterm reports focus.
  const [restoreFocusId, setRestoreFocusId] = useState<string | null>(null);

  // Animation state for genie minimize/restore
  const [minimizingIds, setMinimizingIds] = useState<Set<string>>(new Set());
  const [restoringIds,  setRestoringIds]  = useState<Set<string>>(new Set());
  const [newChipIds,    setNewChipIds]    = useState<Set<string>>(new Set());
  const [reflowingIds,  setReflowingIds]  = useState<Set<string>>(new Set());

  // @dnd-kit active ids — one per container
  const [activeTileId, setActiveTileId] = useState<string | null>(null);
  const [activeChipId, setActiveChipId] = useState<string | null>(null);

  // @dnd-kit sensors for tiles
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Mirror the values the (stable) tile handlers close over into refs, so the
  // handlers can be wrapped in useCallback([]) without going stale. This lets
  // React.memo on the tile actually short-circuit — the handler identity no
  // longer changes every parent render. Animation behavior is unchanged.
  const handlerStateRef = useRef({ filtered, groupFilterIds, activeGroupId, minimizingIds, isMinimized, toggleMinimize, restoreFromFilter, currentGroup });
  useEffect(() => {
    handlerStateRef.current = { filtered, groupFilterIds, activeGroupId, minimizingIds, isMinimized, toggleMinimize, restoreFromFilter, currentGroup };
  });

  // Genie animation timers, cleared on unmount so a Mosaic torn down mid-
  // animation (switching to Focus) doesn't fire state updates/toggles later.
  const animTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  // Minimizes whose toggle is still waiting on the genie timer. The animation is
  // cosmetic and may be dropped on unmount; the user's choice must not be.
  const pendingMinimizeRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const timers = animTimersRef.current;
    const pending = pendingMinimizeRef.current;
    return () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const id of pending) handlerStateRef.current.toggleMinimize(id);
      pending.clear();
    };
  }, []);
  const later = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      animTimersRef.current.delete(t);
      fn();
    }, ms);
    animTimersRef.current.add(t);
  }, []);

  const handleMinimize = useCallback((id: string) => {
    const { filtered, groupFilterIds, activeGroupId, minimizingIds, isMinimized, toggleMinimize } = handlerStateRef.current;
    setMinimizingIds(prev => new Set([...prev, id]));
    pendingMinimizeRef.current.add(id);
    later(() => {
      pendingMinimizeRef.current.delete(id);
      const remaining = filtered
        .slice(0, MAX_TILES)
        .filter(s => !isMinimized(s.id, groupFilterIds, activeGroupId) && s.id !== id && !minimizingIds.has(s.id))
        .map(s => s.id);
      toggleMinimize(id);
      setMinimizingIds(prev => { const n = new Set(prev); n.delete(id); return n; });
      setNewChipIds(prev => new Set([...prev, id]));
      setReflowingIds(new Set(remaining));
      later(() => {
        setNewChipIds(prev => { const n = new Set(prev); n.delete(id); return n; });
        setReflowingIds(new Set());
      }, 540);
    }, 340);
  }, [later]);

  const handleRestore = useCallback((id: string) => {
    const { groupFilterIds, toggleMinimize, restoreFromFilter, currentGroup } = handlerStateRef.current;
    if (groupFilterIds) restoreFromFilter(id, currentGroup);
    else toggleMinimize(id);
    setRestoringIds(prev => new Set([...prev, id]));
    later(() => {
      setRestoringIds(prev => { const n = new Set(prev); n.delete(id); return n; });
    }, 400);
  }, [later]);

  // Stable per-tile callbacks. Parent-supplied callbacks may change identity on
  // every parent render; mirror them through a ref so the wrappers below stay
  // referentially stable and the memoized tile only re-renders on real changes.
  const propCbRef = useRef({ onKill, onRestart, onResume, onMarkDone, onMerge, onClone, onFocusDiff, onFocusExplorer, onFocusTerminal, onOpenDiff, onOpenSession, onRequestSearch, onCloseSearch });
  useEffect(() => {
    propCbRef.current = { onKill, onRestart, onResume, onMarkDone, onMerge, onClone, onFocusDiff, onFocusExplorer, onFocusTerminal, onOpenDiff, onOpenSession, onRequestSearch, onCloseSearch };
  });

  const handleXtermFocus = useCallback((id: string) => { setFocusedId(id); setRestoreFocusId(null); }, []);
  // Deliberately does NOT clear the selection. A blur is not evidence that no
  // tile is selected — it also fires when the app deactivates, and when a
  // native terminal overlay (a child NSWindow) takes key focus, which happens
  // moments after clicking back onto an xterm tile and made the selection
  // flash on and then drop straight back off. The selection changes when
  // something else CLAIMS it; until then the last claim stands, and the
  // window-level dim already covers the case where the app is inactive.
  const handleXtermBlur = useCallback(() => {}, []);
  const handleTileOpen = useCallback((id: string) => propCbRef.current.onOpenSession(id), []);
  const handleTileKill = useCallback((s: SessionInfo) => propCbRef.current.onKill(s), []);
  const handleTileRestart = useCallback((s: SessionInfo) => propCbRef.current.onRestart(s), []);
  const handleTileResume = useCallback((s: SessionInfo) => propCbRef.current.onResume?.(s), []);
  const handleTileMarkDone = useCallback((s: SessionInfo) => propCbRef.current.onMarkDone?.(s), []);
  const handleTileMerge = useCallback((s: SessionInfo) => propCbRef.current.onMerge?.(s), []);
  const handleTileClone = useCallback((s: SessionInfo) => propCbRef.current.onClone?.(s), []);
  const handleTileFocusDiff = useCallback((id: string) => propCbRef.current.onFocusDiff?.(id), []);
  const handleTileFocusExplorer = useCallback((id: string) => propCbRef.current.onFocusExplorer?.(id), []);
  const handleTileFocusTerminal = useCallback((id: string) => propCbRef.current.onFocusTerminal?.(id), []);
  const handleTileOpenDiff = useCallback((id: string) => propCbRef.current.onOpenDiff?.(id), []);
  const handleTileOpenSearch = useCallback((id: string) => propCbRef.current.onRequestSearch?.(id), []);
  const handleTileCloseSearch = useCallback(() => propCbRef.current.onCloseSearch?.(), []);

  const [shelfOpen, setShelfOpen] = useState(false);
  const endTileDrag = () => { setActiveTileId(null); setShelfOpen(false); };

  const handleTileDragStart = (event: DragStartEvent) => {
    setActiveTileId(event.active.id as string);
    // A keyboard drag can't aim at the shelf (its collision needs a pointer),
    // so it only reorders and never shows it.
    setShelfOpen(!(event.activatorEvent instanceof KeyboardEvent));
  };

  const handleTileDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    // Tear-off: pointer released more than TEAR_OFF_MARGIN outside the window
    // → move to a new window. closestCenter (used by both DndContexts below)
    // always resolves `over` to the nearest droppable regardless of distance,
    // so `over` is non-null even when the pointer is far outside the window —
    // gating on `!over` alone would make this dead code. The margin is what
    // distinguishes a deliberate drag-out from edge-adjacent in-grid slop.
    const activator = event.activatorEvent as PointerEvent | undefined;
    if (activator && typeof activator.clientX === 'number') {
      const x = activator.clientX + event.delta.x;
      const y = activator.clientY + event.delta.y;
      const out =
        x < -TEAR_OFF_MARGIN || y < -TEAR_OFF_MARGIN ||
        x > window.innerWidth + TEAR_OFF_MARGIN || y > window.innerHeight + TEAR_OFF_MARGIN;
      if (out) {
        onTearOff(active.id as string);
        endTileDrag();
        return;
      }
    }
    const drop = parseWindowDrop(over?.id);
    if (drop) {
      if (drop.kind === 'new') onTearOff(active.id as string);
      else onMoveToWindow?.(active.id as string, drop.windowId);
      endTileDrag();
      return;
    }
    if (!over || active.id === over.id) {
      endTileDrag();
      return;
    }
    const ids = sessions.map((s) => s.id);
    const oldIdx = ids.indexOf(active.id as string);
    const newIdx = ids.indexOf(over.id as string);
    onReorder(arrayMove(ids, oldIdx, newIdx));
    endTileDrag();
  };

  const handleChipDragStart = (event: DragStartEvent) => {
    setActiveChipId(event.active.id as string);
  };

  const handleChipDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) { setActiveChipId(null); return; }
    // Recompute minimized IDs at event time to avoid stale closure
    const allTiles = filterSessions(sessions, filter).slice(0, MAX_TILES);
    const minIds = allTiles.filter((s) => isMinimized(s.id, groupFilterIds, activeGroupId)).map((s) => s.id);
    const oldIdx = minIds.indexOf(active.id as string);
    const newIdx = minIds.indexOf(over.id as string);
    if (oldIdx === -1 || newIdx === -1) { setActiveChipId(null); return; }
    const newMinIds = arrayMove(minIds, oldIdx, newIdx);
    // Rebuild full order: keep tile positions, reorder chips among themselves
    let chipIdx = 0;
    const newIds = sessions.map((s) => minIds.includes(s.id) ? newMinIds[chipIdx++] : s.id);
    onReorder(newIds);
    setActiveChipId(null);
  };

  useEffect(() => {
    const onFocus = () => setWindowFocused(true);
    // Deliberately does not clear focusedId. This fires when a native overlay
    // takes key focus — a window OF this app — and clearing there deselected
    // the tile being clicked. When the app really is inactive, appFocused
    // below already dims everything, so the selection can safely persist and
    // still be there when the user comes back.
    const onBlur  = () => setWindowFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Key-window transitions on native overlays. Subscribed once here rather than
  // per tile because the answer is global: at most one overlay holds key, and
  // whether ANY does decides whether the app counts as focused.
  useEffect(() => {
    const bridge = (window as Window & {
      electronNativeTerminal?: { onFocus?(cb: (id: string, focused: boolean) => void): () => void };
    }).electronNativeTerminal;
    if (!bridge?.onFocus) return;
    return bridge.onFocus((id, focused) => {
      // Clear only on the overlay that actually lost key: moving between two
      // native tiles delivers the new one's `true` before the old one's
      // `false`, and an unguarded clear would drop the wrong id.
      setNativeKeyId((cur) => (focused ? id : cur === id ? null : cur));
      // Gaining focus claims the selection through the SAME state an xterm
      // tile writes, so the two compete on equal terms. Losing it does not
      // clear: whatever gains focus next sets it, and a lost "unfocused"
      // event then costs nothing. An earlier version gave the native id
      // precedence over focusedId, which meant one missed event locked xterm
      // tiles out of being selected for the rest of the session.
      if (focused) setFocusedId(id);
    });
  }, []);

  useEffect(() => {
    if (!focusedId) return;
    const s = sessions.find((s) => s.id === focusedId);
    if (s?.status === 'done') socket.emit('session:seen', focusedId);
  }, [focusedId, sessions, socket]);

  // Report the focused tile up so Cmd+W / Cmd+F can target the active terminal.
  // A minimized tile renders no terminal, so a focused tile is always an active one.
  useEffect(() => { onActiveTerminalChange?.(focusedId); }, [focusedId, onActiveTerminalChange]);

  if (sessions.length === 0 && loadError) {
    return (
      <div className="grid-bg argus-mosaic-empty">
        <ErrorState title="Couldn’t load your sessions" detail={loadError} onRetry={onRetryLoad} />
      </div>
    );
  }

  if (sessions.length === 0) {
    return (
      <div className="grid-bg argus-mosaic-empty">
        <Landing mode="empty" minimizedCount={0} onCreate={onCreate} onRestoreAll={() => {}} promo={landingPromo} />
      </div>
    );
  }

  if (filtered.length === 0) {
    return (
      <div className="grid-bg argus-mosaic-empty">
        <EmptyState
          icon={SquareIcon}
          title="No matching sessions"
          hint={filter.trim()
            ? `Nothing matches "${filter.trim()}".`
            : 'No sessions to display.'}
          action={filter.trim() && onClearFilter
            ? <Button size="sm" variant="outline" onClick={onClearFilter}>Clear filter</Button>
            : undefined}
        />
      </div>
    );
  }

  const tiles = filtered.slice(0, MAX_TILES);
  const overflow = filtered.length > MAX_TILES;
  const minTiles = tiles.filter((s) => isMinimized(s.id, groupFilterIds, activeGroupId));
  const activeTiles = tiles.filter((s) => !isMinimized(s.id, groupFilterIds, activeGroupId));
  const activeTileIds = activeTiles.map((s) => s.id);
  // Fill the grid: uniform when the count tiles cleanly, stretched partial rows otherwise.
  // Stacked ('vertical') is the same layout transposed: balanced rows, row-major flow,
  // shorter rows get wider tiles.
  const layout = mosaicLayout(activeTiles.length);
  const stacked = orientation === 'vertical';
  const minTileIds = minTiles.map((s) => s.id);
  // A native overlay holding key means the app is focused, whatever the web
  // contents thinks — see nativeKeyId.
  const appFocused = windowFocused || nativeKeyId !== null;

  // Only count focus when an *active* tile is focused — minimized chips are exempt
  const activeFocusedId = (focusedId && activeTiles.some((t) => t.id === focusedId))
    ? focusedId
    : null;

  const draggingSession = activeTileId ? sessions.find((s) => s.id === activeTileId) ?? null : null;
  const draggingChip = activeChipId ? sessions.find((s) => s.id === activeChipId) ?? null : null;

  return (
    <div className="grid-bg" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: overflow ? 'auto' : 'hidden' }}>
      {minTiles.length > 0 && (
        // Stays mounted while hidden so hiding and showing can slide: the
        // height animates (grid rows 1fr ↔ 0fr) and terminals refit once when
        // it settles, since their fit is debounced past the last resize.
        // inert keeps hidden chips out of the tab order.
        <div className="argus-mosaic-minwrap" data-hidden={minRowHidden || undefined} inert={minRowHidden}>
        <div className="argus-mosaic-minwrap-inner">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleChipDragStart}
          onDragEnd={handleChipDragEnd}
        >
          <SortableContext items={minTileIds} strategy={rectSortingStrategy}>
            <div className="argus-mosaic-minrow">
              {minTiles.map((s) => (
                <SortableChip
                  key={s.id}
                  session={s}
                  isNew={newChipIds.has(s.id)}
                  windowBadge={isForeign(s.id) ? foreignLabel(s.id) : undefined}
                  onClick={isForeign(s.id)
                    ? () => onFocusForeign(s.id)
                    : () => {
                        handleRestore(s.id);
                        setRestoreFocusId(s.id);
                      }}
                />
              ))}
            </div>
          </SortableContext>
          <DragOverlay>
            {draggingChip ? <ChipDragPreview session={draggingChip} /> : null}
          </DragOverlay>
        </DndContext>
        </div>
        </div>
      )}
      {activeTiles.length > 0 && (
        <DndContext
          sensors={sensors}
          collisionDetection={tileCollision}
          // The shelf opens in the flow and pushes the grid down once the drag
          // has started, so the tiles' drop rects measured at drag start go
          // stale. Keep measuring while dragging.
          measuring={TILE_MEASURING}
          onDragStart={handleTileDragStart}
          onDragEnd={handleTileDragEnd}
          onDragCancel={endTileDrag}
        >
          {shelfOpen && <WindowDropShelf targets={windowTargets ?? []} />}
          <SortableContext items={activeTileIds} strategy={rectSortingStrategy}>
            <div
              className="argus-mosaic"
              data-waiting-style={waitingStyle}
              style={{
                gridTemplateColumns: `repeat(${stacked ? layout.rows : layout.cols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${stacked ? layout.cols : layout.rows}, minmax(0, 1fr))`,
                gridAutoFlow: stacked ? 'row' : 'column',
              }}
            >
              {activeTiles.map((s, i) => (
                <SortableMosaicTile
                  key={s.id}
                  idx={i}
                  span={layout.rowSpans[i]}
                  stacked={stacked}
                  session={s}
                  socket={socket}
                  theme={theme}
                  groupColor={groupColorOf?.(s.id) ?? null}
                  isFocused={activeFocusedId === s.id}
                  windowFocused={appFocused}
                  onXtermFocus={handleXtermFocus}
                  onXtermBlur={handleXtermBlur}
                  autoFocus={restoreFocusId === s.id}
                  onToggleMinimize={handleMinimize}
                  isMinimizing={minimizingIds.has(s.id)}
                  isRestoring={restoringIds.has(s.id)}
                  isReflowing={reflowingIds.has(s.id)}
                  onOpen={handleTileOpen}
                  onKill={handleTileKill}
                  onRestart={handleTileRestart}
                  onResume={onResume && canResume(s) ? handleTileResume : undefined}
                  onMarkDone={onMarkDone ? handleTileMarkDone : undefined}
                  canMarkDone={!!onMarkDone && s.status === 'idle'}
                  onMerge={onMerge ? handleTileMerge : undefined}
                  canMerge={!!onMerge && !!s.worktreePath && mergingSessionId !== s.id}
                  chainCount={chainCounts?.[s.id]}
                  onClone={onClone ? handleTileClone : undefined}
                  agentDef={resolveAgentDef(s.agentType, customAgents)}
                  onFocusDiff={onFocusDiff ? handleTileFocusDiff : undefined}
                  onFocusExplorer={onFocusExplorer ? handleTileFocusExplorer : undefined}
                  onFocusTerminal={onFocusTerminal ? handleTileFocusTerminal : undefined}
                  onOpenDiff={onOpenDiff ? handleTileOpenDiff : undefined}
                  shortcuts={shortcuts}
                  searchOpen={searchSessionId === s.id}
                  onOpenSearch={onRequestSearch ? handleTileOpenSearch : undefined}
                  onCloseSearch={onCloseSearch ? handleTileCloseSearch : undefined}
                  isNotified={notifiedTileId === s.id}
                  quickActions={quickActions}
                  showTerminalBadge={showTerminalBadge}
                  runningIndicator={runningIndicator}
                  usageMeter={usageMeter}
                  nativeEngine={resolveTerminalEngine(s.terminalEngine, defaultTerminalEngine, nativeAvailable)}
                />
              ))}
            </div>
          </SortableContext>
          <DragOverlay>
            {draggingSession ? (
              <TileDragPreview session={draggingSession} theme={theme} />
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
      {activeTiles.length === 0 && (
        <Landing
          mode="all-minimized"
          minimizedCount={minTiles.length}
          onCreate={onCreate}
          onRestoreAll={() => restoreAll(minTileIds, currentGroup)}
        />
      )}
      {overflow && (
        <div
          className="eyebrow"
          style={{
            flexShrink: 0,
            padding: 'var(--s-2) var(--s-4)',
            textAlign: 'center',
            color: 'var(--fg-3)',
            borderTop: '1px solid var(--line-1)',
          }}
        >
          + {filtered.length - MAX_TILES} more {filtered.length - MAX_TILES === 1 ? 'session' : 'sessions'} hidden — refine the filter or open from the sidebar
        </div>
      )}
    </div>
  );
}

// ─── SortableMosaicTile ───────────────────────────────────────────────────────

type MosaicTileSharedProps = {
  idx: number;
  /** Number of grid tracks this tile spans along the flow axis (rows, or columns when stacked). */
  span: number;
  /** Stacked layout: tiles flow row-major and `span` covers column tracks. */
  stacked: boolean;
  session: SessionInfo;
  socket: TypedSocket;
  theme: 'dark' | 'light';
  groupColor?: string | null;
  isFocused: boolean;
  windowFocused: boolean;
  // Focus reporting takes the session id so the parent callback can stay stable.
  onXtermFocus: (id: string) => void;
  onXtermBlur: () => void;
  autoFocus?: boolean;
  // Session-taking handlers: the tile passes its own `session`/`id`, letting the
  // parent supply stable (useCallback) references so React.memo can short-circuit.
  onToggleMinimize: (id: string) => void;
  isMinimizing?: boolean;
  isRestoring?: boolean;
  isReflowing?: boolean;
  onOpen: (id: string) => void;
  onKill: (session: SessionInfo) => void;
  onRestart: (session: SessionInfo) => void;
  /** Reopen the last Claude conversation (offered only when canResume). */
  onResume?: (session: SessionInfo) => void;
  /** Mark-as-done handler; gated by `canMarkDone` for whether the button shows. */
  onMarkDone?: (session: SessionInfo) => void;
  canMarkDone?: boolean;
  /** Merge handler; gated by `canMerge` for whether the button shows. */
  onMerge?: (session: SessionInfo) => void;
  canMerge?: boolean;
  /** Beta F13: chains from this shell; undefined while the flag is off. */
  chainCount?: number;
  onClone?: (session: SessionInfo) => void;
  onFocusDiff?: (id: string) => void;
  onFocusExplorer?: (id: string) => void;
  onFocusTerminal?: (id: string) => void;
  onOpenDiff?: (id: string) => void;
  shortcuts?: ResolvedShortcuts;
  searchOpen?: boolean;
  /** Open this tile's terminal search bar; receives the session id so the parent can stay stable. */
  onOpenSearch?: (id: string) => void;
  onCloseSearch?: () => void;
  /** True while this tile is the notification-click target; triggers glow + terminal focus. */
  isNotified?: boolean;
  /** Pinned header actions, terminal badge and running-progress treatment, all from config. */
  quickActions: readonly TileQuickAction[];
  showTerminalBadge: boolean;
  runningIndicator: TileRunningIndicator;
  /** Usage chip in the header; null/absent when the meter is off. */
  usageMeter?: UsageMeterState | null;
  /** Native terminal engine decision for THIS session (see
   *  resolveTerminalEngine) — availability is resolved once by the Mosaic
   *  root, but the outcome is per-session. Still a plain boolean, so it
   *  compares by value and can't bust MosaicTile's memo. */
  nativeEngine: boolean;
  /** This session's agent definition (stable reference), for the exited card. */
  agentDef?: AgentDefinition;
};

function SortableMosaicTile(props: MosaicTileSharedProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.session.id });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={{ ...style, minWidth: 0, [props.stacked ? 'gridColumn' : 'gridRow']: `span ${props.span}` }}
    >
      <MosaicTile
        {...props}
        dragHandleListeners={listeners}
        dragHandleAttributes={attributes}
      />
    </div>
  );
}

// ─── TileDragPreview ──────────────────────────────────────────────────────────

function TileDragPreview({ session }: { session: SessionInfo; theme: 'dark' | 'light' }) {
  return (
    <div className="argus-tile argus-tile-drag-overlay" data-status={displayStatus(session)}>
      <div className="argus-tile-header">
        <AgentGlyph agent={session.agentType} size={16} />
        <StatusDot status={displayStatus(session)} size={7} />
        <span className="argus-tile-name" style={{ color: 'var(--fg-0)' }}>{shellLabel(session)}</span>
        <span className="argus-tile-status argus-status" data-status={displayStatus(session)}>
          {STATUS_LABELS[displayStatus(session)]}
        </span>
      </div>
    </div>
  );
}

// ─── SortableChip ────────────────────────────────────────────────────────────

function SortableChip({ session, onClick, isNew, windowBadge }: { session: SessionInfo; onClick: () => void; isNew?: boolean; windowBadge?: string }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: session.id });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.3 : 1,
  };
  return (
    <button
      ref={setNodeRef}
      className={chipClass(session, isNew ? 'argus-chip--entering' : undefined)}
      style={style}
      onClick={onClick}
      {...listeners}
      {...attributes}
    >
      <StatusDot status={displayStatus(session)} size={6} />
      <AgentGlyph agent={session.agentType} size={14} />
      <span className="argus-chip-label">{session.name}</span>
      {windowBadge && <span className="argus-chip-window-badge">{windowBadge}</span>}
      <ChipMarks session={session} />
    </button>
  );
}

// ─── ChipDragPreview ──────────────────────────────────────────────────────────

function ChipDragPreview({ session }: { session: SessionInfo }) {
  return (
    <button type="button" className={chipClass(session, 'argus-chip-drag-overlay')}>
      <StatusDot status={displayStatus(session)} size={6} />
      <AgentGlyph agent={session.agentType} size={14} />
      <span className="argus-chip-label">{session.name}</span>
      <ChipMarks session={session} />
    </button>
  );
}

// ─── MosaicTile ───────────────────────────────────────────────────────────────

function MosaicTileInner({
  idx,
  session,
  dragHandleListeners,
  dragHandleAttributes,
  socket,
  theme,
  groupColor,
  isFocused,
  windowFocused,
  onXtermFocus,
  onXtermBlur,
  autoFocus,
  isNotified,
  onToggleMinimize,
  isMinimizing,
  isRestoring,
  isReflowing,
  onOpen,
  onKill,
  onRestart,
  onResume,
  onMarkDone,
  canMarkDone,
  onMerge,
  canMerge,
  chainCount,
  onClone,
  agentDef,
  onFocusDiff,
  onFocusExplorer,
  onFocusTerminal,
  onOpenDiff,
  shortcuts,
  searchOpen,
  onOpenSearch,
  onCloseSearch,
  quickActions,
  showTerminalBadge,
  runningIndicator,
  usageMeter,
  nativeEngine,
}: MosaicTileSharedProps & {
  dragHandleListeners?: ReturnType<typeof useSortable>['listeners'];
  dragHandleAttributes?: ReturnType<typeof useSortable>['attributes'];
}) {
  const sessionMenu = useSessionMenu();
  const modalOpen = useFullScreenSuppressed();
  // A partial surface (popover, launch card) hides this tile's native overlay
  // too; without the placeholder the tile would go blank.
  const overlayHidden = useOverlayHidden(session.id);
  // Stable wrapper so TerminalShell's memo isn't busted by a fresh closure here.
  const sessionId = session.id;
  const handleFocusChange = useCallback(
    (f: boolean) => { if (f) onXtermFocus(sessionId); else onXtermBlur(); },
    [onXtermFocus, onXtermBlur, sessionId],
  );
  // TerminalShell's onOpenSearch is no-arg; bind this tile's id here.
  const handleOpenSearch = useCallback(
    () => onOpenSearch?.(sessionId),
    [onOpenSearch, sessionId],
  );
  const tileRootRef = useRef<HTMLDivElement>(null);
  // Header info sheds by priority as the tile narrows; the actions never do.
  const infoRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const renaming = sessionMenu.isRenaming(session.id, 'tile');
  const terminalKind = showTerminalBadge ? kindOf(session.runMode, nativeEngine ? 'native' : 'web') : undefined;
  const headerInfo = shedInfo(session, { usageMeter, chainCount, terminalKind });
  const shed = useHeaderShed(infoRef, nameRef, [
    shellLabel(session), !!groupColor, session.hasGitChanges, renaming, shedKey(headerInfo), quickActions.join(','),
  ].join('|'), quickActions.length);
  const showPills = shed < SHED.pills;
  const nameHint = 'Click to rename · right-click for actions';
  // Capture autoFocus at mount: true means this tile is being restored from the
  // minimized row and should skip the staggered entrance animation (which would
  // make it a ghost for up to idx*40ms due to the `backwards` fill mode delay).
  // Capture autoFocus once at mount via useState initializer (reading a ref's
  // .current during render is disallowed); the value never updates afterward.
  const [skipAnimation] = useState(autoFocus);

  // Notification-click: scroll into view and increment focusToken to request xterm focus.
  const [focusToken, setFocusToken] = useState(0);
  const prevNotified = useRef(false);
  useEffect(() => {
    if (isNotified && !prevNotified.current) {
      tileRootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      setFocusToken((t) => t + 1);
    }
    prevNotified.current = !!isNotified;
  }, [isNotified]);
  const startRename = () => sessionMenu.beginRename(session.id, 'tile');

  // Menu and tooltip labels come from the live binding, so a rebind in settings
  // cannot leave the ⋯ menu advertising a key that no longer does anything.
  const comboLabel = (id: ShortcutActionId): string | undefined =>
    shortcuts ? formatCombo(shortcuts[id]) : undefined;

  // The pinned actions, left to right. A narrow tile sheds them last-first
  // (headerShed); every one is always in the ⋯ menu as well.
  const quickHandlers: Record<TileQuickAction, { run: () => void; available: boolean }> = {
    diff:    { run: () => { if (onFocusDiff) onFocusDiff(session.id); else onOpenDiff?.(session.id); }, available: !!(onFocusDiff || onOpenDiff) },
    files:   { run: () => onFocusExplorer?.(session.id), available: !!onFocusExplorer },
    shell:   { run: () => onFocusTerminal?.(session.id), available: !!onFocusTerminal },
    clone:   { run: () => onClone?.(session),            available: !!onClone },
    restart: { run: () => onRestart(session),            available: true },
    done:    { run: () => onMarkDone?.(session),         available: !!onMarkDone && !!canMarkDone },
    apply:   { run: () => onMerge?.(session),            available: !!onMerge && !!canMerge },
  };
  const shownQuickActions = quickActions.slice(0, visibleQuickActions(shed, quickActions.length));

  const tileClass = [
    'argus-tile',
    isMinimizing && 'argus-tile--minimizing',
    isRestoring  && 'argus-tile--restoring',
    isReflowing  && 'argus-tile--reflowing',
    isNotified   && 'argus-tile--notified',
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={tileRootRef}
      className={tileClass}
      data-status={displayStatus(session)}
      style={{ ['--i' as string]: idx, ...(skipAnimation && !isRestoring ? { animation: 'none' } : {}) } as CSSProperties}
    >
      {(!isFocused || !windowFocused) && (
        <div className="argus-tile-overlay" />
      )}
      {/* Header: identity is permanent. Nothing here ever slides, so no hover
          state can strand the name off-screen (the pre-0.22 swap could). */}
      <div
        className="argus-tile-header"
        {...identityEdgeProps(session.color, theme === 'dark')}
        {...dragHandleListeners}
        {...dragHandleAttributes}
      >
        {/* Info region: takes the leftover width and clips, so nothing in it
            can ever push the actions out (see headerShed for the order). */}
        <div ref={infoRef} className="argus-tile-info" data-testid="tile-info" data-shed={shed}>
          <AgentGlyph agent={session.agentType} size={16} />
          {groupColor && (
            <span
              aria-hidden
              style={{ width: 7, height: 7, borderRadius: '50%', background: groupColor, flexShrink: 0 }}
            />
          )}
          <StatusDot status={displayStatus(session)} size={7} />
          <SessionIdentity session={session} />

          {renaming ? (
            <SessionRenameInput
              initial={shellLabel(session)}
              onCommit={(v) => sessionMenu.commitRename(session.id, v)}
              onCancel={sessionMenu.cancelRename}
              style={{ flex: '0 1 220px', fontSize: 'var(--t-sm)' }}
            />
          ) : (
            <Tooltip content={<ShedTooltip hint={nameHint} rows={shedRows(headerInfo, shed)} />}>
              <span
                ref={nameRef}
                role="button"
                tabIndex={0}
                className="argus-tile-name"
                aria-label={`Rename ${shellLabel(session)}`}
                onClick={(e) => { e.stopPropagation(); startRename(); }}
                onContextMenu={(e) => sessionMenu.openMenu(session, e, 'tile')}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); startRename(); } }}
                style={{ color: 'var(--fg-0)' }}
              >
                {shellLabel(session)}
              </span>
            </Tooltip>
          )}

          {showPills && session.worktreeBranch && (
            <Tooltip content={session.worktreeBranch}>
              <span className="argus-tile-branch">{session.worktreeBranch.replace(/^argus\//, '')}</span>
            </Tooltip>
          )}
          {showPills && <StaleChip staleDays={session.worktreeStaleDays} />}
          {showPills && <AgentsChip count={session.agentsRunning ?? 0} />}
          {shed < SHED.badge && showTerminalBadge && <TerminalBadge runMode={session.runMode} nativeEngine={nativeEngine} />}
          {/* A Shell with integration reports git for wherever it cd'd to; that
              replaces the start-folder dirty dot, which would describe another repo. */}
          {session.shellGit !== undefined ? (
            showPills && session.cwd && session.shellGit && <ShellGitChip cwd={session.cwd} git={session.shellGit} />
          ) : session.hasGitChanges && (
            <Tooltip content="Uncommitted changes">
              <span className="argus-tile-dirty" />
            </Tooltip>
          )}

          {showPills && <ChainChip count={chainCount} />}
          {showPills && session.pr && <PrChip pr={session.pr} />}
          {usageMeter && shed < SHED.ctx && (
            <UsageChip agentType={session.agentType} usage={session.usage} plan={planFor(usageMeter.plans, session.agentType)} view={usageMeter} omit={usageOmit(shed)} />
          )}

          {shed < SHED.status && (
            <span className="argus-tile-status argus-status" data-status={displayStatus(session)}>
              {STATUS_LABELS[displayStatus(session)]}
            </span>
          )}
        </div>

        {/* [actions…] ┃ [minimize] [expand] [close] ┃ [⋯] — a rule per group: the
            pinned actions, the window controls, the menu. ⋯ sits last so its popup
            lines up with the tile's right edge instead of hanging inside it. The
            leading rule is dropped when no action is pinned (or all are shed). Close
            is the third window control, as in a real title bar; it carries no
            standing red — `hover-danger` colors it only on hover, so a benign
            header has no permanent alarm in it. */}
        <div className="argus-tile-actions">
          {shownQuickActions.map((id) => {
            const meta = tileActionMeta(id);
            const handler = quickHandlers[id];
            const combo = meta.shortcutId ? comboLabel(meta.shortcutId) : undefined;
            const dirtyDiff = id === 'diff' && session.hasGitChanges;
            return (
              <IconButton
                key={id}
                icon={meta.icon}
                label={meta.label}
                detail={dirtyDiff ? 'Uncommitted changes' : undefined}
                shortcut={combo}
                size="sm"
                style={dirtyDiff ? { color: 'var(--dirty)' } : undefined}
                disabled={!handler.available}
                onClick={(e) => { e.stopPropagation(); handler.run(); }}
              />
            );
          })}
          {shownQuickActions.length > 0 && <span className="argus-tile-winsep" aria-hidden />}
          <IconButton icon={Minus} label="Minimize" size="sm"
            onClick={(e) => { e.stopPropagation(); onToggleMinimize(session.id); }} />
          <IconButton icon={Maximize2} label="Expand" size="sm"
            onClick={(e) => { e.stopPropagation(); onOpen(session.id); }} />
          <IconButton
            icon={CircleX}
            label="Close session"
            shortcut={comboLabel('close-shell')}
            size="sm"
            className="hover-danger"
            onClick={(e) => { e.stopPropagation(); onKill(session); }}
          />
          <span className="argus-tile-winsep" aria-hidden />
          <IconButton
            icon={MoreHorizontal}
            label="Session actions"
            size="sm"
            // The app's one session menu, anchored under this button — the
            // same list as right-clicking the name.
            onClick={(e) => { e.stopPropagation(); sessionMenu.openMenuAt(session, e.currentTarget, 'tile'); }}
          />
        </div>

        {runningIndicator === 'hairline' && sortStatus(displayStatus(session)) === 'running' && (
          <span className="argus-tile-prog" aria-hidden><i /></span>
        )}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: 'flex', position: 'relative' }}>
        <ErrorBoundary key={session.id} label={session.name}>
          <TerminalShell session={session} socket={socket} theme={theme} status={displayStatus(session)} autoFocus={autoFocus} onFocusChange={handleFocusChange} shortcuts={shortcuts} searchOpen={searchOpen} onOpenSearch={onOpenSearch ? handleOpenSearch : undefined} onCloseSearch={onCloseSearch} requestFocusToken={focusToken} useNative={nativeEngine} dimmed={!isFocused || !windowFocused} />
        </ErrorBoundary>
        {session.status === 'exited' && !nativeEngine && (
          <ExitedCard
            runMode={session.runMode}
            folderPath={session.folderPath}
            onRestart={() => onRestart(session)}
            onResume={onResume ? () => onResume(session) : undefined}
            onClone={onClone ? () => onClone(session) : undefined}
            {...exitedCardExitProps(session, agentDef)}
          />
        )}
        {(modalOpen || overlayHidden) && <ModalPlaceholder status={displayStatus(session)} />}
      </div>
    </div>
  );
}

// Memoized leaf: the Mosaic parent re-renders on every focus / window-focus /
// animation-set change, but each tile should only re-render when its own props
// actually change. All handler props are stabilized in the parent (useCallback
// + ref mirroring), so a shallow prop compare short-circuits unrelated renders.
const MosaicTile = memo(MosaicTileInner);
