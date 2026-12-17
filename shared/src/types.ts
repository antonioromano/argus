export type SessionStatus = 'waiting' | 'running' | 'idle' | 'done' | 'exited';

// How a waiting-for-input shell stands out in the mosaic grid.
export type MosaicWaitingStyle = 'breathing' | 'flag';

// How mosaic tiles are arranged: side by side in columns, or stacked in rows.
export type MosaicOrientation = 'horizontal' | 'vertical';

export type BuiltinAgentId = 'claude' | 'gemini' | 'codex' | 'shell';
export type AgentType = BuiltinAgentId | string;

/** Agent id of the plain login shell: a session with no AI attached. It never
 *  reports 'waiting' or 'done' — only running (output streaming) / idle / exited. */
export const SHELL_AGENT_ID = 'shell';

/** Which terminal implementation renders a session. `web` (xterm.js) is the
 *  default and the universal fallback; `native` is a macOS-only preference that
 *  silently degrades to `web` on mobile, off-Electron, off-macOS, or if the
 *  native addon fails to load. */
export type TerminalEngine = 'web' | 'native';

/** How a session's agent process is hosted. `persistent` lives in the argusd
 *  daemon (or tmux) and survives an Argus quit; `direct` is spawned by the
 *  server with plain node-pty, like the ⌘T shell, and stops when Argus quits. */
export type RunMode = 'persistent' | 'direct';

/** Native lifecycle states an agent CLI can report (subset of SessionStatus).
 *  'done'/'exited' are Argus-level promotions, never reported natively. */
export type AgentSignalState = 'running' | 'waiting' | 'idle';

/** Canonical native lifecycle signal, after per-agent mapping. The ingestion
 *  route builds this from a validated request and hands it to the arbiter. */
export interface AgentSignal {
  sessionId: string;
  state: AgentSignalState;
  /** Native prompt/question text (e.g. Claude Notification.message); preferred over screen scraping. */
  promptText?: string;
  source: 'native';
  /** Raw payload — kept only in diagnostics, never trusted for control flow. */
  raw?: unknown;
}

/** Opt-in native-signal config for a custom agent (built-ins use their adapter). */
export interface AgentStateSignalConfig {
  mechanism: 'claude-hooks' | 'gemini-hooks' | 'codex-notify';
  /** States this mechanism reports; the arbiter suppresses heuristics only for these. */
  coverage: AgentSignalState[];
}

export interface AgentDefinition {
  id: string;
  name: string;
  command: string;
  builtin: boolean;
  installCommand?: string;
  installUrl?: string;
  /** Optional opt-in to native state signals (custom agents). */
  stateSignals?: AgentStateSignalConfig;
  /** Custom agents: flag that carries an initial prompt (e.g. "-i"). Built-ins need none. */
  promptFlag?: string;
}

export interface AgentFlag {
  id: string;        // crypto.randomUUID()
  value: string;     // e.g. "--model opus-4", "--verbose"
  enabled: boolean;  // sticky default (last-used state per agent)
}

/** An action that can be pinned in every session header, next to the permanent window controls. */
export type TileQuickAction =
  | 'diff'
  | 'files'
  | 'shell'
  | 'clone'
  | 'restart'
  | 'done'
  | 'apply';

/** How many quick actions a header can pin. Server copy: server/src/constants/tileActions.ts. */
export const TILE_QUICK_ACTIONS_MAX = 4;

/** How a running shell signals progress in its tile header. */
export type TileRunningIndicator = 'hairline' | 'off';

/** Session Inspector placement: the left sidebar or a right-hand column. */
export type InspectorSide = 'left' | 'right';

/** Window background: native vibrancy behind the chrome, or opaque (plan 008). */
export type WindowMaterial = 'translucent' | 'solid';

/** Row rhythm: list rows, header padding, toolbar height (plan 008). Type size is untouched. */
export type Density = 'compact' | 'default' | 'comfortable';

/**
 * What Electron main tells a window about the macOS appearance (plan 008).
 * The renderer writes it to <html> as data-material / data-contrast /
 * data-window-active and --sys-accent-color.
 */
export interface AppearanceSnapshot {
  /** System accent as '#rrggbb', or null when the OS gives none. */
  accent: string | null;
  /** 'solid' under Reduce Transparency, Increase Contrast or fullscreen. */
  material: WindowMaterial;
  contrast: 'more' | 'normal';
  /** App frontmost and this window focused (or hosting the key native terminal). */
  active: boolean;
  /** Toolbar left inset (px) that clears the traffic lights (titlebarMetrics.ts). */
  titlebarInset: number;
}

export interface AppConfig {
  defaultAgent: AgentType;
  customAgents: AgentDefinition[];
  agentFlags: Record<string, AgentFlag[]>;  // keyed by agent ID
  notificationsEnabled: boolean;
  notifyOnWaiting: boolean;  // notify when a session needs user input
  notifyOnDone: boolean;     // notify when a session finishes a run
  notifyOnPrChecks?: boolean; // C1: notify when a session PR's checks finish (pending → passed / failed)
  notificationSound: boolean; // play the default system sound with each notification
  showClock?: boolean;        // show HH:MM clock in the toolbar
  clockShowSeconds?: boolean; // extend clock to HH:MM:SS
  showStatusBar?: boolean;    // bottom status bar: connection, sessions, remote, keep-awake, update, clock
  restoreLayoutOnLaunch?: boolean; // reopen each window on its last view, panel and group filter
  othersFolderName?: string;  // display name for the ungrouped-sessions bucket
  preventSleepWhileRunning?: boolean; // keep macOS awake while ≥1 shell is running
  confirmCloseShell?: boolean; // show the confirm modal before closing a shell (Cmd+W / card button)
  exitSessionsOnQuit?: boolean; // when true, plain Cmd+Q kills all sessions instead of detaching (default: preserve)
  confirmExitOnQuit?: boolean; // show the confirm dialog before exiting all sessions on Cmd+Q (default: true)
  keyboardShortcuts?: Record<string, string>; // action id -> combo override (e.g. "command-palette": "mod+shift+k")
  uiFontSize?: number;   // base font size (px) for the interface chrome (default: 14)
  codeFontSize?: number; // base font size (px) for code surfaces: terminals, file viewer, diffs (default: 13)
  mosaicWaitingStyle?: MosaicWaitingStyle; // how a waiting-for-input shell stands out in the mosaic (default: breathing)
  mosaicOrientation?: MosaicOrientation; // side by side ('horizontal') or stacked ('vertical') mosaic tiles (default: horizontal)
  density?: Density; // row heights, header padding and toolbar height (default: 'default')
  debugToolsEnabled?: boolean; // reveal developer/debug CTAs (e.g. per-session diagnostics dump) (default: false)
  // Process-survival backend: 'auto' = argusd daemon when available (default),
  // 'tmux' = force the legacy tmux backend. Read once at startup — changing it
  // needs an app restart (running sessions are bound to their backend).
  ptyBackend?: 'auto' | 'tmux';
  // Session header: the actions pinned beside the permanent window controls, left
  // to right, at most TILE_QUICK_ACTIONS_MAX, no repeats (default: ['diff']). Empty
  // pins nothing. Everything stays in the ⋯ menu too. Replaces the single
  // `tileQuickAction` (ConfigStore migrates it on load).
  tileQuickActions?: TileQuickAction[];
  // Universal / Advanced / Native pill next to the session name (default: true).
  showTerminalBadge?: boolean;
  // 2px progress hairline under the header while an agent is working (default: 'hairline').
  tileRunningIndicator?: TileRunningIndicator;
  // Version that already showed the quick-action picker. Empty/absent ⇒ show it on
  // next launch. A version string (not a bool) so a future release can re-ask
  // without a config migration.
  quickActionPromptedAt?: string;
  /** Id of the last What's new / Welcome intro the user finished or skipped.
   *  Empty = never seen one. Bookkeeping, not a preference. */
  introSeen?: string;
  // App-wide default for sessions with no per-session terminalEngine choice.
  defaultTerminalEngine?: TerminalEngine;
  // Run mode for new sessions when the Create sheet doesn't override it.
  defaultRunMode?: RunMode;
  // Ask before ⌘Q stops running direct sessions.
  confirmQuitDirectSessions?: boolean;
  // Launch links outside these roots get a warning on the approval card.
  launchFolderRoots?: string[];
  // Usage meter master switch: context % / plan usage chip on Claude and Codex shell headers (default: true).
  showUsageMeter?: boolean;
  // What the usage chip shows, in order; each id exactly once (default: context + plan usage).
  usageMeterParts?: UsageMeterPart[];
  // Chip turns amber, then red, as a shell's context fills (percent, 5..99, red > amber).
  usageWarnContext?: UsageWarnThresholds;
  // Chip turns amber, then red, as plan usage nears the limit (percent, 5..99, red > amber).
  usageWarnPlan?: UsageWarnThresholds;
  // PR / CI chip on shells whose branch has a GitHub PR (via `gh`; default: true).
  showPrStatus?: boolean;
  // Where the Session Inspector (usage, git, GitHub of the shown shell) sits:
  // in the left sidebar, or as a right-hand column (default: 'left').
  inspectorSide?: InspectorSide;
  // Show the Session Inspector at all (default: true). Hidden, the shell
  // header shows usage, git and PR as chips again.
  inspectorVisible?: boolean;
  // Its width in px when docked as a right-hand column (220..560).
  inspectorWidth?: number;
  // Ids of the inspector sections the user collapsed (default: none).
  inspectorCollapsed?: string[];
  // F5: let per-folder rules auto-approve tool calls via the PreToolUse hook (default: false).
  autoApprovalEnabled?: boolean;
  // F10: expose the Argus MCP server (/mcp) and hand it to new Claude sessions
  // via --mcp-config, so one session can start and drive others (default: false).
  mcpServerEnabled?: boolean;
  // How Claude sessions draw their UI (default: 'fullscreen'). Applied at spawn,
  // so it reaches new and restarted sessions only.
  claudeRenderer?: ClaudeRenderer;
  // Which view a Claude shell opens in when it has no per-session choice
  // (default: 'terminal'). Other agents always use the terminal.
  defaultSessionView?: SessionViewMode;
  // Beta features (Settings → Beta features). All default off; while a flag is
  // off its feature is inert — no UI, no polling, no timers. See BetaFlag.
  betaActivityTimeline?: boolean; // F6
  betaWorktreeLifecycle?: boolean; // F8
  betaSessionTemplates?: boolean; // F10
  betaHandoff?: boolean; // F12
  betaSessionChains?: boolean; // F13
  betaDatabase?: boolean; // F14
  // In-app tips: a one-time hint the first time a feature would help (default: true).
  showTips?: boolean;
  /** Tips, notification ask, beta promos and the getting-started checklist.
   *  Bookkeeping, not a preference: no pane owns it and Reset all leaves it. */
  discovery?: DiscoveryState;
}

/** What the contextual-discovery layer has already shown or seen the user do.
 *  Always written whole: a partial object from an older build is normalized
 *  client-side (`normalizeDiscovery`), since the server merge is shallow. */
export interface DiscoveryState {
  /** Tip ids already shown — shown is spent, acted on or not. */
  tipsSeen: string[];
  /** Epoch ms of the last tip (or notification ask); 0 = never. */
  tipLastShownAt: number;
  /** Epoch ms the notification ask was shown; 0 = never asked. */
  notifAskedAt: number;
  /** Features the user has reached on their own (e.g. 'inbox', 'broadcast'). */
  used: string[];
  /** Epoch ms the first-run checklist started; 0 = not a first-run user. */
  checklistStartedAt: number;
  /** Checklist item ids ticked (sticky). */
  checklistDone: string[];
  checklistDismissed: boolean;
  /** Beta flags whose "Try (beta)" suggestion was dismissed; '*' hides them all. */
  betaPromosHidden: string[];
}

