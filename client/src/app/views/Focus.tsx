import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_CONFIG, type SessionInfo, type TerminalEngine, type TileRunningIndicator, type MosaicOrientation, type AgentDefinition } from '@argus/shared';
import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@argus/shared';
import { Copy, GitCompare, FolderOpen, Minimize2, CircleX, RotateCcw, ChevronUp, Bug, Activity, SquareTerminal, MessagesSquare, MoreHorizontal } from 'lucide-react';
import { AgentGlyph } from '../ui/AgentGlyph.js';
import { ShellGitChip } from '../ui/ShellGitChip.js';
import { UsageChip } from '../ui/UsageChip.js';
import { planFor, type UsageMeterState } from '../../utils/usageFormat.js';
import { PrChip } from '../ui/PrChip.js';
import { StaleChip } from '../ui/StaleChip.js';
import { AgentsChip } from '../ui/AgentsChip.js';
import { SHED, shedInfo, shedKey, shedRows, usageOmit, useHeaderShed } from '../ui/headerShed.js';
import { ShedTooltip } from '../ui/ShedTooltip.js';
import { workRoot } from '../../utils/workRoot.js';
import { ChipStrip } from '../ui/ChipStrip.js';
import { ReplyBar } from '../ui/ReplyBar.js';
import { TerminalShell } from '../ui/TerminalShell.js';
import { ChatView, TERMINAL_SHEET_BAR_PX } from '../ui/chat/ChatView.js';
import { ChatAgentSheet } from '../ui/chat/ChatAgentSheet.js';
import { useOpenedAgent } from '../../hooks/useAgentChat.js';
import { useChatViewMode, type SessionViewMode } from '../../hooks/useChatViewMode.js';
import { supportsChatView } from '../../utils/chat.js';
import { ExitedCard } from '../ui/ExitedCard.js';
import { exitedCardExitProps } from '../../utils/agentExit.js';
import { resolveAgentDef } from '../../constants/builtinAgents.js';
import { ModalPlaceholder } from '../ui/ModalPlaceholder.js';
import { useFullScreenSuppressed } from '../../hooks/useFullScreenSuppressed.js';
import { useOverlayHidden } from '../../hooks/useOverlayHidden.js';
import { StatusPill, StatusDot, DirtyBadge, Button, IconButton, Tooltip, Spinner, Icon, Row, Spacer } from '../../components/primitives/index.js';
import { shellLabel } from '../../utils/sessionLabel.js';
import { useSessionMenu } from '../ui/sessionMenuContext.js';
import { SessionRenameInput } from '../ui/SessionRenameInput.js';
import { SessionIdentity } from '../ui/SessionIdentity.js';
import { identityEdgeProps } from '../../utils/sessionIdentity.js';
import { CompanionTerminalPanel } from '../panels/CompanionTerminalPanel.js';
import { ActivityPanel } from '../panels/ActivityPanel.js';
import { useNativeTerminalAvailable, resolveTerminalEngine } from '../../hooks/useNativeEngine.js';
import { TerminalBadge } from '../ui/TerminalBadge.js';
import { kindOf } from '../ui/terminalKind.js';
// Monaco-backed workbench panels are lazy-loaded so the heavy editor bundle is
// only fetched when a user actually opens the code explorer / diff view
// (e.g. /mobile never mounts these).
const DiffWorkbench = lazy(() =>
  import('../panels/DiffWorkbench.js').then((m) => ({ default: m.DiffWorkbench })),
);
const ExplorerWorkbench = lazy(() =>
  import('../panels/ExplorerWorkbench.js').then((m) => ({ default: m.ExplorerWorkbench })),
);
const PrDiffView = lazy(() =>
  import('../panels/PrDiffView.js').then((m) => ({ default: m.PrDiffView })),
);
import { ResizeDivider } from '../../components/ResizeDivider.js';
import { ErrorBoundary } from '../../components/ErrorBoundary.js';
import { isMaximizedPanel, type SidePanel } from '../types.js';
import type { ResolvedShortcuts } from '../../keyboard/useShortcuts.js';
import { displayStatus, sortStatus } from '../../utils/displayStatus.js';