/** A usage chip part: context %, plan usage (+ reset), session tokens, model. */
export type UsageMeterPartId = 'ctx' | 'plan' | 'tok' | 'model';
export const USAGE_METER_PART_IDS: readonly UsageMeterPartId[] = ['ctx', 'plan', 'tok', 'model'];

export interface UsageMeterPart {
  id: UsageMeterPartId;
  on: boolean;
}

/** Warning thresholds in percent: amber at `amber`, red at `red` (5..99, red > amber). */
export interface UsageWarnThresholds {
  amber: number;
  red: number;
}

/** The AppConfig keys that gate a beta feature. Each side reads them through its
 *  own tiny helper (client `utils/betaFlags`, server `utils/betaFlags`) — the
 *  server may only `import type` from here. */
export type BetaFlag =
  | 'betaActivityTimeline'
  | 'betaWorktreeLifecycle'
  | 'betaSessionTemplates'
  | 'betaHandoff'
  | 'betaSessionChains'
  | 'betaDatabase';

/**
 * Claude Code's terminal renderer for sessions Argus spawns.
 *  - fullscreen: alt-screen renderer; a resize re-lays out its own history, so
 *    nothing stale reaches the terminal scrollback (no duplicated messages).
 *  - classic: main-screen renderer with native scrollback; a width change makes
 *    Claude reprint its transcript, leaving copies wrapped for the old width.
 *  - inherit: Argus sets nothing; the user's own `tui` setting applies.
 */
export type ClaudeRenderer = 'fullscreen' | 'classic' | 'inherit';

/** How a Claude shell is shown: the raw terminal or the Chat view (B1). */
export type SessionViewMode = 'terminal' | 'chat';

/** Every AppConfig key with its shipped default. The single source of truth for
 *  both the server store (a partial file is merged over this) and the settings
 *  UI, which diffs live config against it to mark modified values. */
export const DEFAULT_CONFIG: AppConfig = {
  defaultAgent: 'claude',
  customAgents: [],
  agentFlags: {},
  notificationsEnabled: false,
  notifyOnWaiting: true,
  notifyOnDone: false,
  notifyOnPrChecks: true,
  notificationSound: false,
  showClock: false,
  clockShowSeconds: false,
  showStatusBar: true,
  restoreLayoutOnLaunch: true,
  othersFolderName: 'Others',
  preventSleepWhileRunning: false,
  confirmCloseShell: true,
  exitSessionsOnQuit: false,
  confirmExitOnQuit: true,
  keyboardShortcuts: {},
  uiFontSize: 14,
  codeFontSize: 13,
  mosaicWaitingStyle: 'breathing',
  mosaicOrientation: 'horizontal',
  density: 'default',
  debugToolsEnabled: false,
  ptyBackend: 'auto',
  tileQuickActions: ['diff'],
  showTerminalBadge: true,
  tileRunningIndicator: 'hairline',
  quickActionPromptedAt: '',
  introSeen: '',
  defaultTerminalEngine: 'web',
  defaultRunMode: 'persistent',
  confirmQuitDirectSessions: true,
  launchFolderRoots: ['~/development'],
  showUsageMeter: true,
  usageMeterParts: [{ id: 'ctx', on: true }, { id: 'plan', on: true }, { id: 'tok', on: false }, { id: 'model', on: false }],
  usageWarnContext: { amber: 70, red: 90 },
  usageWarnPlan: { amber: 80, red: 95 },
  showPrStatus: true,
  inspectorSide: 'left',
  inspectorVisible: true,
  inspectorWidth: 300,
  inspectorCollapsed: [],
  autoApprovalEnabled: false,
  mcpServerEnabled: false,
  claudeRenderer: 'fullscreen',
  defaultSessionView: 'terminal',
  betaActivityTimeline: false,
  betaWorktreeLifecycle: false,
  betaSessionTemplates: false,
  betaHandoff: false,
  betaSessionChains: false,
  betaDatabase: true,
  showTips: true,
  discovery: { tipsSeen: [], tipLastShownAt: 0, notifAskedAt: 0, used: [], checklistStartedAt: 0, checklistDone: [], checklistDismissed: false, betaPromosHidden: [] },
};

export interface AgentStatus {
  agent: AgentDefinition;
  installed: boolean;
  resolvedPath?: string;
}

export interface LaunchRequest {
  agent: string;
  folder: string;
  flags: string[];
  prompt?: string;
  engine?: TerminalEngine;
  mode?: RunMode;
  name?: string;
  worktree?: string;
  base?: string;
}

export type LaunchWarningKind = 'worktree' | 'folder-outside-roots' | 'folder-agent-config' | 'launcher-changed' | 'risky-flag';

export interface LaunchWarning {
  kind: LaunchWarningKind;
  detail: string;
  /** For 'risky-flag': the exact flags flagged, so the card can mark them. */
  flags?: string[];
}

export interface ValidatedLaunch {
  request: LaunchRequest;          // folder realpath'd
  agentCommand: string;            // resolved agent command
  args: string[];                  // flags + prompt args, spawn order
  command: string;                 // display string (Argus injection omitted)
  warnings: LaunchWarning[];
  folderAgentConfig: string[];     // sorted '<relpath>#<sha256-hex-16>' per agent config file found (+ bare '.claude/')
}

export type ValidationResult = { ok: true; value: ValidatedLaunch } | { ok: false; error: string };

export interface Launcher {
  id: string;
  label: string;
  request: LaunchRequest;
  agentCommand: string;
  folderConfigAtSave: string[];
  createdAt: string;
}

export type RunResolution =
  | { kind: 'unknown' }
  | { kind: 'invalid'; error: string }
  | { kind: 'live'; sessionId: string }
  | { kind: 'changed'; launcher: Launcher; validated: ValidatedLaunch }
  | { kind: 'ready'; launcher: Launcher; validated: ValidatedLaunch };

export type PendingLaunchState = 'pending' | 'starting' | 'error' | 'expired';

export interface PendingLaunchView {
  id: string;
  /** 'mcp' = an Argus session asked for it with the MCP start_session tool (F10). */
  source: 'new' | 'run' | 'mcp';
  launcherId?: string;
  /** source 'mcp': name of the session that asked. */
  requestedBy?: string;
  label: string;
  agent: string;
  folder: string;
  args: string[];
  prompt?: string;
  command: string;
  engine?: TerminalEngine;
  mode?: RunMode;
  name?: string;
  worktree?: string;
  base?: string;
  warnings: LaunchWarning[];
  state: PendingLaunchState;
  error?: string;
  receivedAt: number;
  canSaveAsLauncher: boolean;
}

export interface SaveAsLauncher {
  id: string;
  label: string;
  overwrite?: boolean;
}

export type LaunchActionResult = { ok: true } | { ok: false; error: string };

export interface AgentDetectionResponse {
  agents: AgentStatus[];
}

// ── Typed error contract ────────────────────────────────────────────────────

/**
 * Class of a failure the user can act on. The server attaches it to error
 * bodies (`ApiErrorBody.code`); the client maps it to a title, a cause and
 * next actions (client/src/errors/errorCopy.ts). TYPE-ONLY on purpose: the
 * server and electron/ may only `import type` from here, and a literal union
 * has no runtime value, so nothing crosses the app.asar boundary. If the
 * server ever needs a runtime list of codes, put it in server/src/constants/
 * and register it in scripts/check-dep-sync.mjs check 3.
 */
export type ArgusErrorCode =
  | 'SERVER_UNREACHABLE'        // client-originated (fetch rejected)
  | 'AUTH_REQUIRED'
  | 'SESSION_NOT_FOUND'
  | 'FOLDER_NOT_FOUND' | 'PERMISSION_DENIED'
  | 'GIT_NOT_INSTALLED' | 'NOT_A_GIT_REPO' | 'GIT_FAILED'
  | 'GH_NOT_INSTALLED' | 'GH_NOT_AUTHENTICATED' | 'GH_TIMEOUT'
  | 'AGENT_NOT_INSTALLED' | 'AGENT_UNKNOWN'
  | 'RIPGREP_UNAVAILABLE'
  | 'NGROK_NOT_INSTALLED' | 'NGROK_AUTH_FAILED' | 'NGROK_TIMEOUT'
  | 'DAEMON_UNAVAILABLE'
  | 'TIMEOUT' | 'INTERNAL';

/** Shape of every error response body. Only `error` is guaranteed: routes
 *  that are not migrated yet send `{ error }` alone. */
export interface ApiErrorBody {
  /** Human message (kept for back-compat and as the fallback). */
  error: string;
  code?: ArgusErrorCode;
  /** Raw tool output (stderr, errno) for the "Details" disclosure. Never shown as the headline. */
  detail?: string;
  /** Code-specific parameters the copy needs (e.g. { tool: 'gh' }, { agent: 'claude', installUrl }). */
  params?: Record<string, string>;
}

export interface SessionInfo {
  id: string;
  name: string;
  folderPath: string;
  status: SessionStatus;
  createdAt: string;
  agentType: AgentType;
  flags: string[];  // flags this session was created with
  hasGitChanges?: boolean;
  worktreePath?: string;    // set for worktree sessions; equals folderPath
  worktreeBranch?: string;  // branch name this worktree is on
  lastPrompt?: string;      // extracted prompt text when status === 'waiting'; used by notifications
  /** Per-session terminal implementation preference. undefined = never chose;
   *  the renderer resolves the app default (see AppConfig.defaultTerminalEngine). */
  terminalEngine?: TerminalEngine;
  /** How the agent is hosted. Missing ⇒ 'persistent' (sessions created before run modes). */
  runMode?: RunMode;
  /** Deep-link launcher that started this session. */
  launcherId?: string;
  /** F10: the Argus session whose MCP start_session call created this one. */
  spawnedBy?: string;
  /** Plain Shell only: the directory the shell is in now (OSC 7), and its git state. */
  cwd?: string;
  shellGit?: ShellGitContext | null;
  /** Claude and Codex: token / context meter built from the agent's transcript (Claude) or rollout log (Codex). */
  usage?: SessionUsage;
  /** Claude only: the conversation id the agent last reported (what Resume reopens). */
  claudeSessionId?: string;
  /** Epoch ms the session entered `waiting`; set only while waiting. */
  waitingSince?: number;
  /** While waiting: the menu choices on screen, when they could be read reliably. */
  promptOptions?: PromptOption[];
  /** With promptOptions: the menu's question as shown on screen (lastPrompt may be a hook's generic text). */
  promptQuestion?: string;
  /** With promptOptions: the question tabs of a multi-question AskUserQuestion. */
  promptTabs?: PromptTab[];
  /** GitHub PR of the session's branch (via `gh`), when there is one. */
  pr?: SessionPr;
  /** F5: every non-closed PR of the session at a glance (shell tabs); absent when none. */
  prSummary?: SessionPrSummary;
  /** Beta F8: days since the worktree branch's last commit, set only once it
   *  is stale (≥ 15 days) and only while `betaWorktreeLifecycle` is on. */
  worktreeStaleDays?: number;
  /**
   * Claude only, fresh sessions: the prompt the agent was started with (a
   * launch, template or handoff), so Chat can show it before the transcript
   * records it (F15). In memory only, never persisted; `clipped` when longer
   * than the server's cap (the text is then a prefix of the prompt). Cleared
   * when `starting` ends (F15b): by then the transcript has recorded it.
   */
  initialPrompt?: { text: string; clipped?: boolean };
  /**
   * Claude only, fresh spawn (create or restart) until the first turn ends:
   * the first running → idle/done once the agent has a prompt (F15b). An exit
   * before that keeps it (until a restart), with `initialPrompt`. While set,
   * Chat reads a missing transcript as "Claude is starting"; after, as unreadable.
   */
  starting?: boolean;
  /** Exit code of the agent's last run while the session is exited; cleared when it
   *  runs again. Persisted, so it survives a reload or app restart. */
  exitCode?: number;
  /** ms from the agent's latest spawn to its exit. Tells a missing
   *  command (exit 127 right after spawn) apart from the agent itself exiting 127. */
  exitedAfterMs?: number;
  /** Identity: a `SESSION_COLOR_KEYS` key drawn as a leading edge bar. */
  color?: string;
  /** Identity: one emoji grapheme shown before the name. */
  emoji?: string;
  /** Claude only: the agents of this session's roster (running and recently finished); absent until known. */
  agents?: AgentRun[];
  /** Claude only: running agents in the roster. Drives the derived `agents` display state while the
   *  session status is `idle` (client `displayStatus`); it never changes `SessionStatus`. */
  agentsRunning?: number;
}

/** Health of the process backend that owns the ptys. tmux has no connection to
 *  lose, so it is always `ok`. `drain`: argusd is a different version and is
 *  being retired once its sessions end. */
export interface BackendHealth {
  kind: 'daemon' | 'tmux';
  state: 'ok' | 'reconnecting' | 'down' | 'drain';
}

// ── Beta F8: worktree lifecycle ────────────────────────────────────────────

/** One step of "Finish…" on a worktree shell, always run in this order. */
export type WorktreeFinishStep = 'commit' | 'push' | 'pr';

/** What the Finish sheet shows before anything runs. */
export interface WorktreeFinishInfo {
  worktreePath: string;
  branch: string;
  /** e.g. `origin/feat/x`; null when the branch was never pushed. */
  upstream: string | null;
  /** The repo's default branch — the PR base and the "fully merged" target. */
  defaultBranch: string;
  /** Uncommitted changes in the worktree (offer the Commit step). */
  dirty: boolean;
  /** The branch's PR, when `gh` knows one. */
  pr: SessionPr | null;
  /** `gh` is installed and logged in, so "Open PR" can create one. */
  ghAvailable: boolean;
  /** GitHub compare URL — the fallback when `gh` is unavailable. */
  compareUrl: string | null;
  /** The branch's PR is merged, or the branch is fully merged into the default branch. */
  merged: boolean;
  /** Removal is allowed: PR merged or branch fully merged, and a clean tree. */
  removable: boolean;
  /** Why removal is not offered (dirty tree / not merged). */
  removeBlockedReason?: string;
}

export interface WorktreeFinishRequest {
  steps: WorktreeFinishStep[];
  /** Commit message; required when `steps` includes `commit`. */
  message?: string;
}

export interface WorktreeFinishStepResult {
  step: WorktreeFinishStep;
  /** `skipped`: an earlier step failed, so this one never ran. */
  status: 'ok' | 'failed' | 'skipped';
  detail?: string;
  /** PR or compare URL produced by the `pr` step. */
  url?: string;
}

export interface WorktreeFinishResponse {
  ok: boolean;
  results: WorktreeFinishStepResult[];
}

// ── Beta F6: activity timeline ─────────────────────────────────────────────

/** What an activity entry records (one Claude hook event each). */
export type ActivityEventType = 'tool' | 'subagent' | 'compact' | 'prompt' | 'notification' | 'stop';

/**
 * One entry of a session's activity feed, built server-side from a capped hook
 * payload. `summary` is at most 200 characters and never carries file contents
 * or Write/Edit bodies — for file tools it is the path alone.
 */
export interface ActivityEvent {
  /** Per-server monotonically increasing id (stable React key, dedupe). */
  id: number;
  /** Epoch ms when the server received the hook. */
  at: number;
  type: ActivityEventType;
  /** Tool name, for `type: 'tool'`. */
  tool?: string;
  summary: string;
  /** Absolute path of the file a file tool touched (Read/Write/Edit/NotebookEdit). */
  filePath?: string;
}

/** `GET /api/sessions/:id/activity` — oldest first. */
export interface ActivityListResponse {
  events: ActivityEvent[];
}

/** Beta F12 — body of `POST /api/sessions/:id/handoff`. */
export interface HandoffRequest {
  /** Agent for the new shell (default: the source shell's agent). */
  agentType?: string;
  /** Folder for the new shell (default: the source shell's folder). */
  folderPath?: string;
  /** Last N user/assistant messages from a Claude source's transcript (0–50, default 10). */
  messageCount?: number;
  /** Include `git diff` (capped) on top of status and stat (default true). */
  includeDiff?: boolean;
  /** Free-text note, added to the brief and to the first prompt. */
  note?: string;
  /** Build the brief and report its size without creating anything. */
  preview?: boolean;
}

/** What the brief would contain (`preview: true`), and what was written otherwise. */
export interface HandoffBriefStats {
  bytes: number;
  messages: number;
  isGitRepo: boolean;
  diffTruncated: boolean;
}

export interface HandoffPreviewResponse extends HandoffBriefStats {
  preview: true;
}

export interface HandoffResponse extends HandoffBriefStats {
  preview: false;
  session: SessionInfo;
  briefPath: string;
}

// ── Beta F10: multi-session templates ──────────────────────────────────────
// Server copies live in server/src/constants/templates.ts (check-dep-sync pins them).
/** Most session specs one template may hold. */
export const TEMPLATE_MAX_SPECS = 8;
/** Longest initial prompt a spec may carry, in characters. */
export const TEMPLATE_PROMPT_MAX = 4000;
/** Longest template name, in characters. */
export const TEMPLATE_NAME_MAX = 60;

/** One shell a template starts. */
export interface TemplateSpec {
  /** Agent id, checked against AgentRegistry. */
  agent: string;
  /** Absolute folder; stored realpath'd. */
  folder: string;
  /** Create a new worktree on this new branch (from HEAD) and start there. */
  worktreeBranch?: string;
  /** First prompt, passed on the agent's command line (quoted). */
  prompt?: string;
  /** Session name; defaults to the folder's basename. */
  name?: string;
}

/** A saved template (server/data/templates.json — never config.json). */
export interface SessionTemplate {
  id: string;
  name: string;
  specs: TemplateSpec[];
  createdAt: string;
  updatedAt: string;
}

/** Body of POST /api/templates and PUT /api/templates/:id. */
export interface SaveTemplateRequest {
  name: string;
  specs: TemplateSpec[];
}

/** 400 body of a save or a launch whose specs failed validation. */
export interface TemplateErrorResponse {
  error: string;
  /** Per-spec errors, by index into `specs`. */
  specErrors?: Array<{ index: number; error: string }>;
}

export interface TemplateListResponse {
  templates: SessionTemplate[];
}

/** Body of POST /api/templates/:id/launch. */
export interface LaunchTemplateRequest {
  /** The window the new shells belong to (defaults to main). */
  windowId?: string;
}

/** What happened to one spec of a launch. Best effort: no rollback. */
export type TemplateSpecResult =
  | { index: number; ok: true; session: SessionInfo }
  | { index: number; ok: false; error: string };

export interface LaunchTemplateResponse {
  /** The new group holding every started shell; null when none started. */
  group: SessionGroup | null;
  results: TemplateSpecResult[];
}

// ── Beta F13: session chains ───────────────────────────────────────────────
// Server copies live in server/src/constants/chains.ts (check-dep-sync pins them).
/** Longest prompt a chain may send, in characters. */
export const CHAIN_PROMPT_MAX = 4000;
/** A chain that fires this many times within an hour disarms itself. */
export const CHAIN_MAX_FIRES_PER_HOUR = 10;
/** All chains together fire at most this many times per hour; extra fires are dropped. */
export const CHAIN_GLOBAL_MAX_FIRES_PER_HOUR = 30;

/** The source status that fires a chain, on the edge into it. */
export type ChainTrigger = 'idle' | 'waiting' | 'done';
/** `once` disarms after the first fire; `repeat` stays armed. */
export type ChainMode = 'once' | 'repeat';

/** "When session A enters `trigger`, send `prompt` to session B" (server/data/chains.json). */
export interface SessionChain {
  id: string;
  sourceId: string;
  targetId: string;
  trigger: ChainTrigger;
  mode: ChainMode;
  prompt: string;
  armed: boolean;
  /** Why the chain is disarmed (auto-disarm after a once fire, or the rate cap). */
  disarmedReason?: string;
  createdAt: string;
  lastFiredAt?: string;
  fireCount: number;
}

/** Body of POST /api/chains. */
export interface CreateChainRequest {
  sourceId: string;
  targetId: string;
  trigger: ChainTrigger;
  mode?: ChainMode;
  prompt: string;
}

/** Body of PATCH /api/chains/:id. */
export interface ArmChainRequest {
  armed: boolean;
}

export type ChainFireOutcome = 'sent' | 'queued' | 'dropped';

/** One entry of the in-memory fire audit (last 50, newest first). */
export interface ChainFire {
  at: string;
  chainId: string;
  sourceId: string;
  targetId: string;
  sourceName?: string;
  targetName?: string;
  outcome: ChainFireOutcome;
  reason?: string;
}

export interface ChainListResponse {
  chains: SessionChain[];
}

export interface ChainAuditResponse {
  fires: ChainFire[];
}

/** Lifecycle of a pull request; `draft` is an open PR marked as draft. */
export type PrState = 'open' | 'draft' | 'merged' | 'closed';
/** Aggregate of a PR's checks. `none` = the PR has no checks at all. */
export type PrCiStatus = 'pending' | 'success' | 'failure' | 'none';

/** `gh pr view` reviewDecision; `none` = no review required or requested. */
export type PrReviewDecision = 'approved' | 'changes_requested' | 'review_required' | 'none';
/** Whether GitHub can merge the PR cleanly; `unknown` while it is computing. */
export type PrMergeable = 'mergeable' | 'conflicting' | 'unknown';

/** The pull request a session's branch belongs to (from `gh pr view`). */
export interface SessionPr {
  number: number;
  state: PrState;
  url: string;
  ci: PrCiStatus;
  /** Head branch of the PR. */
  branch: string;
  /** Present when gh reported them (B3: the Inspector's PR list). */
  title?: string;
  review?: PrReviewDecision;
  mergeable?: PrMergeable;
  /** C1: per-outcome breakdown of the checks; absent when the PR has none. */
  checks?: PrChecks;
  /** C1: SHA of the PR's head commit (`headRefOid`), so a checks outcome is
   *  told apart from the previous push's. */
  headSha?: string;
  /** C2: lines added / deleted over the whole PR; both or neither. */
  additions?: number;
  deletions?: number;
}

/** C1: how many of a PR's checks passed, failed, are still running, or were skipped. */
export interface PrCheckCounts {
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
}

/** C1: one failed check; `url` is its details page when GitHub has one. */
export interface PrFailedCheck {
  name: string;
  url?: string;
}

/** C1: the checks of a PR beyond the `ci` aggregate — the CI monitoring popover. */
export interface PrChecks {
  counts: PrCheckCounts;
  /** Bounded list (see the server's PR_FAILED_CHECKS_MAX). */
  failed: PrFailedCheck[];
}

/**
 * The colour a PR is shown in (see the client's prTone): merged, closed, draft,
 * or for an open PR blocked (conflicts / failing checks), ready or pending.
 */
export type PrTone = 'ready' | 'pending' | 'blocked' | 'draft' | 'merged' | 'closed';

/** F5: one PR of a session's summary, as the shell tab's tooltip lists it. */
export interface SessionPrSummaryItem {
  url: string;
  number: number;
  state: PrState;
  tone: PrTone;
  title?: string;
}

/** F5: the session's PRs for the shell tab — closed ones left out. `tone` is
 *  the most action-needing one (blocked → pending → ready → draft → merged). */
export interface SessionPrSummary {
  count: number;
  tone: PrTone;
  prs: SessionPrSummaryItem[];
}

/** One PR of a session in the Inspector's GitHub card (B3). */
export interface SessionPrEntry {
  /** github.com PR URL — the row's identity. */
  url: string;
  /** Live status; null when gh couldn't read it (offline, no access). */
  pr: SessionPr | null;
  /** The PR of the branch checked out in the session folder. */
  folderBranch: boolean;
  /** The session's conversation created or pushed to it (a `pr-link` entry). */
  linked: boolean;
}

/** GET /api/sessions/:id/prs — newest first. `enabled` false when PR status
 *  is switched off in Settings (then `prs` is empty). */