const SIDE_PANEL_WIDTH_KEY = 'argus.focus.sidePanelWidth';
const SIDE_PANEL_MIN = 240;
const SIDE_PANEL_MAX = 720;
const SIDE_PANEL_DEFAULT = 320;
// Stacked layout: the companion shell docks under the conversation instead.
const BOTTOM_PANEL_HEIGHT_KEY = 'argus.focus.bottomPanelHeight';
const BOTTOM_PANEL_MIN = 120;
const BOTTOM_PANEL_MAX = 720;
const BOTTOM_PANEL_DEFAULT = 280;
// The conversation keeps at least this much height when the shell is docked
// below it; the stored shell height is a preference that yields to it.
const CONVERSATION_MIN_HEIGHT = 200;
const PEEK_HEIGHT = 34;

function readStoredSize(key: string, min: number, max: number, fallback: number): number {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(key);
  const n = raw ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const readStoredWidth = () => readStoredSize(SIDE_PANEL_WIDTH_KEY, SIDE_PANEL_MIN, SIDE_PANEL_MAX, SIDE_PANEL_DEFAULT);
const readStoredHeight = () => readStoredSize(BOTTOM_PANEL_HEIGHT_KEY, BOTTOM_PANEL_MIN, BOTTOM_PANEL_MAX, BOTTOM_PANEL_DEFAULT);

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface FocusProps {
  /** Progress hairline under the header while running — same setting as the mosaic tiles. */
  runningIndicator?: TileRunningIndicator;
  /** Usage chip in the header (Claude, Codex); null/absent when the meter is off. */
  usageMeter?: UsageMeterState | null;
  /** Universal / Advanced / Native pill by the name — same setting as the mosaic tiles (default: shown). */
  showTerminalBadge?: boolean;
  /** Mosaic layout setting: 'vertical' (stacked) docks the companion shell below the conversation instead of beside it. */
  orientation?: MosaicOrientation;
  /** The Session Inspector is docked as a right-hand column: the companion shell moves below the conversation to leave it the side. */
  inspectorColumn?: boolean;
  /** The Session Inspector is on screen (either placement): it shows usage, git and PR, so the header drops those chips. */
  inspectorShown?: boolean;
  sessions: SessionInfo[];
  active: SessionInfo;
  socket: TypedSocket;
  theme: 'dark' | 'light';
  sidePanel: SidePanel;
  filter?: string;
  onSelect: (id: string) => void;
  onReorder: (newOrderedIds: string[]) => void;
  /** App-wide fallback when a session has no stored engine preference. */
  defaultTerminalEngine?: TerminalEngine;
  /** App-wide fallback view for Claude shells with no per-session choice;
   *  null while the config is still loading. */
  defaultSessionView?: SessionViewMode | null;
  /** True when a session is owned by a different window (multi-window). */
  isForeign?: (id: string) => boolean;
  /** Label of the window that owns a foreign session, for the OTHERS strip badge. */
  foreignLabel?: (id: string) => string;
  onBack: () => void;
  onToggleDiff: () => void;
  onToggleExplorer: () => void;
  onToggleTerminal: () => void;
  /** Beta F6 (`betaActivityTimeline`): show the Activity button and panel. Off ⇒ nothing renders. */
  activityEnabled?: boolean;
  onToggleActivity?: () => void;
  /** Maximize the diff tool window over the shell (optionally focused on a file). */
  onExpandDiff: (file?: string) => void;
  /** Open a file in the Monaco editor at a line (cmd+click go-to-def from the diff). */
  onOpenFileInEditor: (filePath: string, lineNumber?: number) => void;
  /** Close the maximized tool window, returning to the shell. */
  onRestore: () => void;
  onClone: () => void;
  /** The user's custom agents (config), to name a missing agent command on the exited card. */
  customAgents?: AgentDefinition[];
  onKill: () => void;
  onRestart: () => void;
  /** Reopen the last Claude conversation; pass only when it applies (canResume). */
  onResume?: () => void;
  /** Write a diagnostics dump for this session to disk (debug action). */
  onDumpDiagnostics: () => void;
  /** Show the diagnostics dump button (gated by the developer-tools setting). */
  showDiagnostics: boolean;
  shortcuts?: ResolvedShortcuts;
  searchOpen?: boolean;
  onOpenSearch?: () => void;
  onCloseSearch?: () => void;
}

export function Focus({
  runningIndicator = 'hairline',
  usageMeter,
  showTerminalBadge = true,
  orientation = 'horizontal',
  inspectorColumn = false,
  inspectorShown = false,
  sessions,
  active,
  socket,
  theme,
  sidePanel,
  filter,
  onSelect,
  onReorder,
  defaultTerminalEngine,
  defaultSessionView = DEFAULT_CONFIG.defaultSessionView,
  isForeign,
  foreignLabel,
  onBack,
  onToggleDiff,
  onToggleExplorer,
  onToggleTerminal,
  activityEnabled = false,
  onToggleActivity,
  onExpandDiff,
  onOpenFileInEditor,
  onRestore,
  onClone,
  customAgents,
  onKill,
  onRestart,
  onResume,
  onDumpDiagnostics,
  showDiagnostics,
  shortcuts,
  searchOpen,
  onOpenSearch,
  onCloseSearch,
}: FocusProps) {
  const [copied, setCopied] = useState(false);
  const sessionMenu = useSessionMenu();
  const [terminalFocused, setTerminalFocused] = useState(false);
  const [sidePanelWidth, setSidePanelWidth] = useState<number>(readStoredWidth);
  const [bottomPanelHeight, setBottomPanelHeight] = useState<number>(readStoredHeight);
  const [isResizing, setIsResizing] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  // The Chat's terminal sheet (F6) is open: inset the terminal below its bar and hand it the keyboard.
  const [chatSheet, setChatSheet] = useState(false);
  const [openAgent, setOpenAgent] = useOpenedAgent(active);
  const onChatSheet = useCallback((open: boolean) => {
    setChatSheet(open);
    if (open) setFocusToken((t) => t + 1);
  }, []);
  const dragStateRef = useRef<{ start: number; startSize: number } | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  // Native terminal overlay (Phase 1, dark by default): opt in via build flag,
  // then confirm the addon actually loaded in this process before trusting it.
  // Availability is shared with Mosaic via useNativeTerminalAvailable so the
  // two surfaces cannot disagree on whether native is possible at all; the
  // per-session decision on top of that goes through resolveTerminalEngine.
  const nativeAvailable = useNativeTerminalAvailable();
  const useNativeTerminal = resolveTerminalEngine(active.terminalEngine, defaultTerminalEngine, nativeAvailable);
  // Header info sheds by priority as the pane narrows; the actions never do.
  const infoRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const renaming = sessionMenu.isRenaming(active.id, 'focus');
  // The header never shows the branch; with the inspector up, no git, PR or usage either.
  const headerInfo = shedInfo(active, {
    usageMeter: inspectorShown ? null : usageMeter, branch: false, gitAndPr: !inspectorShown,
    terminalKind: showTerminalBadge ? kindOf(active.runMode, useNativeTerminal ? 'native' : 'web') : undefined,
  });
  const shed = useHeaderShed(infoRef, nameRef, [
    shellLabel(active), active.hasGitChanges, inspectorShown, renaming, shedKey(headerInfo),
  ].join('|'));
  const showPills = shed < SHED.pills;
  // Side panels dock below the conversation in the stacked layout, and beside
  // it otherwise — unless the inspector column already holds the right side.
  const stacked = orientation === 'vertical' || inspectorColumn;

  const modalOpen = useFullScreenSuppressed();
  // A partial surface (popover, launch card) hides this tile's native overlay
  // too; without the placeholder the tile would go blank.
  const overlayHidden = useOverlayHidden(active.id);

  const sendInput = (data: string) => {
    socket.emit('session:input', { sessionId: active.id, data });
  };

  // Chat view (B1): Claude sessions only, chosen per session; sessions with no
  // choice follow the app-wide defaultSessionView.
  const chatCapable = supportsChatView(active.agentType);
  const [viewMode, setViewMode] = useChatViewMode(active.id, defaultSessionView ?? null);
  const chatMode = chatCapable && viewMode === 'chat';
  // Config not loaded yet and no stored choice: cover the shell rather than
  // flash the terminal and swap to Chat once the default arrives.
  const viewPending = chatCapable && viewMode === null;

  useEffect(() => {
    window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(sidePanelWidth));
  }, [sidePanelWidth]);

  useEffect(() => {
    window.localStorage.setItem(BOTTOM_PANEL_HEIGHT_KEY, String(bottomPanelHeight));
  }, [bottomPanelHeight]);

  // Drop terminal-focus when the active session changes (adjust-during-render).
  const [focusedSession, setFocusedSession] = useState(active.id);
  if (focusedSession !== active.id) {
    setFocusedSession(active.id);
    setTerminalFocused(false);
  }

  const onResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragStateRef.current = stacked
      ? { start: e.clientY, startSize: bottomPanelHeight }
      : { start: e.clientX, startSize: sidePanelWidth };
    setIsResizing(true);
  }, [stacked, bottomPanelHeight, sidePanelWidth]);

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (e: MouseEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      // The panel sits after the divider, so dragging toward it grows the panel.
      if (stacked) {
        const delta = drag.start - e.clientY;
        // Cap at what the window can give without squeezing the conversation,
        // so the stored height never exceeds what was actually visible.
        const avail = splitRef.current
          ? splitRef.current.clientHeight - CONVERSATION_MIN_HEIGHT
          : BOTTOM_PANEL_MAX;
        const max = Math.max(BOTTOM_PANEL_MIN, Math.min(BOTTOM_PANEL_MAX, avail));
        setBottomPanelHeight(Math.min(max, Math.max(BOTTOM_PANEL_MIN, drag.startSize + delta)));
      } else {
        const delta = drag.start - e.clientX;
        setSidePanelWidth(Math.min(SIDE_PANEL_MAX, Math.max(SIDE_PANEL_MIN, drag.startSize + delta)));
      }
    };
    const onUp = () => {
      dragStateRef.current = null;
      setIsResizing(false);
      // The terminal withheld every intermediate width (one duplicated block
      // each). Nothing else will re-measure now that the size stopped changing,
      // so ask for the one refit that reports the width the user settled on.
      setTimeout(() => window.dispatchEvent(new Event('terminal:refit')), 0);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = stacked ? 'row-resize' : 'col-resize';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = prevCursor;
    };
  }, [isResizing, stacked]);

  const panelForActive =
    sidePanel && sidePanel.sessionId === active.id && (sidePanel.kind !== 'activity' || activityEnabled)
      ? sidePanel
      : null;
  const maximized = isMaximizedPanel(panelForActive) ? panelForActive : null;
  const dockedOpen = !!panelForActive && !maximized;

  // Restore the split and re-focus / re-fit the terminal (keeps xterm mounted while
  // maximized; the cold-remount garble is avoided — see argus-terminal-replay).
  const restoreToShell = useCallback(() => {
    onRestore();
    setFocusToken((t) => t + 1);
    // Let layout settle, then make xterm re-measure its now-visible container.
    setTimeout(() => window.dispatchEvent(new Event('terminal:refit')), 60);
  }, [onRestore]);

  const onShellClick = useCallback(() => {
    if (maximized) restoreToShell();
    else onToggleTerminal();
  }, [maximized, restoreToShell, onToggleTerminal]);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <ChipStrip sessions={sessions} activeId={active.id} filter={filter} onSelect={onSelect} onReorder={onReorder} isForeign={isForeign} foreignLabel={foreignLabel} />

      <div ref={splitRef} style={{ flex: 1, display: 'flex', flexDirection: stacked ? 'column' : 'row', minHeight: 0 }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: stacked ? CONVERSATION_MIN_HEIGHT : 0 }}>
          <Row
            gap={3}
            data-identity-edge={identityEdgeProps(active.color, theme === 'dark')['data-identity-edge']}
            style={{
              ...identityEdgeProps(active.color, theme === 'dark').style,
              position: 'relative', // anchors the running hairline
              height: 'var(--h-panel-header)',
              boxSizing: 'border-box',
              padding: '0 var(--s-4)',
              background: 'var(--bg-1)',
              borderBottom: '1px solid var(--line-2)',
              flexShrink: 0,
            }}
          >
            {/* Info region: leftover width, clipped, shed by priority (headerShed),
                so it can never push the actions after it out of view. */}
            <div ref={infoRef} className="argus-tile-info" data-testid="focus-info" data-shed={shed} style={{ gap: 'var(--s-3)' }}>
              <AgentGlyph agent={active.agentType} size={16} />
              {shed < SHED.status ? <StatusPill status={displayStatus(active)} /> : <StatusDot status={displayStatus(active)} size={7} />}
              <SessionIdentity session={active} />
              {renaming ? (
                <SessionRenameInput
                  initial={shellLabel(active)}
                  onCommit={(v) => sessionMenu.commitRename(active.id, v)}
                  onCancel={sessionMenu.cancelRename}
                  style={{ flex: '0 1 260px', fontSize: 'var(--t-sm)' }}
                />
              ) : (
              <Tooltip content={<ShedTooltip hint="Click to copy path · right-click for actions" rows={shedRows(headerInfo, shed)} />}>
                <span
                  ref={nameRef}
                  role="button"
                  tabIndex={0}
                  aria-label={copied ? 'Path copied' : `Copy path ${active.folderPath}`}
                  onContextMenu={(e) => sessionMenu.openMenu(active, e, 'focus')}
                  onClick={() => {
                    void navigator.clipboard.writeText(active.folderPath);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void navigator.clipboard.writeText(active.folderPath);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1200);
                    }
                  }}
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 'var(--t-sm)',
                    fontWeight: 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    color: copied ? 'var(--accent)' : 'var(--fg-0)',
                    minWidth: 0,
                  }}
                >
                  {copied ? 'Copied path' : shellLabel(active)}
                </span>
              </Tooltip>
              )}
              {shed < SHED.badge && showTerminalBadge && <TerminalBadge runMode={active.runMode} nativeEngine={useNativeTerminal} />}
              {/* Git, PR and usage live in the Session Inspector; they come back
                  here only while it is hidden, so the information never vanishes. */}
              {!inspectorShown && (active.shellGit !== undefined ? (
                showPills && active.cwd && active.shellGit && <ShellGitChip cwd={active.cwd} git={active.shellGit} />
              ) : active.hasGitChanges && <DirtyBadge onClick={() => onExpandDiff()} />)}
              {showPills && <StaleChip staleDays={active.worktreeStaleDays} />}
              {showPills && <AgentsChip count={active.agentsRunning ?? 0} />}
              {showPills && !inspectorShown && active.pr && <PrChip pr={active.pr} />}
              {!inspectorShown && usageMeter && shed < SHED.ctx && (
                <UsageChip agentType={active.agentType} usage={active.usage} plan={planFor(usageMeter.plans, active.agentType)} view={usageMeter} omit={usageOmit(shed)} />
              )}
            </div>
            <div data-testid="focus-actions" style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-3)', flex: 'none' }}>
              {chatCapable && (
                <div role="group" aria-label="Session view" className="argus-view-toggle">
                  <Button
                    title="Show the terminal"
                    variant={viewMode === 'terminal' ? 'solid' : 'ghost'}
                    size="sm"
                    icon={SquareTerminal}
                    onClick={() => setViewMode('terminal')}
                  >
                    Terminal
                  </Button>
                  <Button
                    title="Show the conversation as chat (read from Claude's transcript)"
                    variant={chatMode ? 'solid' : 'ghost'}
                    size="sm"
                    icon={MessagesSquare}
                    onClick={() => setViewMode('chat')}
                  >
                    Chat
                  </Button>
                </div>
              )}
              {/* Tool windows: icon-only toggles, named by their tooltip. */}
              <IconButton icon={GitCompare} label="Diff" size="sm" active={sidePanel?.kind === 'diff'} pressed={sidePanel?.kind === 'diff'} onClick={onToggleDiff} />
              <IconButton icon={FolderOpen} label="Files" size="sm" active={sidePanel?.kind === 'explorer'} pressed={sidePanel?.kind === 'explorer'} onClick={onToggleExplorer} />
              {activityEnabled && onToggleActivity && (
                <IconButton
                  icon={Activity}
                  label="Activity"
                  size="sm"
                  active={!maximized && panelForActive?.kind === 'activity'}
                  pressed={!maximized && panelForActive?.kind === 'activity'}
                  onClick={onToggleActivity}
                />
              )}
              <IconButton
                icon={SquareTerminal}
                label="Shell"
                size="sm"
                active={!maximized && sidePanel?.kind === 'terminal'}
                pressed={!maximized && sidePanel?.kind === 'terminal'}
                onClick={onShellClick}
              />
              <div style={{ width: 1, height: 18, background: 'var(--line-2)', borderRadius: 'var(--r-1)', flexShrink: 0, margin: '0 var(--s-0-5)' }} />
              <IconButton icon={Minimize2} label="Exit focus" size="sm" onClick={onBack} />
              <IconButton icon={Copy} label="Start a new session from the same folder" size="sm" onClick={onClone} />
              {showDiagnostics && (
                <IconButton icon={Bug} label="Dump diagnostics to ~/.argus/diagnostics" size="sm" onClick={onDumpDiagnostics} />
              )}
              <IconButton icon={RotateCcw} label="Restart session" size="sm" onClick={onRestart} />
              <IconButton icon={CircleX} label="Close session" size="sm" onClick={onKill} />
              <IconButton
                icon={MoreHorizontal}
                label="Session actions"
                size="sm"
                onClick={(e) => sessionMenu.openMenuAt(active, e.currentTarget, 'focus')}
              />
            </div>
            {runningIndicator === 'hairline' && sortStatus(displayStatus(active)) === 'running' && (
              <span className="argus-tile-prog" aria-hidden><i /></span>
            )}
          </Row>

          {/* Terminal/reply region. The terminal stays mounted at all times; when a
              tool window is maximized it collapses to 0 height and the workbench
              overlays the region, with a clickable peek strip to return. */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
            <div
              style={{
                flex: maximized ? '0 0 0px' : 1,
                minHeight: 0,
                display: 'flex',
                overflow: 'hidden',
                position: 'relative',
                paddingTop: chatMode && chatSheet && !maximized ? TERMINAL_SHEET_BAR_PX : 0,
              }}
            >
              <ErrorBoundary key={`term-${active.id}`} label={active.name}>
                <TerminalShell
                  session={active}
                  socket={socket}
                  theme={theme}
                  status={displayStatus(active)}
                  focused={terminalFocused}
                  onFocusChange={setTerminalFocused}
                  // Entering Focus is a request to work in this shell: take
                  // keyboard focus on mount (and again once a native overlay
                  // has attached). Until this was explicit, a native shell got
                  // focus only because requestFocusToken 0 was mistaken for a
                  // request; once that was corrected, Focus opened with the
                  // shell unfocused and dimmed until clicked.
                  autoFocus
                  framed={false}
                  shortcuts={shortcuts}
                  searchOpen={searchOpen}
                  onOpenSearch={onOpenSearch}
                  onCloseSearch={onCloseSearch}
                  requestFocusToken={focusToken}
                  suspendResize={isResizing}
                  useNative={useNativeTerminal}
                />
              </ErrorBoundary>
              {active.status === 'exited' && !useNativeTerminal && (
                <ExitedCard
                  runMode={active.runMode}
                  folderPath={active.folderPath}
                  onRestart={onRestart}
                  onResume={onResume}
                  onClone={onClone}
                  {...exitedCardExitProps(active, resolveAgentDef(active.agentType, customAgents))}
                />
              )}
              {/* The Chat paints over a hidden terminal, unless its see-through terminal sheet is open. */}
              {(modalOpen || overlayHidden) && (!chatMode || chatSheet) && <ModalPlaceholder status={displayStatus(active)} />}
              {viewPending && (
                <div data-testid="view-pending" aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 3, background: 'var(--bg-0)' }} />
              )}
              {/* The terminal stays mounted under the chat, so switching back is instant. */}
              {chatMode && !maximized && (
                <ChatView
                  // Not bare `active.id`: the terminal's ErrorBoundary above is a
                  // SIBLING keyed by the same id, and React reconciles by key. A
                  // duplicate made it delete the old terminal's fiber but leave
                  // its DOM behind, so a native tile stayed on screen next to
                  // the new session's.
                  key={`chat-${active.id}`}
                  session={active}
                  socket={socket}
                  onShowTerminal={() => setViewMode('terminal')}
                  autoFocus
                  onTerminalSheet={onChatSheet}
                  onOpenAgent={setOpenAgent}
                />
              )}
              {chatMode && !maximized && openAgent && (
                <ChatAgentSheet session={active} agent={openAgent} onClose={() => setOpenAgent(null)} />
              )}
            </div>

            {!maximized && !chatMode && !viewPending && <ReplyBar session={active} onSend={sendInput} />}

            {maximized && (
              <>
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: PEEK_HEIGHT,
                    display: 'flex',
                    background: 'var(--bg-0)',
                    animation: 'argus-fade-in var(--dur-base) var(--ease)',
                  }}
                >
                  <Suspense
                    fallback={
                      <div
                        style={{
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--fg-2)',
                        }}
                      >
                        <Spinner size={20} />
                      </div>
                    }
                  >
                    {maximized.kind === 'prdiff' ? (
                      <PrDiffView
                        // Another PR clicked while one is open: start over.
                        key={maximized.pr.url}
                        session={active}
                        entry={maximized.pr}
                        onClose={restoreToShell}
                      />
                    ) : maximized.kind === 'diff' ? (
                      <DiffWorkbench
                        key={workRoot(active)}
                        session={active}
                        onClose={restoreToShell}
                        initialFile={maximized.file}
                        onOpenInEditor={onOpenFileInEditor}
                      />
                    ) : (
                      <ExplorerWorkbench
                        key={workRoot(active)}
                        session={active}
                        onClose={restoreToShell}
                        initialFilePath={maximized.filePath}
                        initialLine={maximized.lineNumber}
                        initialQuery={maximized.query}
                      />
                    )}
                  </Suspense>
                </div>
                <Tooltip content="Return to session">
                  <button
                    onClick={restoreToShell}
                    style={{
                      all: 'unset',
                      cursor: 'pointer',
                      position: 'absolute',
                      bottom: 0,
                      left: 0,
                      right: 0,
                      height: PEEK_HEIGHT,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 'var(--s-2)',
                      padding: '0 var(--s-4)',
                      background: 'var(--bg-1)',
                      borderTop: '1px solid var(--line-2)',
                      color: 'var(--fg-3)',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 'var(--t-tiny)',
                    }}
                  >
                    <Icon icon={SquareTerminal} size="sm" />
                    <span>Shell · collapsed</span>
                    <Spacer />
                    <span className="eyebrow" style={{ color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 'var(--s-1)' }}>
                      <Icon icon={ChevronUp} size="sm" /> Return
                    </span>
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        </div>

        {dockedOpen && (
          <ResizeDivider
            isDragging={isResizing}
            onMouseDown={onResizeStart}
            orientation={stacked ? 'horizontal' : 'vertical'}
          />
        )}
        {dockedOpen && panelForActive?.kind === 'terminal' && (
          <CompanionTerminalPanel
            session={active}
            socket={socket}
            theme={theme}
            placement={stacked ? 'bottom' : 'side'}
            size={stacked ? bottomPanelHeight : sidePanelWidth}
          />
        )}
        {dockedOpen && panelForActive?.kind === 'activity' && (
          <ActivityPanel
            session={active}
            socket={socket}
            placement={stacked ? 'bottom' : 'side'}
            size={stacked ? bottomPanelHeight : sidePanelWidth}
            onOpenFile={(filePath) => onOpenFileInEditor(filePath)}
          />
        )}
      </div>
    </div>
  );
}