export interface SessionPrsResponse {
  enabled: boolean;
  prs: SessionPrEntry[];
}

/** GET /api/sessions/:id/pr-diff?url=… (B4) — one PR's changes (`gh pr diff`).
 *  The URL must be one of the session's PRs (see SessionPrsResponse). */
export interface SessionPrDiffResponse {
  /** The PR, as the session's list spells it. */
  url: string;
  /** Raw unified diff of every changed file; empty when `truncated`. */
  diff: string;
  /** The diff exceeded `limitBytes`: only the changed paths are listed —
   *  every one when `complete`, else a partial list (possibly empty). */
  truncated?: { files: string[]; complete: boolean; limitBytes: number };
}

/** POST /api/sessions/:id/prs/ready (C3) — `gh pr ready` (or `--undo` when
 *  `ready` is false) on one of the session's PRs (see SessionPrsResponse). */
export interface SessionPrReadyRequest {
  url: string;
  ready: boolean;
}

/** The PR read again after the change; null when gh couldn't read it. */
export interface SessionPrReadyResponse {
  pr: SessionPr | null;
}

/** One choice of a waiting agent's selection menu, answered through
 *  `session:answer` with its `key` ("1"–"9"; a `freeText` option also needs `text`). */
export interface PromptOption {
  key: string;
  label: string;
  /** multiSelect question: whether the option is ticked (its key toggles it). */
  checked?: boolean;
  /** Free-text choice ("Type something."): answered with `key` plus the typed `text`. */
  freeText?: boolean;
  /** The answer already picked for this question (seen when going back to it). */
  chosen?: boolean;
}

/** One question of a multi-question AskUserQuestion; `session:answer` 'prev' / 'next' move between them. */
export interface PromptTab {
  label: string;
  answered: boolean;
}

/**
 * Token usage of a Claude session, summed from the `message.usage` blocks of
 * its transcript(s). Cumulative across /clear and restarts of the same Argus
 * session; the context fields describe the latest main-thread turn only.
 */
export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** Sum of the four counters above. */
  totalTokens: number;
  /** Model of the latest main-thread turn (as written in the transcript). */
  model?: string;
  /** Prompt size of the latest main-thread turn: input + cache read + cache write. */
  contextTokens?: number;
  /** Window of `model`, when known. */
  contextWindow?: number;
  /** contextTokens / contextWindow × 100, when the window is known. */
  contextPct?: number;
  /** Epoch ms of the last change. */
  updatedAt: number;
}

/**
 * One content block of a chat message (B1 Chat view). Parsed tolerantly from
 * the Claude Code transcript, which is not a public API: anything the parser
 * does not recognise becomes `unknown` instead of breaking the view.
 */
/** How a tool call ended; `pending` until its result is recorded. */
export type ChatToolStatus = 'ok' | 'error' | 'blocked' | 'pending';

/** What an expanded tool step shows; every text is clipped by the server. */
export interface ChatToolDetail {
  /** Bash: the command (highlighted as shell). */
  command?: string;
  /** Edit / Write: the file, and the replaced and replacement text (Write: `newText` only). */
  path?: string;
  oldText?: string;
  newText?: string;
  /** Any other tool: its input as pretty JSON. */
  input?: string;
  /** The tool result's text. */
  output?: string;
}

/**
 * One tool call of an assistant turn. `label` is a human line ("List files",
 * "src/a.ts", "Figma · Get screenshot"); unknown tools fall back to `name`.
 */
export interface ChatToolBlock {
  kind: 'tool';
  /** Claude's `tool_use` id, which the later `tool_result` names. */
  id: string;
  name: string;
  label: string;
  detail?: ChatToolDetail;
  status: ChatToolStatus;
}

export type ChatBlock =
  | { kind: 'text'; text: string }
  /** A tool call, joined with its result once the transcript records it (F7). */
  | ChatToolBlock
  /** An attached image; `path` when the prompt names a file a session can read (for a thumbnail). */
  | { kind: 'image'; path?: string }
  /** A slash command as typed (`/model` + `opus`), or a `!` bash command (name `!`). */
  | { kind: 'command'; name: string; args?: string }
  /** What a local command (or `!` bash command) printed; shown collapsed. */
  | { kind: 'output'; text: string; stream: 'stdout' | 'stderr' }
  /** A one-line notice from Claude Code itself ("Unknown command: /foo", …). */
  | { kind: 'notice'; text: string }
  | { kind: 'unknown'; type: string };

/** A skill or custom slash command Claude Code offers, for the composer's `/` autocomplete. */
export interface ChatCommand {
  /** Without the slash: `pr-review`, `plugin:skill`. */
  name: string;
  description?: string;
}

/** One earlier Claude conversation of a session's folder (the Chat view's /resume picker). */
export interface ClaudeConversation {
  /** Claude Code's conversation id (`/resume <id>`). */
  id: string;
  /** Custom title, else the last or first prompt. */
  title: string;
  /** Epoch ms of the transcript's last write. */
  updatedAt: number;
  /** The conversation the session is in now. */
  current?: boolean;
}

export interface ClaudeConversationsResponse {
  conversations: ClaudeConversation[];
}

/** One transcript entry rendered by the Chat view. */
export interface ChatMessage {
  /** The entry's uuid (unique per JSONL line), or `echo-…` for a local echo. */
  id: string;
  /** `system`: local command output and Claude Code notices, not a turn of either side. */
  role: 'user' | 'assistant' | 'system';
  /** Epoch ms, when the entry carries a timestamp. */
  ts?: number;
  blocks: ChatBlock[];
  /**
   * A slash command sent from the Chat view that the transcript has not (yet)
   * recorded. Claude Code never writes some commands (`/cost`, `/context`,
   * `/help`, a dismissed picker…); the echo is replaced when it does.
   */
  echo?: boolean;
}

/**
 * Chat view update for one session. `reset` replaces the client's list (first
 * snapshot, or a different transcript after /clear or resume); otherwise the
 * messages are appended, deduped by id. `available` is false while the session
 * has no readable transcript yet, so the client can fall back to the shell.
 */
export interface ChatUpdate {
  sessionId: string;
  reset: boolean;
  available: boolean;
  messages: ChatMessage[];
  /**
   * Claude Code's permission mode as of the latest user entry (`default`,
   * `acceptEdits`, `plan`, `auto`, `bypassPermissions`, …), when known. Sent on
   * a reset and whenever it changes.
   */
  permissionMode?: string;
  /**
   * Display name of the model last set with `/model` in this conversation
   * (e.g. "Opus 5.5", from Claude Code's "Set model to …" output). Same
   * delivery as `permissionMode`.
   */
  modelSet?: string;
  /** Ids of earlier messages to drop (a local echo the transcript caught up with). */
  removed?: string[];
  /**
   * Skills and custom commands, from the transcript's skill listing (built-in
   * commands are the client's own list). Same delivery as `permissionMode`.
   */
  commands?: ChatCommand[];
  /**
   * The next prompt Claude Code suggests as faint text in its empty input box
   * (Tab accepts it there). Sent on a reset; changes come as `session:chatSuggestion`.
   */
  suggestion?: string;
  /** Claude Code's input queue (F8). Sent on a reset and whenever it changes. */
  queue?: ChatQueue;
}

/**
 * Prompts typed while Claude was running, still waiting in Claude Code's queue
 * (read from its `queue-operation` transcript entries). Only the user's own
 * prompts are listed: task notifications, messages from other sessions and
 * slash commands (they get an echo) are left out.
 */
export interface ChatQueue {
  /** In the order Claude Code will read them. */
  items: ChatQueuedPrompt[];
  /** Listed prompts ever enqueued in this transcript: grows by one per prompt, never shrinks. */
  seq: number;
}

export interface ChatQueuedPrompt {
  /** `queued-<n>`, n being its place in `seq`. */
  id: string;
  blocks: ChatBlock[];
}

/**
 * Lifecycle of one agent in a Claude session's roster.
 *
 * An agent is `running` when its meta file has no `finished` flag AND its jsonl
 * entries carry a Claude Code `version` >= 2.1.301 (older writers never set the
 * flag, so their agents are never shown running). Elapsed time never decides it.
 * A running agent stops running on the first of: the meta file's `finished`; the
 * main transcript's `<task-notification>` naming its `toolUseId` or `agentId`
 * (`failed` unless its status is `completed`); the session exiting, restarting
 * or changing transcript (then `failed`); or, at first sight, the run-start
 * rule: an agent whose jsonl was last written before the current Claude process
 * started belonged to a process that is gone (then `failed`). A foreground Agent
 * call's own `tool_result` is not an end signal: foreground agents get
 * `finished` on disk, and the run-start rule ends an interrupted one.
 */
export type AgentRunStatus = 'running' | 'finished' | 'failed';

/** One agent of a Claude session's roster (its `subagents/agent-*.meta.json` and jsonl). */
export interface AgentRun {
  /** The agent's id: the `agent-<id>` part of its file name. */
  id: string;
  /** The `tool_use` id of the Agent call that launched it, when the main transcript names it. */
  toolUseId?: string;
  /** The agent type, e.g. `general-purpose` or `pre-push-reviewer`. */
  agentType: string;
  /** What the agent was asked to do (the Agent call's description). */
  description: string;
  /** Launched in the background (`run_in_background`), so the main turn does not wait for it. */
  background: boolean;
  /** Nesting level: 1 for an agent the main conversation launched, 2+ for agents launched by agents. */
  depth: number;
  /** The agent that launched this one, when it is nested. */
  parentAgentId?: string;
  /** Epoch ms of the agent's first jsonl entry. */
  startedAt: number;
  /** Epoch ms of the agent's last jsonl entry, once finished. */
  finishedAt?: number;
  /**
   * `running` only when the meta file has no `finished` flag and the jsonl's Claude Code
   * `version` is >= 2.1.301 (see AgentRunStatus); it also ends on the main transcript's
   * `<task-notification>` for this agent. `failed` when the notification's status is not
   * `completed`, when the session exited, restarted or changed transcript while it ran, or
   * when it was last written before the current Claude process started. Never elapsed time.
   */
  status: AgentRunStatus;
  /** Output tokens the agent has produced so far. */
  outputTokens: number;
  /** The agent's latest tool step (label and status), shown as its current activity. */
  lastStep?: Pick<ChatToolBlock, 'name' | 'label' | 'status'>;
  /** Set while running and the jsonl has not grown for 5 min: minutes since its last write. */
  quietMinutes?: number;
}

/** One page of an agent's own transcript, for the agent sheet. Pass `offset` back as `after` to read only what was appended. */
export interface AgentChatResponse {
  /** False while the agent's transcript cannot be read (missing or outside the session's folder). */
  available: boolean;
  /** Entries past `after` (the whole transcript on the first call). */
  messages: ChatMessage[];
  /** Byte offset to pass as `after` on the next call. */
  offset: number;
}

/** Agent kinds whose plan (subscription) usage the meter shows. */
export type PlanUsageAgent = 'claude' | 'codex';

/** One plan usage window, as the agent reported it. */
export interface PlanWindow {
  /** 0..100. */
  usedPct: number;
  /** Epoch ms when the window resets, when known. */
  resetsAt?: number;
  /** Window length in minutes (300 = 5 hours, 10080 = 7 days), when known. */
  windowMinutes?: number;
  /** The reset time has passed: shown as 0% until a fresh reading arrives. */
  reset?: boolean;
}

/**
 * Plan usage of one agent account (all shells of that agent share it). Claude:
 * `primary` = 5-hour window, `secondary` = 7-day window (claude.ai plans only).
 * Codex: its `primary` / `secondary` rate-limit windows.
 */
export interface PlanUsage {
  primary?: PlanWindow;
  secondary?: PlanWindow;
  /** Epoch ms of the reading. */
  observedAt: number;
}

export type PlanUsageMap = Partial<Record<PlanUsageAgent, PlanUsage>>;

/** Git state of a plain Shell's current directory (follows `cd`). */
export interface ShellGitContext {
  /** Repo root (`git rev-parse --show-toplevel`) — Diff / Files follow it. */
  root: string;
  /** Branch name, or the short sha when HEAD is detached (null on an empty repo). */
  branch: string | null;
  detached: boolean;
  /** Commits not yet pushed / not yet pulled. null = no upstream configured. */
  ahead: number | null;
  behind: number | null;
  /** Changed + untracked files. */
  changes: number;
}

export interface CreateSessionRequest {
  folderPath: string;
  name?: string;
  agentType?: AgentType;
  flags?: string[];  // resolved flag value strings to append to command
  worktreeBranch?: string;  // if set, create a git worktree on this branch
  worktreeBase?: string;    // base branch/commit for the new branch (default: HEAD)
  terminalEngine?: TerminalEngine;
  runMode?: RunMode;
  /** Reopen a closed Claude session's conversation (`claude --resume <id>`).
   *  Must be a Claude conversation UUID. Leaves sticky flag defaults alone. */
  resumeClaudeSessionId?: string;
}

export interface CreateSessionResponse extends SessionInfo {}

/** PATCH /api/sessions/:id/restart. `resume` reopens the Claude conversation
 *  (`claude --resume <claudeSessionId>`) instead of starting fresh. */
export interface RestartSessionRequest {
  resume?: boolean;
}

/** Display-name change for a live shell. The tmux session name derives from the
 *  session id, so a rename is purely cosmetic and never touches the backend pty. */
export interface RenameSessionRequest {
  name: string;
}

/** Longest accepted shell display name. Long enough for a descriptive label,
 *  short enough that the tile header still fits its status pill. */
export const SESSION_NAME_MAX = 60;

/** Colour keys a session's identity may carry — the group palette's keys
 *  (client `GROUP_COLORS`), resolved per theme at render. The server keeps a
 *  copy (server/src/constants/sessionIdentity.ts), pinned by check:deps. */
export const SESSION_COLOR_KEYS = {
  blue: true,
  green: true,
  purple: true,
  amber: true,
  pink: true,
  teal: true,
  grey: true,
} as const;

/** Longest accepted identity emoji, in UTF-16 units (a ZWJ family fits). */
export const SESSION_EMOJI_MAX = 16;

/** `PATCH /api/sessions/:id/identity`. Omitted field = unchanged, `null` = cleared. */
export interface SetSessionIdentityRequest {
  color?: string | null;
  emoji?: string | null;
}

/** Session Inspector column width bounds (px); the server clamps `inspectorWidth` to them. */
export const INSPECTOR_WIDTH_MIN = 220;
export const INSPECTOR_WIDTH_MAX = 560;

export const FAVORITES_GROUP_ID = '__favorites__';

export interface FavoriteEntryMeta {
  folderPath: string;
  name: string;
  agentType: AgentType;
  flags: string[];
}

export interface SessionGroup {
  id: string;            // crypto.randomUUID()
  name: string;
  color: string;         // groupColors palette key
  collapsed: boolean;
  sessionIds: string[];  // membership + within-group display order
  entryMeta?: Record<string, FavoriteEntryMeta>;  // Favourites group only: metadata for resurrection
}

export interface GetGroupsResponse {
  groups: SessionGroup[];
}

export interface SaveGroupsRequest {
  groups: SessionGroup[];
}

// ---- Multi-window ----

/** Fixed id of the primary window. Sessions with no assignment belong here. */
export const MAIN_WINDOW_ID = 'main';

export interface ArgusWindow {
  /** 'main' for the primary window, crypto.randomUUID() otherwise. */
  id: string;
  /** 'Main', 'Window 2', … */
  label: string;
  isMain: boolean;
  createdAt: number;
}

/** Full window registry snapshot — windows plus sessionId → windowId assignments.
 *  A session absent from `assignments` belongs to the main window. */
export interface WindowRegistryState {
  windows: ArgusWindow[];
  assignments: Record<string, string>;
}

export interface PathCompletionResponse {
  completions: string[];
}

/** Longest text one broadcast may carry, and most sessions it may target.
 *  Duplicated in server/src/constants/broadcast.ts (kept in sync by check:deps). */
export const BROADCAST_MAX_TEXT = 4000;
export const BROADCAST_MAX_TARGETS = 50;

/** Send `text` (then Enter, when `enter`) to every session in `sessionIds`.
 *  Single-line: control characters (newlines included) are refused. */
export interface BroadcastRequest {
  sessionIds: string[];
  text: string;
  enter?: boolean;
}

export type BroadcastResult =
  | { ok: true; sent: number; skipped: number }
  | { ok: false; error: string };

// Socket.io typed events
export interface ClientToServerEvents {
  'session:join': (sessionId: string) => void;
  /**
   * "My screen has drifted — realign it, but leave my scrollback alone." Asked by
   * a client that is already in the room and already holds correct history (after
   * a refit, or once output settles). Answered with a screen-only frame; a join
   * would answer with a history-bearing one that erases the reader's place.
   */
  'session:resync': (sessionId: string) => void;
  'session:leave': (sessionId: string) => void;
  'session:input': (payload: { sessionId: string; data: string }) => void;
  'session:resize': (payload: { sessionId: string; cols: number; rows: number }) => void;
  'session:clear-buffer': (sessionId: string) => void;
  'session:seen': (sessionId: string) => void;
  'session:mark-done': (sessionId: string) => void;
  /** Type the same text into several sessions at once (validated + rate-limited server-side). */
  'session:broadcast': (payload: BroadcastRequest, ack?: (result: BroadcastResult) => void) => void;
  /**
   * Answer a waiting menu; refused unless that option is on screen now. `key` is
   * an option's key, 'next' (Tab) to leave a multiSelect question or go to the
   * next of several questions, or 'prev' (←) to go back one; `text` is
   * required by a `freeText` option and typed for the user. The server picks the
   * keystrokes: the digit, or arrow keys + Enter for an unnumbered menu.
   */
  'session:answer': (payload: { sessionId: string; key: string; text?: string }, ack?: (result: { ok: true } | { ok: false; error: string }) => void) => void;
  // Companion terminals (one per session, persists while parent session is alive)
  /** `size` is the client's grid; a not-yet-running shell spawns at it (default 120x30). */
  /** Start receiving `session:chat` updates for a Claude session (B1 Chat view). */
  'session:chat:subscribe': (sessionId: string) => void;
  'session:chat:unsubscribe': (sessionId: string) => void;
  /**
   * Type a Chat view message (or slash command) into a subscribed Claude session
   * and submit it; the server re-presses Enter if the text stayed in the input box.
   */
  'session:chat:send': (payload: { sessionId: string; text: string }, ack?: (result: { ok: boolean }) => void) => void;
  /** Switch Claude Code's permission mode (Shift+Tab until the footer shows `mode`). */
  'session:chat:setMode': (payload: { sessionId: string; mode: string }, ack?: (result: { ok: boolean }) => void) => void;
  'ct:join': (sessionId: string, size?: { cols: number; rows: number }) => void;
  'ct:leave': (sessionId: string) => void;
  'ct:input': (payload: { sessionId: string; data: string }) => void;
  'ct:resize': (payload: { sessionId: string; cols: number; rows: number }) => void;
  // Beta Databases (local, unexposed sockets only)
  /** Run statements in a console (or the page query of a table tab). Results stream as `db:result` to this socket. */
  'db:run': (req: DbRunRequest, ack: (a: DbRunAck) => void) => void;
  /** Load the next page of one result of a run. */
  'db:fetch-more': (req: DbFetchMoreRequest, ack: (a: DbSimpleAck) => void) => void;
  /** Stop a run (KILL QUERY on a side connection). */
  'db:cancel': (req: { tabId: string; runId: string }) => void;
  /** Switch a console's transaction mode (manual = autocommit off). */
  'db:tx-mode': (req: DbTxModeRequest, ack: (a: DbTxAck) => void) => void;
  /** Commit or roll back a console's open transaction. */
  'db:tx-end': (req: DbTxEndRequest, ack: (a: DbTxAck) => void) => void;
}

/**
 * Authoritative replay frame sent on (re)join. Distinct from streaming
 * `session:output` so the client can reconcile its buffer/mouse state to tmux's
 * truth BEFORE writing the frame — `alternate` forces xterm onto the matching
 * buffer, `appMouse`/`sgr` reset the wheel-forwarding gate. Steady-state output
 * keeps flowing over `session:output` and is never used for reconciliation.
 */
export interface SessionReplay {
  sessionId: string;
  data: string;
  alternate: boolean;
  appMouse: boolean;
  sgr: boolean;
  /**
   * Why this frame was sent. `join` (default) is the client asking — it must be
   * painted, or the terminal stays blank/garbled. `refresh` is the server pushing
   * an improved frame nobody asked for (e.g. after trimming stale scrollback); a
   * client whose user is scrolled up reading history may skip it, since the frame
   * resets the viewport to the bottom and one will be served again on the next join.
   * `resync` is a screen-only realignment (see 'session:resync'): it carries no
   * history and no ED 3, so it costs a scrolled-up reader nothing and is always
   * painted.
   */
  reason?: 'join' | 'refresh' | 'resync';
}

export interface SessionStatusPayload {
  sessionId: string;
  status: SessionStatus;
  lastPrompt?: string;
  /** See SessionInfo.waitingSince / promptOptions — present only while waiting. */
  waitingSince?: number;
  promptOptions?: PromptOption[];
  promptQuestion?: string;
  promptTabs?: PromptTab[];
  /** SessionInfo.starting / initialPrompt as of this status: sent only while
   *  starting, so their absence clears them (F15b). */
  starting?: boolean;
  initialPrompt?: { text: string; clipped?: boolean };
}

export interface ServerToClientEvents {
  'session:output': (payload: { sessionId: string; data: string }) => void;
  'session:replay': (payload: SessionReplay) => void;
  'session:status': (payload: SessionStatusPayload) => void;
  'session:exit': (payload: { sessionId: string; exitCode: number }) => void;
  'session:created': (session: SessionInfo) => void;
  'session:deleted': (payload: { sessionId: string }) => void;
  'session:renamed': (payload: { sessionId: string; name: string }) => void;
  'session:identity': (payload: { sessionId: string; color: string | null; emoji: string | null }) => void;
  /** argusd/tmux health; sent on change and to each socket on connect. */
  'backend:health': (health: BackendHealth) => void;
  'ngrok:status': (status: NgrokStatus) => void;
  'keepawake:status': (status: KeepAwakeStatus) => void;
  /** Broadcast on every window-registry mutation (create/delete/assign/merge). */
  'window:state': (state: WindowRegistryState) => void;
  'auth:required': (payload: { required: boolean }) => void;
  'update:available': (status: UpdateStatus) => void;
  'update:applying': () => void;
  'update:progress': (progress: UpdateProgress) => void;
  'update:failed': (payload: { error: string; upToDate?: boolean }) => void;
  'session:error': (payload: { sessionId: string; message: string }) => void;
  'session:gitStatus': (payload: { sessionId: string; hasGitChanges: boolean }) => void;
  'session:shellContext': (payload: { sessionId: string; cwd: string; shellGit: ShellGitContext | null }) => void;
  /** The session's PR / CI state changed; null = no PR (or the feature is off). */
  'session:pr': (payload: { sessionId: string; pr: SessionPr | null }) => void;
  /** F5: the session's PR summary changed; null = no non-closed PR (or the feature is off). */
  'session:prSummary': (payload: { sessionId: string; summary: SessionPrSummary | null }) => void;
  /** Beta F8: the worktree's stale marker changed; null = not stale (or the feature is off). */
  'session:worktreeStale': (payload: { sessionId: string; staleDays: number | null }) => void;
  /** Beta F6: one new activity entry, emitted only to the session's room. */
  'session:activity': (payload: { sessionId: string; event: ActivityEvent }) => void;
  /** A Claude or Codex session's usage meter changed (throttled to at most ~1/s per session). */
  'session:usage': (payload: { sessionId: string; usage: SessionUsage }) => void;
  /** Chat view messages for a subscribed Claude session (see ChatUpdate). */
  'session:chat': (payload: ChatUpdate) => void;
  /** A Claude session's agent roster changed: the agents and the running count (see AgentRun). */
  'session:agents': (payload: { sessionId: string; agents: AgentRun[]; agentsRunning: number }) => void;
  /** The permission mode Claude Code shows on screen changed (Chat view subscribers only). */
  'session:chatMode': (payload: { sessionId: string; permissionMode: string }) => void;
  /** Claude Code's prompt suggestion appeared, changed or went away (null; Chat view subscribers only). */
  'session:chatSuggestion': (payload: { sessionId: string; suggestion: string | null }) => void;
  /**
   * A settled Claude screen shows its empty input box (true) or not: a picker, dialog or typed
   * text is there instead (F6). Sent on every settle, to Chat view subscribers only.
   */
  'session:chatAtPrompt': (payload: { sessionId: string; atPrompt: boolean }) => void;
  /** An agent account's plan usage changed (shared by every shell of that agent). */
  'usage:plan': (payload: { agent: PlanUsageAgent; plan: PlanUsage }) => void;
  /** A Claude session reported a (new) conversation id — Resume reopens it. */
  'session:claudeId': (payload: { sessionId: string; claudeSessionId: string }) => void;
  /** Filesystem change detected under a session's folder. `dirs` are the
   *  absolute parent directories of changed entries (tree path scheme), so the
   *  client can re-fetch just those folders. */
  'session:fsChanged': (payload: { sessionId: string; dirs: string[] }) => void;
  /** groups.json was rewritten server-side (beta F10 template launch); refetch. */
  'groups:changed': () => void;
  /** profiles.json changed (any window): refetch /api/profiles. */
  'profiles:changed': () => void;
  /** config.json changed (any window, or the quit dialogs): every window re-reads /api/config. */
  'config:changed': () => void;
  /** Beta Databases: tabs or live connections changed; refetch the workspace. Room `db:local` only. */
  'db:changed': () => void;
  /** Beta Databases: one step of a console / table-tab run. Sent to the issuing socket only. */
  'db:result': (e: DbResultEvent) => void;
  /** Beta Databases: an agent write changed rows on a data source. Room `db:local` only. */
  'db:agent-activity': (a: DbAgentActivity) => void;
  /** Beta Databases: a console's transaction state changed. Room `db:local` only. */
  'db:tx': (e: DbTxEvent) => void;
  /** Beta Databases: a console's open transaction was rolled back because its connection closed. Room `db:local` only. */
  'db:tx-lost': (e: DbTxLost) => void;
  /** Beta F13: a chain was created, removed, armed, disarmed or fired; refetch. */
  'chains:changed': () => void;
  // Companion terminal responses
  'ct:output': (payload: { sessionId: string; data: string }) => void;
  'ct:exit': (payload: { sessionId: string; exitCode: number }) => void;
}

/**
 * Live progress of an in-app brew self-update. Streamed main → server → renderer
 * over the `update:progress` socket event while the app stays open (Phase 1:
 * trust → update → download). `percent` is present only when brew emits parseable
 * download progress; otherwise the bar renders stepped/indeterminate per phase.
 */
export interface UpdateProgress {
  phase: 'trust' | 'update' | 'download' | 'install';
  label: string;
  percent?: number;
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  changelog: string;
  releaseUrl: string;
}

export interface UpdateApplyResponse {
  success: boolean;
  error?: string;
  warning?: string;
  requiresConfirmation?: boolean;
}

export type NgrokTunnelStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface NgrokStatus {
  installed: boolean;
  tunnelStatus: NgrokTunnelStatus;
  publicUrl: string | null;
  error: string | null;
  /** Class of `error` (not installed / auth failed / timed out), when known. */
  errorCode?: ArgusErrorCode;
  platform: string;
  authRequired: boolean;
}

/**
 * State of the manual "keep this Mac awake" window (the toolbar CTA).
 *
 * Server-owned: the client renders a countdown from `expiresAt` but never
 * decides when the window ends. Not persisted — an armed window dies with the app.
 */
export interface KeepAwakeStatus {
  active: boolean;
  /** Epoch ms when the window ends. null when off, and null when indefinite. */
  expiresAt: number | null;
  indefinite: boolean;
}

export interface NgrokStartResponse {
  publicUrl: string;
  token: string;
}

export interface AuthStatus {
  required: boolean;
  authenticated?: boolean;
}

export interface AuthLoginResponse {
  token: string;
}

export interface GitDiffResponse {
  unstaged: string;
  staged: string;
  branch: string;
  untracked: string[];
  /** All-added diff (`git diff --no-index`) for the untracked files, so they preview like tracked changes. */
  untrackedDiff: string;
  /** Files left out because their diff alone would overflow the response
   *  (e.g. a staged deletion of a huge JSON). Listed as header-only entries. */
  oversized?: string[];
  error?: string;
  /** Class of `error`, when it is one the user can act on. */
  code?: ArgusErrorCode;
  /** Raw git output behind `error`. */
  detail?: string;
}

export interface DiffFileRequest {
  filePath: string;
  contextLines: number;
  source: 'unstaged' | 'staged' | 'branch';
}

export interface DiffFileResponse {
  diff: string;
  error?: string;
}

// Selective commit types

export interface ChunkSelection {
  chunkIndex: number;
  selectedChangeIndices: number[]; // 0-based indices into add/del changes only
}

export interface PatchSelectionRequest {
  filePath: string;     // file.to ?? file.from from parse-diff output
  fromPath?: string;    // for renames: file.from
  source: 'unstaged' | 'staged';
  chunks: ChunkSelection[];
}

export interface PatchOperationResponse {
  success: boolean;
  error?: string;    // raw git stderr on failure
  undoId?: string;   // UUID for the discard undo buffer (discard ops only)
}

export interface CommitRequest {
  message: string;
  amend: boolean;
  files?: string[]; // when provided, commit only staged changes for these files (git commit -- <files>)
}

export interface CommitResponse {
  success: boolean;
  error?: string;
  commitHash?: string; // short SHA on success
}

export interface GitLogResponse {
  lastMessage: string;
  isFirstCommit: boolean;
}

export interface MergePreviewFile {
  path: string;
  additions: number;
  deletions: number;
  diff: string;
  isNew: boolean;
  isDeleted: boolean;
}

export interface WorktreeMergePreviewResponse {
  files: MergePreviewFile[];
  totalAdditions: number;
  totalDeletions: number;
  sourceBranch: string;
  targetBranch: string;
}

export interface GitBranchesResponse {
  branches: string[];
  currentBranch: string;
  behindCount?: number;
}

export interface GitCheckoutRequest {
  branch: string;
}

export interface GitCreateBranchRequest {
  name: string;
  from?: string;
}

export interface GitPullAndBranchRequest {
  branchName: string;
  baseBranch?: string;
}

export interface GitPullAndBranchResponse {
  success: boolean;
  error?: string;
  baseBranch?: string;
  newBranch?: string;
}

// Git file status types (for Explorer tree indicators)

/** One changed file in a session's git summary (Session Inspector). */
export interface GitSummaryFile {
  /** Repo-relative path (the new path of a rename). */
  path: string;
  /** M modified, A added, D deleted, R renamed, C copied, U conflicted, ? untracked. */
  status: 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?';
  /** Has a staged change (the index side of `git status`). */
  staged: boolean;
}

/** Branch, upstream, ahead/behind and changed files of a session's work root. */
export interface GitSummary extends ShellGitContext {
  /** e.g. `origin/feat/x`; null when the branch tracks nothing. */
  upstream: string | null;
  /** At most GIT_SUMMARY_MAX_FILES entries; `changes` is the full count. */
  files: GitSummaryFile[];
}

/** GET /api/sessions/:id/git-summary — summary is null outside a git repo. */
export interface GitSummaryResponse {
  summary: GitSummary | null;
}

export type GitFileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | '?' | '!!';

export interface GitFileStatusResponse {
  statuses: Record<string, GitFileStatusCode>;
  gitRoot: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  hasChildren: boolean;
  isFile: boolean;
  ext: string;
  size?: number;
}

export interface DirectoryChildrenResponse {
  entries: DirectoryEntry[];
  parentPath: string;
}

export interface FileContentResponse {
  content: string;
  encoding: 'utf8' | 'base64';
  mimeType: string;
  size: number;
  truncated: boolean;
  mtimeMs: number;
}

export interface WriteFileRequest {
  sessionId: string;
  path: string;
  content: string;
  originalMtimeMs?: number;
}

export interface WriteFileResponse {
  success: boolean;
  size: number;
  mtimeMs: number;
  error?: string;
  conflict?: boolean;
}

export interface FileSearchResult {
  path: string;
  name: string;
  ext: string;
  matchType: 'filename' | 'content';
  lineNumber?: number;
}

export interface FileSearchResponse {
  results: FileSearchResult[];
  query: string;
}

// Find in Files (⌘⇧F in the explorer): ripgrep content search with options.

export interface FindInFilesMatch {
  /** 1-based line, matching Monaco. */
  line: number;
  /** 1-based column (UTF-16 units) of the first match on the line. */
  column: number;
  /** The matched line, trimmed and windowed around the first match. */
  preview: string;
  /** Highlight ranges inside `preview`, as [start, end) UTF-16 offsets. */
  ranges: [number, number][];
}

export interface FindInFilesFile {
  path: string;
  matches: FindInFilesMatch[];
}

export interface FindInFilesResponse {
  query: string;
  files: FindInFilesFile[];
  /** Matching lines returned (sum of every file's matches). */
  totalMatches: number;
  /** True when a result cap or the timeout cut the search short. */
  truncated: boolean;
}

// Symbol navigation (heuristic go-to-definition / find-usages). Text-based, no
// LSP — same-named symbols may collide; the client surfaces multiple candidates.

export type SymbolKind = 'function' | 'class' | 'type' | 'variable' | 'method' | 'unknown';

export interface SymbolLocation {
  path: string;
  /** 1-based line, matching Monaco. */
  line: number;
  /** 1-based column of the symbol on that line, matching Monaco. */
  column: number;
  /** Trimmed source line for preview. */
  preview: string;
  kind?: SymbolKind;
  /** 'strong' = matched a definition heuristic; 'weak' = reference-derived fallback. */
  confidence?: 'strong' | 'weak';
}

export interface DefinitionResponse {
  symbol: string;
  locations: SymbolLocation[];
  truncated: boolean;
}

export interface ReferencesResponse {
  symbol: string;
  locations: SymbolLocation[];
  truncated: boolean;
}

export interface ResolveImportResponse {
  /** Absolute path of the resolved file, or null if the specifier didn't resolve to a file. */
  path: string | null;
}

// Structured diff types (server-parsed --word-diff=porcelain output)

export interface DiffToken {
  type: 'context' | 'del' | 'add';
  text: string;
}

export interface DiffLine {
  type: 'context' | 'del' | 'add' | 'spacer';
  lineNo: number | null; // null for spacer rows
  tokens: DiffToken[];
}

export interface SideBySideLine {
  left: DiffLine;
  right: DiffLine;
}

export interface StructuredHunk {
  header: string; // @@ -x,y +x,y @@ context
  oldStart: number;
  newStart: number;
  lines: SideBySideLine[];
}

export interface StructuredDiffResponse {
  hunks: StructuredHunk[];
  isBinary: boolean;
  error?: string;
}

// Blame types

export interface BlameLineEntry {
  lineNo: number;
  hash: string;
  author: string;
  date: string; // ISO date string
  summary: string;
}

export interface BlameResponse {
  lines: BlameLineEntry[];
  error?: string;
}

// Changelist types

export interface ChangelistEntry {
  id: string;
  name: string;
  isDefault: boolean;
  fileKeys: string[]; // repo-relative file paths
}

export interface ChangelistStateResponse {
  version: number;
  activeId: string;
  lists: ChangelistEntry[];
}

// Commit selection (IntelliJ-style per-change-block checkboxes for the diff overlay)

export interface CommitSelectionBlock {
  hash: string; // sha256(filePath + "\n" + joined plain-text lines)
}

export interface CommitSelectionFile {
  filePath: string;
  source: 'unstaged';
  fromPath?: string;
  blocks: CommitSelectionBlock[];
}

export interface CommitSelectionState {
  version: 1;
  files: CommitSelectionFile[];
}

// File CRUD request/response types

export interface FileCrudResponse {
  success: boolean;
  error?: string;
  /** DELETE /fs/file: the staged-trash id that POST /fs/file/restore takes. */
  undoId?: string;
  /** DELETE /fs/file: the item can't be moved to the trash (another volume);
   *  resend with `permanent: true` after the user confirms. */
  needsPermanent?: boolean;
}

export interface CreateFileRequest {
  sessionId: string;
  path: string; // absolute path
  isDir: boolean;
}

export interface RenameFileRequest {
  sessionId: string;
  fromPath: string; // absolute path
  toPath: string;   // absolute path
}

export interface DeleteFileRequest {
  sessionId: string;
  path: string; // absolute path
  /** Skip the staged trash and delete for good (after a confirm). */
  permanent?: boolean;
}

/** POST /fs/file/restore: undo a DELETE /fs/file from the same session. */
export interface RestoreFileRequest {
  sessionId: string;
  undoId: string;
}

export interface MoveFileRequest {
  sessionId: string;
  fromPath: string;
  toPath: string;
}

// --- Agent janitor (F16) ---

/** A daemon (argusd on this data dir, or this app's tmux server) that is not the active backend. */
export interface OrphanDaemon {
  kind: 'argusd' | 'tmux';
  /** Socket label: argusd-<label>.sock, or tmux -L <label>. */
  label: string;
  pid: number;
  alive: boolean;
  /** Session ids its agents were spawned for (read from their --settings path), when visible. */
  sessionIds: string[];
  childPids: number[];
  /** RSS of the daemon and every descendant, in KB. */
  treeRssKb: number;
}

/** An agent process (claude / gemini / codex) running under an orphan daemon. */
export interface OrphanAgent {
  pid: number;
  agent: string;
  command: string;
  cwd: string | null;
  rssKb: number;
  /** Pid of the orphan daemon it runs under. */
  daemonPid: number;
  sessionId: string | null;
}

export interface OrphanReport {
  daemons: OrphanDaemon[];
  agents: OrphanAgent[];
  /** Sum of every orphan daemon's tree RSS, in KB. */
  totalRssKb: number;
  /** True only on the first startup check of this server process (drives the one-time toast). */
  notify?: boolean;
}

export interface OrphanKillResponse {
  /** Requested pids that were in the fresh orphan set. */
  accepted: number[];
  /** Requested pids that were not (never signalled). */
  rejected: number[];
  /** Every pid that got SIGTERM (requested pids plus their descendants). */
  signalled: number[];
  /** Pids still alive after the grace period, which got SIGKILL. */
  forceKilled: number[];
}

// ── Cross-session search (F9) ──────────────────────────────────────────────

/** One match: a terminal line or a transcript message, with a short snippet. */
export interface SearchHit {
  source: 'scrollback' | 'transcript';
  /** Plain text around the match (whitespace collapsed, at most ~160 chars). */
  snippet: string;
  /** Offset and length of the match inside `snippet`. */
  matchStart: number;
  matchLength: number;
  /**
   * Scrollback hits from a live mirror only: the buffer row the matching line
   * starts on. Absent for a hibernated or exited session, which is searched
   * from its stored frame, where row indices are not known.
   */
  line?: number;
  /** Transcript hits: who wrote the message. */
  role?: 'user' | 'assistant';
}

export interface SessionSearchResult {
  sessionId: string;
  sessionName: string;
  agentType: AgentType;
  /** How the scrollback was read: the live emulator, a stored frame (sleeping
   *  or exited session, not woken for the search), or not at all. */
  scrollback: 'live' | 'frozen' | 'none';
  hits: SearchHit[];
}

/** GET /api/search?q=&limit= */
export interface SearchResponse {
  query: string;
  results: SessionSearchResult[];
  /** The result cap or a time budget cut the search short. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// F5 auto-approval rules (PreToolUse hook decision)
// ---------------------------------------------------------------------------

/** Tools a rule may name, and how each one's input is matched. `command` tools
 *  match a command prefix, `file` tools a path glob inside the session folder.
 *  Duplicated in server/src/constants/autoApproval.ts (check:deps keeps them in sync). */
export const AUTO_APPROVAL_TOOLS = {
  Bash: 'command',
  Read: 'file',
  Edit: 'file',
  MultiEdit: 'file',
  Write: 'file',
  NotebookEdit: 'file',
} as const;

export type AutoApprovalTool = keyof typeof AUTO_APPROVAL_TOOLS;

/** One allow rule for a session folder. Rules can only ever produce "allow". */
export interface AutoApprovalRule {
  id: string;
  tool: AutoApprovalTool;
  /** Bash only (required): the command must equal this or start with it plus a space. */
  bashPrefix?: string;
  /** File tools only: glob relative to the session folder (`*`, `**`, `?`). Default `**`. */
  pathGlob?: string;
  createdAt: string;
}

export interface AutoApprovalAuditEntry {
  at: string;
  sessionId: string;
  tool: AutoApprovalTool;
  ruleId: string;
  /** Short, truncated summary of the tool input (the command or the relative path). */
  summary: string;
}

export interface AutoApprovalFolder {
  folder: string;
  ruleCount: number;
  /** True when a live (non-exited) session runs in this folder. */
  hasSession: boolean;
}

export interface AutoApprovalFolderState {
  folder: string;
  rules: AutoApprovalRule[];
  audit: AutoApprovalAuditEntry[];
}

export interface AddAutoApprovalRuleRequest {
  folder: string;
  tool: AutoApprovalTool;
  bashPrefix?: string;
  pathGlob?: string;
}

// ---------------------------------------------------------------------------
// Native app menu, as the renderer learns it over IPC (`menu:describe`).
// The values live in electron/src/menuModel.ts; only these types are shared
// (electron may `import type` from here, never a value).

/** Top-level menu a command sits under. `App` is the macOS application menu. */
export type MenuSection = 'App' | 'File' | 'View' | 'Window' | 'Help';

/** Where a menu command runs: sent to the renderer, or handled in main. */
export type MenuCommandRunIn = 'renderer' | 'main';

export interface MenuCommandWire {
  id: string;
  label: string;
  section: MenuSection;
  /** Electron accelerator string as currently installed (follows rebinds), or null. */
  accelerator: string | null;
  runIn: MenuCommandRunIn;
  /** False when the model excludes it from the command palette. */
  palette: boolean;
  keywords?: string;
  /** The renderer shortcut action it mirrors, when it has one (keyboard registry id). */
  shortcut?: string;
}

// Help surfaces (plan 002): About, Copy Diagnostics, Report an Issue. Main
// assembles these; there is deliberately no REST route (the API is reachable
// over ngrok), so they only travel over the trusted `help:*` IPC.

/** The build stamp scripts/write-build-info.mjs writes next to electron/dist. */
export interface BuildStamp {
  sha: string;
  builtAt: string | null;
  dirty: boolean;
}

/** What the running app is: version, build, runtimes. No paths, no user data. */
export interface AppEnvironment {
  appVersion: string;
  /** null in a dev run with no stamp. */
  build: BuildStamp | null;
  packaged: boolean;
  macos: string;
  arch: string;
  electron: string;
  chrome: string;
  node: string;
}

/** `help:app-info`: the environment plus the links the About sheet offers. */
export interface AppInfo extends AppEnvironment {
  links: { repo: string; license: string; releases: string; docs: string };
}

/** Outcome of a Help action; never carries the diagnostics text itself. */
export type HelpActionResult = { ok: true } | { ok: false; error: string };

// ─── Profiles ────────────────────────────────────────────────────────────────
// A profile is a named bundle of look-and-feel choices (theme, density, text
// size, session header, notifications). Switching profile applies its values to
// AppConfig and to the device-local theme; later changes are written back into
// the active profile. Stored server-side in profiles.json.

/** AppConfig keys a profile carries. Server copy: server/src/constants/profiles.ts. */
export const PROFILE_CONFIG_KEYS = [
  'density',
  'codeFontSize',
  'uiFontSize',
  'mosaicOrientation',
  'mosaicWaitingStyle',
  'showStatusBar',
  'tileQuickActions',
  'showTerminalBadge',
  'tileRunningIndicator',
  'showUsageMeter',
  'usageMeterParts',
  'usageWarnContext',
  'usageWarnPlan',
  'showPrStatus',
  'defaultSessionView',
  'notifyOnWaiting',
  'notifyOnDone',
  'notifyOnPrChecks',
  'notificationSound',
  'showTips',
] as const;
export type ProfileConfigKey = (typeof PROFILE_CONFIG_KEYS)[number];

export interface ProfileSettings extends Partial<Pick<AppConfig, ProfileConfigKey>> {
  /** Appearance: System / Dark / Light. Device-local in the renderer. */
  themeMode?: 'system' | 'dark' | 'light';
  /** Color theme id (argus, one, github, …). Device-local in the renderer. */
  colorTheme?: string;
}

export interface Profile {
  id: string;
  name: string;
  /** An emoji, or '' to show the name's initials. */
  avatar: string;
  createdAt: number;
  settings: ProfileSettings;
}

/**
 * Where the first-run prompt stands. `pending`: not classified yet (first
 * launch with profiles). `welcome`: a new user; the Welcome card is due. `later`: the user
 * deferred setup (the avatar carries a dot). `upgrade`: a profile was created
 * from an existing user's settings and the one-time notice is still due.
 * `done`: nothing more to show.
 */
export type ProfilePrompt = 'pending' | 'welcome' | 'later' | 'upgrade' | 'done';

export interface ProfilesState {
  activeId: string | null;
  profiles: Profile[];
  prompt: ProfilePrompt;
}

export interface ProfilesResponse extends ProfilesState {
  /** The OS account's full name, to prefill a first profile. */
  suggestedName: string;
}

export const PROFILE_NAME_MAX = 40;
export const PROFILE_AVATAR_MAX = 16;
export const PROFILE_MAX = 20;

// ---- Databases ----

export type DbEngine = 'mysql';
export type DataSourceColor = 'none' | 'test' | 'prod';
/**
 * verify = TLS with certificate chain + host name checks; encrypt = TLS without
 * checks (self-signed dev servers); off = no TLS. Missing means the default:
 * off for loopback hosts, verify for everything else.
 */
export type TlsMode = 'verify' | 'encrypt' | 'off';
export type SshKeySource = 'file' | 'argus';
/** keySource missing = 'file'. 'file' needs keyPath; 'argus' has no keyPath and a server-set publicKey. */
export interface DataSourceSsh {
  host: string; port: number; user: string;
  keySource?: SshKeySource; keyPath?: string;
  /** OpenSSH public key of the Argus key pair. Set by the server only; ignored in input. */
  publicKey?: string;
  hostKeyFingerprint?: string;
}
export interface DataSource {
  id: string; name: string; engine: DbEngine;
  host: string; port: number; user: string; database?: string;
  color: DataSourceColor; readOnly: boolean;
  ssh?: DataSourceSsh;
  options?: { tls?: TlsMode; connectTimeoutMs?: number };
  /** What Argus sessions may do through the MCP db tools. Missing = 'off'; read-only wins. */
  agentAccess?: DbAgentAccess;
}
/** What the renderer sees: never a secret. */
export interface DataSourceView extends DataSource { hasPassword: boolean; hasSshPassphrase: boolean }
/**
 * Create/update body. `password`: undefined = unchanged, '' = clear, other = set.
 * `regenerateSshKey`: replace the Argus key pair on save.
 */
export interface DataSourceInput extends Omit<DataSource, 'id'> { password?: string; sshPassphrase?: string; regenerateSshKey?: boolean }
export type TestConnectionStepId = 'ssh' | 'sshAuth' | 'connect' | 'login' | 'query';
export interface TestConnectionStep { id: TestConnectionStepId; ok: boolean; ms: number; error?: string }
export interface SshHostKeyCheck { status: 'unknown' | 'mismatch'; fingerprint: string; expected?: string }
export interface TestConnectionResult { ok: boolean; steps: TestConnectionStep[]; serverVersion?: string; hostKey?: SshHostKeyCheck }
export interface DataSourceListResponse { dataSources: DataSourceView[] }
/** PUT answer: `reconnected` — the update closed the source's pool and sessions (runs and grid edits are gone). */
export interface DataSourceUpdateResponse extends DataSourceView { reconnected: boolean }
export type DbTabKind = 'table' | 'console';
export interface DbTab { id: string; dataSourceId: string; kind: DbTabKind; title: string; schema?: string; table?: string; createdAt: number }
export interface DbOpenTabRequest { dataSourceId: string; kind: DbTabKind; schema?: string; table?: string }
export interface DbConnectionState { dataSourceId: string; serverVersion: string }
/**
 * `owners`: console tab id → id of the window that owns it (in memory on the server; lost on restart).
 * `transactions`: console tab id → its transaction state. `lostTransactions`: names of data sources whose
 * transactions were lost in a crash (shown once).
 */
export interface DbWorkspace {
  tabs: DbTab[]; connections: DbConnectionState[]; owners: Record<string, string>;
  transactions: Record<string, DbTxState>; lostTransactions?: string[];
}
/** A console tab's transaction as its session last reported it. `since`: when it opened (ms epoch), null when closed. `manual`: autocommit off. `seq` grows on every change; keep the highest. */
export interface DbTxState { open: boolean; since: number | null; manual: boolean; seq: number }
export interface DbTxModeRequest { tabId: string; windowId: string; manual: boolean }
export interface DbTxEndRequest {
  tabId: string; windowId: string; action: 'commit' | 'rollback'; confirmed?: boolean;
  /** The `since` of the open transaction the user answered about. Given and not the tab's current open one: nothing runs. */
  since?: number | null;
}
export type DbTxAck = { ok: true; state: DbTxState } | { ok: false; error: string } | { ok: false; confirm: { target: string } };
export interface DbTxEvent { tabId: string; state: DbTxState }
/**
 * Rolled back because its connection closed. `windowId`: the console's owner, null when none.
 * `duringCommit`: the connection closed while a COMMIT was in flight, so it may have applied.
 */
export interface DbTxLost { tabId: string; dataSourceName: string; windowId: string | null; duringCommit?: true }
/** Agent access to a data source (MCP db tools). The effective level is the stricter of this and `readOnly`. */
export type DbAgentAccess = 'off' | 'read' | 'readwrite';
/** An agent write on a prod-colored source waiting for the user's approval card. */
export interface DbWriteApprovalRequest {
  dataSourceId: string; dataSourceName: string;
  /** `name (host[/database])` as shown on the card. */
  target: string;
  statement: string;
  requester: { sessionId: string; name: string };
}
export type DbWriteDecision = { ok: true } | { ok: false; error: string };
export interface PendingDbWriteView {
  id: string; dataSourceName: string; target: string; statement: string; requestedBy: string; receivedAt: number;
}
/** Payload of main's `dbwrite:changed` hint. `expired`: a card left because nobody answered it in
 *  time (not an approve, deny or abort), so the window can say so. */
export interface DbWriteChangedHint { expired?: { id: string; requestedBy: string } }
export type DbHistoryOutcome = 'ok' | 'error' | 'denied';
export interface DbHistoryEntry {
  id: string; dataSourceId: string; at: number;
  /** Only 'agent' in this plan; the history UI plan adds 'console'. */
  source: 'agent';
  sessionId: string; sessionName: string;
  sql: string; kind: 'read' | 'write'; outcome: DbHistoryOutcome;
  rowCount?: number; affectedRows?: number; error?: string;
}
export interface DbHistoryResponse { entries: DbHistoryEntry[] }
/**
 * An agent write that ran, or (`notRun`, a short reason) a prod write the user approved that
 * didn't run after all; the renderer shows a toast for each. Never carries the statement.
 */
export type DbAgentActivity =
  | { dataSourceName: string; sessionName: string; affectedRows: number; notRun?: undefined }
  | { dataSourceName: string; sessionName: string; notRun: string };
export interface DbPage<T> { items: T[]; offset: number; hasMore: boolean }
export interface DbSchemaInfo { name: string; system: boolean }
export type DbObjectKind = 'table' | 'view';
export interface DbObjectInfo { name: string; kind: DbObjectKind }
/**
 * `generated`: a VIRTUAL / STORED generated column (read-only cell); an expression default
 * (`DEFAULT_GENERATED`) is not one. `autoIncrement`: may be left empty in a new row.
 */
export interface DbColumnInfo { name: string; type: string; nullable: boolean; primaryKey: boolean; defaultValue: string | null; generated: boolean; autoIncrement: boolean }
export interface DbIndexInfo { name: string; unique: boolean; columns: string[] }
export interface DbForeignKeyInfo { name: string; columns: string[]; refSchema: string; refTable: string; refColumns: string[] }
/** `engine` from information_schema.TABLES (`InnoDB`, `MyISAM`, …); null when the server reports none. */
export interface DbTableDetail { columns: DbColumnInfo[]; indexes: DbIndexInfo[]; foreignKeys: DbForeignKeyInfo[]; engine: string | null }

// Consoles and result grids (the `db:run` / `db:result` protocol).
/** A cell the server didn't send as a plain value: text over 64 KB, or any binary value (hex preview). */
export interface DbCellLong { kind: 'text' | 'binary'; preview: string; bytes: number; truncated: boolean }
export type DbCell = string | number | null | DbCellLong;
/**
 * `table` is the column's origin table (empty for an expression), `tableAlias` the name the
 * statement gave it (`FROM t a` → `a`): a self-join has two aliases of one table.
 */
export interface DbResultColumn { name: string; type: string; schema: string; table: string; tableAlias: string; orgName: string; primaryKey: boolean; numeric: boolean }
/** A table tab's page query: user SQL placed in `WHERE (…)`, and one ORDER BY column (the PK is appended as tiebreak). */
export interface DbTableQuery { filter?: string; orderBy?: { column: string; dir: 'asc' | 'desc' } }
/** `table`: table tabs only; ignored for consoles. */
export interface DbRunRequest { tabId: string; windowId: string; runId: string; statements?: string[]; confirmed?: boolean; table?: DbTableQuery }
export type DbRunAck =
  | { ok: true }
  | { ok: false; error: string }
  /** `commitsOpenTx`: a transaction is (or will be) open on the console and a statement here commits it implicitly. */
  | { ok: false; confirm: { target: string; statements: string[]; commitsOpenTx?: true } };
export interface DbFetchMoreRequest { tabId: string; runId: string; index: number }
export type DbSimpleAck = { ok: true } | { ok: false; error: string };
/** Why the server marks a result not editable (DbResultEvent `columns`). */
export type DbNotEditable = 'set-operation';
export type DbResultEvent =
  /**
   * `notEditable`: the server knows the rows can't be edited whatever the column metadata says
   * ('set-operation': a top-level UNION / INTERSECT / EXCEPT may mix rows of other tables).
   */
  | { runId: string; index: number; type: 'columns'; sql: string; columns: DbResultColumn[]; notEditable?: DbNotEditable }
  | { runId: string; index: number; type: 'rows'; offset: number; rows: DbCell[][] }
  | { runId: string; index: number; type: 'done'; rowCount: number; hasMore: boolean; elapsedMs: number }
  | { runId: string; index: number; type: 'ok'; affectedRows: number; info: string; elapsedMs: number }
  | { runId: string; index: number; type: 'error'; message: string }
  | { runId: string; type: 'end'; cancelled: boolean };
export interface DbConsoleState { text: string; owner: string | null }
export interface DbCellRequest { schema: string; table: string; column: string; key: Record<string, string | number | null> }
export interface DbCellValue { kind: 'text' | 'binary'; value: string; bytes: number }

// Grid editing: the changeset protocol (Plan 4). Values are literal strings end to end; the server never converts them.
export type DbEditValue = string | null;
export type DbKeyValue = string | number | null;
/** `key` is exactly the table's primary key; `original` holds the loaded value of each column in `set`. */
export type DbRowChange =
  | { op: 'update'; key: Record<string, DbKeyValue>; set: Record<string, DbEditValue>; original: Record<string, DbKeyValue> }
  | { op: 'insert'; values: Record<string, DbEditValue> }
  | { op: 'delete'; key: Record<string, DbKeyValue> };
/** `tabId`: the console whose result is being edited; with a transaction open there, the changes run inside it. */
export interface DbChangesetRequest { schema: string; table: string; changes: DbRowChange[]; dryRun?: boolean; confirmed?: boolean; tabId?: string }
export type DbChangesetResponse =
  | { kind: 'preview'; statements: string[] }
  | { kind: 'confirm'; target: string; updates: number; inserts: number; deletes: number }
  /** `inTransaction`: applied inside the console's open transaction (not committed yet). */
  | { kind: 'applied'; updated: number; inserted: number; deleted: number; inTransaction?: true }
  /** Rolled back. `change` = index into the request's `changes`, null when no single change failed (timeout, COMMIT). */
  | { kind: 'failed'; change: number | null; error: string };

// Export to a file (Plan 3b).
export type DbExportFormat = 'csv' | 'tsv' | 'json' | 'jsonl' | 'sql' | 'markdown' | 'xlsx';
/**
 * `delimiter` and `quote` apply to CSV (one character each, not a line break, not the same). `nullAs` is how
 * CSV, TSV, Markdown and XLSX write NULL; `dates: 'iso'` writes DATETIME and TIMESTAMP values
 * as `YYYY-MM-DDTHH:MM:SS[.fff]` (no zone added). `escapeFormulas` ("Escape spreadsheet formulas",
 * on by default) prefixes a CSV or TSV cell starting with `=`, `+`, `-`, `@`, TAB or CR with `'`.
 */
export interface DbExportOptions { format: DbExportFormat; delimiter: string; quote: string; headers: boolean; nullAs: 'empty' | 'NULL'; dates: 'asIs' | 'iso'; escapeFormulas: boolean }
/** 'rows' = the selection or the loaded rows, sent in the body; 'whole' = the statement run again on the server. */
export type DbExportScope = 'rows' | 'whole';
export interface DbExportRequest {
  options: DbExportOptions; scope: DbExportScope; confirmed?: boolean;
  /** Suggested file name without extension, e.g. the table or "result". */
  name: string;
  /** scope 'rows' */ columns?: DbResultColumn[]; rows?: DbCell[][];
  /**
   * scope 'rows': the columns to write, as indexes into `columns` (all when absent). Every column
   * is sent so the server can complete a cut value by its table's key even when the key isn't written.
   */
  cols?: number[];
  /** scope 'whole' */ source?: { tabId: string; runId: string; index: number };
  /** The requesting window's id: the save dialog opens as a sheet on it (never a path). */
  windowId?: string;
}
/**
 * An export's progress. `fileName` is the base name only: no path ever reaches the renderer.
 * `truncatedCells`: values written as their 64 KB preview (their full value couldn't be read).
 * `changedCells` / `warning`: XLSX values changed to fit Excel (cut to its 32,767-character cell
 * limit, or stripped of control characters XML can't hold), each counted once.
 */
export interface DbExportStatus {
  id: string; state: 'running' | 'done' | 'error' | 'cancelled'; rows: number; fileName: string;
  error?: string; truncatedCells?: number; changedCells?: number; warning?: string;
}
export type DbExportStart = { canceled: true } | DbExportStatus;
