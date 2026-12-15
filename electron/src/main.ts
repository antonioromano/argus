import { app, dialog, ipcMain, BrowserWindow, Menu, shell, nativeImage, Notification, clipboard } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { execFile, execFileSync, spawn } from 'child_process';
import { existsSync, readFileSync, appendFileSync, unlinkSync } from 'fs';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'fs/promises';
import { createRequire } from 'module';
import type { HelpActionResult, UpdateProgress } from '@argus/shared';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { parseLaunchUrl } from './launchLink.js';
import { createLaunchGate, type LaunchGate } from './launchGate.js';
import { createDbWriteGate, type DbWriteGate } from './dbWriteGate.js';
import { dbWriteChanged } from './dbWriteAttention.js';
import { systemSettingsUrl } from './systemSettings.js';
import { appOrigin, isTrustedSender, isSessionId, isRect, isFontPx, isPlainObject, sanitizeShortcuts, menuInvokeTarget, isSettingsPayload, sanitizeLauncherImport, SETTINGS_PAYLOAD_MAX_BYTES, type IpcSenderLike } from './ipcGuards.js';
import { backupFileName, backupsToPrune, defaultExportName } from './settingsFiles.js';
import { NativeTerminalHost } from './nativeTerminal/NativeTerminalHost.js';
import type { NativeTerminalAddon, Theme } from './nativeTerminal/types.js';
import { COLLIDING_MENU_CHANNELS, shouldCollidingAcceleratorsBeEnabled } from './menuAcceleratorGating.js';
import { setMenuShortcuts } from './menuShortcuts.js';
import {
  MENU_LAYOUT, describeMenuCommands, isMainCommandId, menuCommand, menuCommandAccelerator,
  menuCommandLabel, setMenuAppearance,
  type MainCommandId, type MenuLayoutItem,
} from './menuModel.js';
import { buildCaskCurrentCheck, buildPhase1Script, buildPhase2Script } from './brewUpdate.js';
import { decideQuitConfirmation } from './quitPolicy.js';
import type { QuitSummary } from './quitPolicy.js';
import { quitTxPrompt, windowCloseTxPrompt, type OpenDbTx } from './dbTxPrompt.js';
import { createQuitAsker } from './quitAsker.js';
import {
  createAppWindow, destroyAppWindow, focusAppWindow, getAppWindow, getMainWindow,
  getFocusedWindowId, setKeyOverlayOwners, showWindow, saveAllWindowStates, setSecondaryCloseHandler,
  setMainCloseHandler, hideMainWindow, adoptAsMain,
  setZoomLevelForFocused, getZoomLevelForFocused,
  setAppQuitting, setStopAllOnQuit, getStopAllOnQuit, windowIdOf,
  getAllAppWindows, getKeyOverlayOwners,
} from './window.js';
import { initAppearanceHost, type AppearanceHost } from './appearanceHost.js';
import { appEnvironment, appInfo, readBuildStamp, type AppFacts } from './appInfo.js';
import { DOCS_URL, REPO_URL, buildIssueUrl } from './helpLinks.js';
import { createLogRing, installConsoleCapture, readTail } from './logRing.js';
import { mintDbRendererSecret, answerDbRendererSecret } from './dbRendererSecret.js';
import { createDialogQueue, dbExportDialogOptions, dialogParent, sshKeyDialogOptions } from './dbExport.js';

// The warn/error tail behind Help → Copy Diagnostics. Installed before the
// server is imported so its warnings land here too (it logs to a stdout a
// Finder-launched app discards). In memory only; see logRing.ts.
const logRing = createLogRing();
installConsoleCapture(logRing);

// Render on the CPU, not the GPU. On a cold GPU (first open of a session, or
// after the shader cache is evicted) Chromium's GPU path intermittently fails
// for special glyphs — box-drawing renders as "__" and the Claude icon as a
// black block — and only a reload clears it. Disabling hardware acceleration
// removes the GPU path entirely, so the failure mode can't occur.
//
// Trade-off: with no GPU compositing the window can't be transparent, so the
// native vibrancy never shows and the window material is always solid (see
// appearanceHost.ts). Keeping GPU compositing with GPU rasterization off was
// tried on 2026-10-29 and the garble came back on the first cold launch —
// docs/solutions/macos/vibrancy-needs-gpu-compositing-2026-10-29.md.
// Must be called before app 'ready'.
app.disableHardwareAcceleration();

// Keep Chromium's OSCrypt off the OS credential store. OSCrypt otherwise creates an
// "Argus Safe Storage" keychain item to encrypt the on-disk cookie/local-state store,
// and macOS re-prompts for the keychain password on every update because ad-hoc
// signing gives each build a new code-signing identity (the keychain ACL is bound to
// that identity). Argus keeps no sensitive data in cookies (state lives in
// localStorage, app loads 127.0.0.1), so the keychain dependency is pure friction.
// - macOS: --password-store is a Linux-only switch and a no-op here; --use-mock-keychain
//   is what actually keeps OSCrypt off the real Keychain (mock in-memory key). This is
//   the switch that stops the prompt.
// - Linux: --password-store=basic selects the plaintext backend.
// Both must be set before app 'ready'.
app.commandLine.appendSwitch('use-mock-keychain');
app.commandLine.appendSwitch('password-store', 'basic');

// Give unpackaged dev (`electron .`) its OWN Electron profile so it can run
// alongside the installed app. The single-instance lock (below) keys off
// app.getPath('userData'), and app.getName() === 'argus' for BOTH dev and the
// packaged app — so without this they share one userData dir + one lock, and a
// dev launch dies instantly when the installed app holds the lock. Pointing dev
// at a sibling 'argus-dev' userData gives it a distinct lock key (and its own
// Chromium cache, window state, and Safe-Storage entry). Must run before
// requestSingleInstanceLock() and before app 'ready'.
if (!app.isPackaged) {
  app.setPath('userData', join(app.getPath('userData'), '..', 'argus-dev'));
}

// Notification deep-link scheme. Dev uses 'argus-dev://' so a notification raised
// by the dev instance routes back to the dev window instead of the installed app
// (which owns 'argus://'). Drives setAsDefaultProtocolClient, the terminal-notifier
// -open URL, and the open-url strip below.
const SCHEME = app.isPackaged ? 'argus' : 'argus-dev';
// The renderer builds argus:// links (Settings → Launchers) from main's scheme,
// read synchronously once by the preload. Registered at module load so it exists
// before any window's preload runs.
ipcMain.on('launch:scheme', (e) => { e.returnValue = SCHEME; });
// Databases renderer-only gate: a per-launch secret only the app window gets (sync IPC below,
// sender-checked). Never put in process.env, a window URL, additionalArguments or a log line:
// every session inherits this process's env, so an agent could otherwise read it.
const dbRendererSecret = mintDbRendererSecret();

interface ApplyUpdateResult {
  success: boolean;
  error?: string;
  /** Phase-1 found no newer version — informational, not an error. */
  upToDate?: boolean;
}

const UPDATE_TAP = 'antonioromano/argus';
const UPDATE_CASK = 'argus';

/**
 * Self-update via Homebrew, in two phases so the user gets honest feedback and
 * never a silent old-version relaunch:
 *
 *   Phase 1 (app stays OPEN, this function): pre-check brew, then trust the tap,
 *   refresh Homebrew, confirm a newer cask version exists, and download it into
 *   the local cache. Progress streams to the UI via `onProgress`. The returned
 *   promise resolves fast ("download started" or brew-missing). A background
 *   terminal outcome — download failure or already-up-to-date — is reported via
 *   `onResult` while the app stays open.
 *
 *   Phase 2 (after we quit): a detached helper waits for this process to exit,
 *   installs from the warm cache (`brew upgrade --cask argus`, fast/offline),
 *   and relaunches Argus in every outcome; a failed install leaves a marker
 *   that the next launch re-checks and surfaces. brew can't replace the running
 *   Argus.app, which is why the install is deferred to after quit.
 */
function applyBrewUpdate(
  onProgress: (progress: UpdateProgress) => void,
  onResult: (result: ApplyUpdateResult) => void,
): Promise<ApplyUpdateResult> {
  const loginShell = process.env.SHELL || '/bin/zsh';
  return new Promise((resolve) => {
    // Pre-check: is brew on PATH? Login shell so we get the user's full PATH.
    execFile(loginShell, ['-l', '-c', 'command -v brew'], (err, stdout) => {
      const brewPath = (stdout || '').trim();
      if (err || !brewPath) {
        resolve({
          success: false,
          error: 'Homebrew not found. Update via the GitHub release link below.',
        });
        return;
      }

      const logFile = join(app.getPath('userData'), 'update.log');
      const lockFile = join(app.getPath('userData'), 'update.lock');
      const log = (line: string) => {
        try { appendFileSync(logFile, line.endsWith('\n') ? line : line + '\n'); } catch { /* best-effort */ }
      };

      // Phase 1 emits @@-prefixed markers on stdout to drive the progress bar,
      // interleaved with raw brew output (which we also tee to update.log). We
      // run `brew trust` explicitly (the Homebrew 4.x untrusted-tap gate) and
      // check `brew outdated` before downloading so an up-to-date install is
      // reported honestly instead of a no-op masquerading as success.
      const phase1 = buildPhase1Script({ cask: UPDATE_CASK, tap: UPDATE_TAP, lockFile });

      log(`[argus-update] ${new Date().toISOString()} phase1 start`);
      const proc = spawn(loginShell, ['-l', '-c', phase1], { stdio: ['ignore', 'pipe', 'pipe'] });

      let buf = '';
      const tail: string[] = []; // recent non-marker output, for error surfacing
      let upToDate = false;
      let failMsg: string | null = null;
      let inDownload = false;

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith('@@')) {
          if (trimmed === '@@PHASE trust') onProgress({ phase: 'trust', label: 'Trusting tap…' });
          else if (trimmed === '@@PHASE update') onProgress({ phase: 'update', label: 'Updating Homebrew…' });
          else if (trimmed === '@@PHASE check') onProgress({ phase: 'update', label: 'Checking version…' });
          else if (trimmed === '@@PHASE download') { inDownload = true; onProgress({ phase: 'download', label: 'Downloading…' }); }
          else if (trimmed === '@@UPTODATE') upToDate = true;
          else if (trimmed === '@@OK') { /* success — handled on close */ }
          else if (trimmed.startsWith('@@FAIL_EXIT')) failMsg = tail.slice(-12).join('\n') || 'Download failed.';
          else if (trimmed.startsWith('@@FAIL')) failMsg = trimmed.replace('@@FAIL', '').trim() || 'Update failed.';
          return;
        }
        log(trimmed);
        tail.push(trimmed);
        if (tail.length > 40) tail.shift();
        // brew/curl download progress, e.g. "######           45.0%" or "45.0%".
        // Only while downloading — a stray "%" in `brew update` output must not move the bar.
        if (!inDownload) return;
        const m = trimmed.match(/(\d{1,3}(?:\.\d+)?)%/);
        if (m) {
          const pct = Math.max(0, Math.min(100, parseFloat(m[1])));
          onProgress({ phase: 'download', label: `Downloading ${Math.round(pct)}%`, percent: pct });
        }
      };

      // Split on BOTH \n and \r: brew/curl render the download meter as a single
      // line updated in place with carriage returns, so percent ticks only arrive
      // as \r-delimited fragments. Splitting on \n alone would buffer the whole
      // download into one chunk and the bar could never climb.
      const pump = (chunk: Buffer) => {
        buf += chunk.toString();
        let i: number;
        while ((i = buf.search(/[\r\n]/)) !== -1) {
          handleLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      };
      proc.stdout?.on('data', pump);
      proc.stderr?.on('data', pump);

      proc.on('error', (e) => {
        log(`[argus-update] phase1 spawn error: ${e.message}`);
        onResult({ success: false, error: 'Could not start Homebrew. Update via the GitHub release link below.' });
      });

      proc.on('close', () => {
        if (buf.trim()) handleLine(buf); // flush trailing partial line
        if (upToDate) {
          log('[argus-update] already up to date');
          onResult({ success: false, upToDate: true, error: 'Argus is already up to date — no newer version to install.' });
          return;
        }
        if (failMsg) {
          log(`[argus-update] phase1 failed: ${failMsg}`);
          onResult({ success: false, error: failMsg });
          return;
        }
        // Download succeeded → Phase 2: install from cache after we quit.
        onProgress({ phase: 'install', label: 'Installing… Argus will relaunch.' });
        startPhase2(loginShell, logFile, lockFile);
        setTimeout(() => {
          setAppQuitting(true);
          app.quit();
        }, 500);
      });

      // Resolve fast: the download has started; the UI follows progress events.
      resolve({ success: true });
    });
  });
}

/**
 * Phase 2 helper: spawned detached just before we quit. Waits for this process
 * to exit, installs the already-downloaded cask from cache, and relaunches Argus
 * in every outcome (the next launch surfaces a failure). A lock file prevents
 * the relaunched app from re-triggering the loop; a `.failed` marker lets the
 * next launch surface a failed install.
 */
function startPhase2(loginShell: string, logFile: string, lockFile: string): void {
  const failMarker = join(app.getPath('userData'), 'update.failed');
  // process.execPath = <bundle>.app/Contents/MacOS/Argus; brew reinstalls the cask at that same path.
  const appPath = resolve(process.execPath, '../../..');
  const script = buildPhase2Script({ cask: UPDATE_CASK, parentPid: process.pid, logFile, lockFile, failMarker, appPath });

  const child = spawn(loginShell, ['-l', '-c', script], { detached: true, stdio: 'ignore' });
  child.unref();
}

const __dirname = dirname(fileURLToPath(import.meta.url));

// This module compiles to ESM ('type: module' at the repo root), but the
// native addon is a CommonJS .node binding — `import` can't load it directly.
// createRequire gives us a scoped `require` for that one load.
const nativeRequire = createRequire(import.meta.url);

/**
 * Resolve the bundled native-terminal addon, in priority order:
 *   1. the packaged .app (extraResources → native-terminal/<arch>/argus_native_terminal.node)
 *   2. repo-relative electron/resources/native-terminal/<arch> (staged by
 *      `npm run build:native`, same layout electron-builder later bundles)
 * Named by process.arch (arm64 / x64) — mirrors resolveDaemonBin.ts and
 * PtyManager's tmux-<arch> resolution, and matching binding.gyp's packaged
 * @loader_path rpath: the dylib is staged right next to the .node file in
 * both locations.
 */
function resolveNativeTerminalAddonPath(): string | null {
  const name = 'argus_native_terminal.node';
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const bundled = join(resourcesPath, 'native-terminal', process.arch, name);
    if (existsSync(bundled)) return bundled;
  }
  // Dev: repo_root/electron/resources/native-terminal/<arch> (this file lives
  // two levels under the repo root: electron/{src,dist}).
  const repo = join(__dirname, '../resources/native-terminal', process.arch, name);
  return existsSync(repo) ? repo : null;
}

/**
 * Loads the native terminal addon. A missing or broken addon must degrade to
 * web, never throw — the renderer's availability probe reads the result of
 * this and falls back for every session when it is null.
 *
 * No longer behind ARGUS_NATIVE_TERM: the engine is chosen in Settings
 * ("Terminal engine") and per session in the Create/Clone sheets, so the
 * build flag would only have been a second, invisible switch capable of
 * overriding what the UI says. Availability is still gated on macOS, since
 * the addon is the only implementation there is.
 */
function loadNativeTerminalAddon(): NativeTerminalAddon | null {
  if (process.platform !== 'darwin') return null;
  const addonPath = resolveNativeTerminalAddonPath();
  if (!addonPath) {
    console.warn('[native-term] addon not found, using xterm.js');
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return nativeRequire(addonPath);
  } catch (err) {
    console.warn('[native-term] addon unavailable, using xterm.js:', err);
    return null;
  }
}

/**
 * The Keychain addon's surface (native/vault). Structurally the same as the
 * server's KeychainAddon (server/src/services/db/vault.ts); declared here
 * because electron/ cannot import from server/src (rootDir) and the server is
 * loaded dynamically as `any`.
 */
interface KeychainAddon {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
  remove(service: string, account: string): boolean;
  /** Presence only: reads attributes, never the secret (no per-item ACL prompt). */
  has(service: string, account: string): boolean;
}

/**
 * Resolve the bundled Keychain addon, same order as the native terminal one:
 *   1. the packaged .app (extraResources → native-vault/<arch>/argus_vault.node)
 *   2. repo-relative electron/resources/native-vault/<arch> (staged by
 *      `npm run build:native`)
 */
function resolveKeychainAddonPath(): string | null {
  const name = 'argus_vault.node';
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const bundled = join(resourcesPath, 'native-vault', process.arch, name);
    if (existsSync(bundled)) return bundled;
  }
  const repo = join(__dirname, '../resources/native-vault', process.arch, name);
  return existsSync(repo) ? repo : null;
}

/**
 * Loads the Keychain addon for Databases secrets. Missing or broken degrades
 * to null: the server then uses its UnavailableSecretStore, so saving a
 * password fails visibly instead of the app failing to start.
 */
function loadKeychainAddon(): KeychainAddon | null {
  if (process.platform !== 'darwin') return null;
  const addonPath = resolveKeychainAddonPath();
  if (!addonPath) {
    console.warn('[keychain] addon not found, database secrets unavailable');
    return null;
  }
  try {
    const addon = nativeRequire(addonPath) as Partial<KeychainAddon>;
    const missing = (['get', 'set', 'remove', 'has'] as const).filter((k) => typeof addon[k] !== 'function');
    if (missing.length) {
      console.warn('[keychain] addon is stale (missing ' + missing.join(', ') + '), database secrets unavailable');
      return null;
    }
    return addon as KeychainAddon;
  } catch (err) {
    console.warn('[keychain] addon unavailable, database secrets unavailable:', err);
    return null;
  }
}

let nativeTerminal: NativeTerminalHost | null = null;

// Window-lifecycle bookkeeping for native overlays. NativeTerminalHost itself
// knows nothing about windows (its API is attach(sessionId, parentHandle, rect));
// closing a single secondary window is not app quit, so main.ts — where
// BrowserWindow lifecycle already lives — is what must notice a window going
// away and detach whatever sessions were shown through it. sessionToWindowId
// lets a session that gets reattached to a different window cleanly leave its
// old window's set; windowIdToSessions is what a given window's 'closed'
// listener walks to detach everything it was hosting.
const sessionToWindowId = new Map<string, number>();
const windowIdToSessions = new Map<number, Set<string>>();
// Guards against stacking multiple 'closed' listeners on the same window
// (attach can fire repeatedly, e.g. on every resize-driven re-attach).
const windowsWithCloseListener = new Set<number>();

/**
 * The single gate every Argus-opened URL passes through, whichever terminal
 * engine surfaced it. Terminal output is untrusted: a transcript can print an
 * OSC 8 hyperlink with any scheme it likes, so only http(s) and mailto are
 * handed to the OS.
 *
 * Anchored on `//` after http(s) — a bare `/^https?:/` would also match
 * `https:evil`, which is not a web URL and would let a crafted string through.
 */
function openExternalAllowlisted(url: string): void {
  if (/^(https?:\/\/|mailto:)/.test(url)) shell.openExternal(url);
}

function trackNativeTermAttach(sessionId: string, win: BrowserWindow): void {
  const winId = win.id;
  const prevWinId = sessionToWindowId.get(sessionId);
  if (prevWinId !== undefined && prevWinId !== winId) {
    windowIdToSessions.get(prevWinId)?.delete(sessionId);
  }
  sessionToWindowId.set(sessionId, winId);
  let sessions = windowIdToSessions.get(winId);
  if (!sessions) {
    sessions = new Set();
    windowIdToSessions.set(winId, sessions);
  }
  sessions.add(sessionId);

  if (windowsWithCloseListener.has(winId)) return;
  windowsWithCloseListener.add(winId);

  // An overlay's screen frame is derived from two things: the hole's viewport
  // rect (which the renderer reports) and the parent window's own position on
  // screen (which it does not). Move this window without resizing it — a
  // window manager like Spectacle, a title-bar drag, a display change — and
  // every viewport rect is still byte-identical, so no ResizeObserver fires
  // and the overlay is left converted against a frame the window no longer
  // has. Resizing is worse than a no-op: AppKit's child-window follow keeps
  // the overlay's offset from the parent's bottom-left origin while the hole
  // is anchored to the top of the content area, so the overlay slides by the
  // height delta on its own. Re-push on every frame change and both cases
  // collapse into one cheap, idempotent correction.
  // Listed one by one rather than looped: BrowserWindow.on is a union of
  // per-event overloads, so a union-typed event name matches none of them.
  const resync = () => {
    if (process.env.ARGUS_NATIVE_TERM_DEBUG === '1') {
      const b = win.getBounds();
      console.log('[native-term:trace] window frame event', win.id, `${b.x},${b.y} ${b.width}x${b.height}`);
    }
    nativeTerminal?.resyncParent(win.getNativeWindowHandle());
  };
  win.on('move', resync);
  win.on('moved', resync);
  win.on('resize', resync);
  win.on('resized', resync);
  win.on('enter-full-screen', resync);
  win.on('leave-full-screen', resync);

  win.once('closed', () => {
    const orphaned = windowIdToSessions.get(winId);
    windowIdToSessions.delete(winId);
    windowsWithCloseListener.delete(winId);
    if (!orphaned || orphaned.size === 0) return;
    console.warn(`[native-term] window ${winId} closed with ${orphaned.size} overlay(s) attached — detaching`);
    for (const sessionId of orphaned) {
      sessionToWindowId.delete(sessionId);
      nativeTerminal?.detach(sessionId);
    }
  });
}

/** Sends to the window that hosts this session's native overlay, if any. */
function sendToNativeTermWindow(sessionId: string, channel: string, payload: unknown): void {
  const winId = sessionToWindowId.get(sessionId);
  if (winId === undefined) return;
  const win = BrowserWindow.fromId(winId);
  if (!win || win.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

function untrackNativeTermSession(sessionId: string): void {
  const winId = sessionToWindowId.get(sessionId);
  if (winId === undefined) return;
  sessionToWindowId.delete(sessionId);
  windowIdToSessions.get(winId)?.delete(sessionId);
}

let shutdownServer: (() => Promise<void>) | null = null;
let shutdownServerStoppingAll: (() => Promise<void>) | null = null;
// Quit-time preference getters, injected from the in-process server module.
let getExitSessionsOnQuit: (() => boolean) | null = null;
let getConfirmExitOnQuit: (() => boolean) | null = null;
let setConfirmExitOnQuit: ((v: boolean) => Promise<void>) | null = null;
let getConfirmQuitDirectSessions: (() => boolean) | null = null;
let setConfirmQuitDirectSessions: ((v: boolean) => Promise<void>) | null = null;
let getActiveSessionSummaries: (() => QuitSummary[]) | null = null;
let getOpenDbTransactions: (() => OpenDbTx[]) | null = null;

// Window-registry entry points, captured from the in-process server in main().
interface WindowRegistryStateLike {
  windows: { id: string; isMain: boolean }[];
  assignments: Record<string, string>;
}
let hostCreateWindowFn: (() => Promise<void>) | null = null;
let hostDeleteWindowFn: ((id: string) => Promise<void>) | null = null;
let hostMergeAllFn: ((targetId: string) => Promise<void>) | null = null;
let getWindowRegistryStateFn: (() => WindowRegistryStateLike) | null = null;

// Session ids are crypto.randomUUID() values. Validate any id that crosses the
// IPC/URL boundary before it reaches terminal-notifier — it's interpolated into
// the -open deep-link URL and used as the -group/-remove key. UUID chars only.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolved terminal-notifier binary path, set in main(). Module-level so the
// top-level `open-url` handler can clear a clicked notification from Notification
// Center after deep-linking it.
let terminalNotifierPath: string | null = null;

// terminal-notifier spawns an NSApplication and talks to usernoted, and it can
// block forever instead of exiting — observed with `-remove` against a group id
// that Notification Center has already dropped. execFile has no default timeout,
// so every such spawn was a permanently parked ~6MB process; a long-running app
// accumulated 100+ of them (process-table + RAM pressure, and a contributor to
// the EMFILE class of startup hangs). Every terminal-notifier invocation must go
// through this helper so a hung child is always reaped.
//
// SIGTERM is ignored by a notifier already wedged inside its run loop, hence
// SIGKILL. 5s is far above the real exit time (posting to usernoted returns in
// milliseconds; the banner outlives the process either way), so the timeout only
// ever fires on a genuine hang — it never truncates a working delivery.
const NOTIFIER_TIMEOUT_MS = 5000;

function runNotifier(args: string[], onDone?: (err: Error | null) => void): void {
  if (!terminalNotifierPath) return;
  execFile(
    terminalNotifierPath,
    args,
    { timeout: NOTIFIER_TIMEOUT_MS, killSignal: 'SIGKILL' },
    (err) => onDone?.(err),
  );
}

// Bring Argus forward and deliver a clicked notification's session id to the
// renderer, reusing the existing `notif:click` → highlightSession glow/focus
// chain. Called from `open-url` (packaged terminal-notifier deep-link) — the dev
// native-Notification path sends `notif:click` directly.
function deliverNotifClick(id: string): void {
  const owner = getWindowRegistryStateFn?.().assignments[id] ?? 'main';
  focusAppWindow(owner);
  const win = getAppWindow(owner) ?? getMainWindow();
  if (win && !win.isDestroyed()) {
    const send = () => win.webContents.send('notif:click', id);
    // Cold-start: the click may launch the app before the renderer mounts its
    // notif:click listener — defer until the page has loaded.
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  }
  // The banner is consumed by the click, but an alert-style notification lingers
  // in Notification Center — remove it by its group id.
  // -sender (packaged): every terminal-notifier invocation must attribute to
  // Argus, not just the -show path. An unattributed spawn makes usernoted try to
  // source the generic fr.julienxx.oss.terminal-notifier bundle; if that fails it
  // launches Terminal.app to present — so a CLICK (which runs this -remove) would
  // itself pop a stray Terminal window. Attributing to Argus sidesteps it.
  runNotifier(
    app.isPackaged
      ? ['-remove', id, '-sender', 'com.antonio.argus']
      : ['-remove', id],
  );
}

function readAppVersion(): string {
  try {
    const pkgPath = join(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? app.getVersion();
  } catch {
    return app.getVersion();
  }
}

// Native notifications. Renderer can't set an icon via the Web Notification
// API on macOS (Chromium ignores it and falls back to the bundle icon, which
// is the Electron atom in dev). Routing through main lets us pass an explicit
// nativeImage so the spartan icon always shows.
const notifIcon = nativeImage.createFromPath(
  join(__dirname, '..', 'assets', 'icon_spartan_amber_v2_128.png'),
);
const activeNotifs = new Map<string, Notification>();

type NotifPayload = { id: string; title: string; subtitle?: string; body: string; sound?: boolean; attributeToApp?: boolean };
function postNotification(payload: NotifPayload, onNativeClick?: () => void): void {
  console.log(`[notif] show requested id=${payload.id} title=${JSON.stringify(payload.title)}`);

  // Reject any id that isn't a UUID: it's interpolated into terminal-notifier's
  // -open deep-link URL below (and used as -group/-remove key).
  if (!SESSION_ID_RE.test(payload.id)) {
    console.error(`[notif] rejected non-UUID id=${JSON.stringify(payload.id)}`);
    return;
  }

  // Use terminal-notifier when available — works in dev and packaged alike
  // because it spawns as its own .app bundle and gets its own usernoted attribution
  // (unlike Electron native Notification or osascript, which are attributed to Argus
  // itself and silently dropped for ad-hoc builds).
  // NOTE: terminal-notifier 2.0.0 silently drops -message bodies that start with '['.
  // Always pass session name via -subtitle so the body is bracket-free.
  if (terminalNotifierPath) {
    const args = [
      '-title', payload.title,
      ...(payload.subtitle ? ['-subtitle', payload.subtitle] : []),
      '-message', payload.body,
      // Same-group notifications replace each other.
      '-group', payload.id,
      // Attribute the post to Argus's (top-level, always-present) bundle when the
      // caller asks. This is defence against a polluted LaunchServices db: the
      // vendored terminal-notifier.app shares the generic bundle id
      // fr.julienxx.oss.terminal-notifier with any other copy on the machine
      // (Homebrew, node-notifier, ...). If LS resolves that id to a stale/dead
      // path, usernoted logs "Failed to source application bundle" and falls back
      // to launching Terminal.app to present the banner — a stray Terminal window.
      // -sender routes sourcing to Argus instead, sidestepping the collision.
      // Only real (background) notifications set this: they fire while Argus is
      // unfocused, so macOS never suppresses the banner. The Settings test button
      // omits it precisely because it fires while Argus is frontmost, where an
      // Argus-attributed banner WOULD be suppressed.
      ...(payload.attributeToApp && app.isPackaged ? ['-sender', 'com.antonio.argus'] : []),
      // Click opens the SCHEME:// url via -open (NOT -execute). -open hands the
      // URL straight to LaunchServices, which activates the scheme owner (Argus)
      // and fires the main-process open-url handler with the session id — same
      // deep-link round-trip, no per-session notif:click IPC needed.
      //
      // Why not -execute / -sender: -execute runs the URL through /bin/sh and,
      // with no -activate set, terminal-notifier falls back to activating its
      // hardcoded default sender com.apple.Terminal → a stray Terminal window
      // popped open on every click. -sender only sets the banner icon, never the
      // click target, so it didn't stop that AND (attributing the post to Argus)
      // let macOS suppress the banner whenever Argus was frontmost — which broke
      // the Settings "Send test notification" button. -open fixes both: no shell,
      // and the click target is Argus by scheme ownership.
      '-open', `${SCHEME}://notif/${payload.id}`,
    ];
    if (payload.sound) args.push('-sound', 'default');
    runNotifier(args, (err) => {
      if (err) console.error(`[notif] terminal-notifier failed id=${payload.id}:`, err);
      else console.log(`[notif] terminal-notifier delivered id=${payload.id}`);
    });
    return;
  }

  if (app.isPackaged) {
    // Packaged build but bundled notifier missing — osascript fallback.
    // Known to be dropped by usernoted for ad-hoc builds, but harmless;
    // keeps the path alive for a future Developer-ID-signed build.
    execFile(
      'osascript',
      [
        '-e', 'on run argv',
        '-e', payload.sound
          ? 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Ping"'
          : 'display notification (item 1 of argv) with title (item 2 of argv)',
        '-e', 'end run',
        '--', payload.body, payload.title,
      ],
      (err) => {
        if (err) console.error(`[notif] osascript failed id=${payload.id}:`, err);
        else console.log(`[notif] osascript exited 0 id=${payload.id} (delivery not guaranteed)`);
      },
    );
    return;
  }

  // Dev without terminal-notifier — native Electron Notification.
  // May not deliver for ad-hoc builds (usernoted attribution). Kept as
  // last-resort fallback if the source notifier binary is absent.
  if (!Notification.isSupported()) {
    console.warn('[notif] Notification.isSupported() === false — OS will not deliver');
    return;
  }

  const existing = activeNotifs.get(payload.id);
  if (existing) existing.close();

  const notif = new Notification({
    title: payload.title,
    subtitle: payload.subtitle,
    body: payload.body,
    icon: notifIcon,
    silent: !payload.sound,
  });
  notif.on('click', () => {
    if (onNativeClick) {
      onNativeClick();
    } else {
      showWindow();
      const win = getMainWindow();
      if (win && !win.isDestroyed()) win.webContents.send('notif:click', payload.id);
    }
    activeNotifs.delete(payload.id);
  });
  notif.on('close', () => {
    if (activeNotifs.get(payload.id) === notif) activeNotifs.delete(payload.id);
  });
  notif.on('failed', (_e, error) => {
    console.error(`[notif] delivery failed id=${payload.id}: ${error}`);
  });
  try {
    notif.show();
    console.log(`[notif] show() called id=${payload.id}`);
  } catch (err) {
    console.error(`[notif] show() threw id=${payload.id}:`, err);
  }
  activeNotifs.set(payload.id, notif);
}

// Deep-link launches (argus://new, argus://run). Links arriving before the main
// window has loaded AND session restore has settled are queued, then drained.
let launchGate: LaunchGate | null = null;
/** Approval cards for agent writes to prod data sources (MCP db_execute). */
let dbWriteGate: DbWriteGate | null = null;
let launchReady = false;
const pendingLaunchUrls: string[] = [];

/**
 * Surface the launch window after a deep link. focusAppWindow alone only
 * orders the window within Argus: on macOS, while another app (the browser the
 * link was clicked in) is active, BrowserWindow.focus() does not activate the
 * application, so Argus stayed behind and "nothing happened". app.focus with
 * steal activates it — acceptable here because the user just clicked a link
 * aimed at Argus (and the gate's burst limit caps how often that can happen).
 */
function bringLaunchWindowToFront(windowId: string): void {
  focusAppWindow(windowId);
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function handleLaunchUrl(url: string): void {
  const parsed = parseLaunchUrl(url, SCHEME, homedir());
  if (parsed.ok && parsed.kind === 'notif') {
    const w = launchGate?.windowOf(parsed.sessionId);
    if (w) focusAppWindow(w); else deliverNotifClick(parsed.sessionId);
    return;
  }
  if (!launchReady || !launchGate) {
    if (pendingLaunchUrls.length < 20) pendingLaunchUrls.push(url);
    else console.warn('[launch] queue full: link dropped');
    return;
  }
  void launchGate.handle(parsed).catch((e) => console.error('[launch] handle failed:', e));
}

/** Deliver a renderer-run menu command to the focused window as one `menu:command` message. */
function sendMenuCommand(id: string): void {
  const win = getAppWindow(getFocusedWindowId()) ?? getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send('menu:command', id);
}

// Per-window belief about whether a Monaco editor currently has focus in that
// window (see menuAcceleratorGating.ts). Keyed on the BrowserWindow itself —
// a WeakMap needs no explicit cleanup when a window closes.
const editorFocusByWindow = new WeakMap<BrowserWindow, boolean>();
// Sessions whose native overlay window is currently key. While one is, the
// keystrokes go to that overlay, not to Monaco, so the editor-focus belief
// must not keep the colliding accelerators disabled: Monaco reports no blur
// when a child NSWindow takes key status, so that belief would stay true.
const nativeKeySessions = new Set<string>();
// Set in main(); a key-overlay change re-derives each window's active state.
let appearanceHost: AppearanceHost | null = null;
setKeyOverlayOwners(() => [...nativeKeySessions].map((id) => {
  const winId = sessionToWindowId.get(id);
  const win = winId === undefined ? null : BrowserWindow.fromId(winId);
  return win && !win.isDestroyed() ? win : null;
}));

// Re-derive and apply enabled/disabled for the Monaco-colliding menu
// items from whichever window is resolved the same way sendMenuCommand resolves
// its target — that's the only window whose keystrokes can trigger the
// accelerator-vs-Monaco-keybinding race in the first place. Re-run on every
// OS window-focus change too, not just on a new editor-focus report: switching
// windows changes which window's belief is authoritative even though neither
// window sent anything new.
function applyMenuAcceleratorGating(): void {
  const win = getAppWindow(getFocusedWindowId()) ?? getMainWindow();
  const editorFocused = nativeKeySessions.size > 0
    ? false
    : win ? editorFocusByWindow.get(win) : undefined;
  const enabled = shouldCollidingAcceleratorsBeEnabled(editorFocused);
  const menu = Menu.getApplicationMenu();
  for (const channel of COLLIDING_MENU_CHANNELS) {
    const item = menu?.getMenuItemById(channel);
    if (item) item.enabled = enabled;
  }
}

/**
 * What each main-run menu command does. The Record type makes a new
 * `runIn: 'main'` entry in menuModel.ts a compile error until it has a handler
 * here. The same map serves a menu click and a renderer `menu:invoke`, and
 * each handler resolves its target window through getFocusedWindowId(), just
 * as a click does.
 */
const MAIN_HANDLERS: Record<MainCommandId, () => void> = {
  'menu:quit-stop-all': () => {
    setStopAllOnQuit(true);
    app.quit();
  },
  'menu:new-window': () => { void hostCreateWindowFn?.().catch(console.error); },
  'menu:reload': () => getAppWindow(getFocusedWindowId())?.webContents.reload(),
  'menu:force-reload': () => getAppWindow(getFocusedWindowId())?.webContents.reloadIgnoringCache(),
  'menu:actual-size': () => setZoomLevelForFocused(0),
  'menu:zoom-in': () => setZoomLevelForFocused(getZoomLevelForFocused() + 0.5),
  'menu:zoom-out': () => setZoomLevelForFocused(getZoomLevelForFocused() - 0.5),
  'menu:merge-windows': () => { void hostMergeAllFn?.(getFocusedWindowId()).catch(console.error); },
  'menu:documentation': () => openExternalAllowlisted(DOCS_URL),
  'menu:github': () => openExternalAllowlisted(REPO_URL),
};

function menuItemFor(entry: MenuLayoutItem): MenuItemConstructorOptions {
  if (entry === 'separator') return { type: 'separator' };
  if (typeof entry === 'object') return { role: entry.role };
  const def = menuCommand(entry);
  const accelerator = menuCommandAccelerator(def);
  // `id` on every item: applyMenuAcceleratorGating looks the colliding ones up.
  return {
    id: def.id,
    label: menuCommandLabel(def),
    ...(accelerator ? { accelerator } : {}),
    click: () => {
      if (isMainCommandId(def.id)) MAIN_HANDLERS[def.id]();
      else sendMenuCommand(def.id);
    },
  };
}

/** The application menu, mapped from MENU_LAYOUT (see menuModel.ts). */
function buildAppMenu(): Menu {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = MENU_LAYOUT
    .filter((m) => isMac || !m.macOnly)
    .map((m) => ({
      ...(m.role ? { role: m.role } : { label: m.label }),
      submenu: m.items.map(menuItemFor),
    }));
  return Menu.buildFromTemplate(template);
}

async function main() {
  // fix-path: restore login-shell PATH so PtyManager can find 'claude' and other tools.
  // Must run before importing the server (server reads env at module evaluation time).
  try {
    const { default: fixPath } = await import('fix-path');
    fixPath();
  } catch {
    // fix-path not installed yet (dev environment) — continue without it
  }

  // Set environment variables before the dynamic server import because the
  // server reads process.env at module evaluation time.
  process.env.NODE_ENV = 'production';
  // Dev (`electron .`) and the packaged app share the SAME identity: the root
  // package.json name is 'argus', so app.getName() === 'argus' in BOTH — not
  // 'Electron' as Electron's default would suggest. Without isolation they share
  // one ARGUS_DATA_DIR (sessions.json) and one '-L argus' tmux server: dueling
  // tmux clients trigger resize storms (garbled, dot-filled terminals), and the
  // dev instance's "Quit & Stop All" runs kill-server on the shared socket,
  // killing the INSTALLED app's agents. Gate isolation on app.isPackaged so dev
  // always gets its own socket + data dir.
  const devIsolation = !app.isPackaged;
  // userData already carries the dev/packaged split (set at module load before the
  // single-instance lock): '…/argus-dev' for dev, '…/argus' for packaged. Co-locate
  // server data (sessions.json, order.json) with the Electron profile.
  process.env.ARGUS_DATA_DIR = app.getPath('userData');
  if (devIsolation) {
    // CRITICAL: dev is often launched from a terminal INSIDE a packaged Argus
    // session, which exports the installed app's ARGUS_PORT=5757 and
    // ARGUS_TMUX_SOCKET=argus into the child env. Inheriting those makes dev
    // collide with the installed app — shared port AND a shared '-L argus' tmux
    // server (the exact dueling-tmux / killed-agents failure noted above). So for
    // dev we FORCE isolated values, ignoring whatever was inherited. 5403 also
    // matches the electron:dev script override, so there's nothing to configure.
    process.env.ARGUS_PORT = '5403';
    process.env.ARGUS_TMUX_SOCKET = 'argus-dev';
    // The daemon label reads ARGUS_DAEMON_SOCKET first, and argusd exports it
    // (=argus) into every session. Left inherited, a dev launched from an Argus
    // terminal ran a second daemon labelled 'argus' on the dev data dir, which
    // re-spawned the same sessions as the 'argus-dev' one: every agent twice.
    process.env.ARGUS_DAEMON_SOCKET = 'argus-dev';
  } else {
    // Packaged launches from Finder/Dock with a clean env; honor explicit overrides.
    // 5757 (not 5400) keeps the packaged app off the port a sibling fork like
    // remote-orchestrator may already hold.
    if (!process.env.ARGUS_PORT) process.env.ARGUS_PORT = '5757';
    if (!process.env.ARGUS_TMUX_SOCKET) process.env.ARGUS_TMUX_SOCKET = app.getName().toLowerCase();
  }

  // Dynamic import after env vars are set so the server picks them up correctly.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const server = await import('../../server/dist/index.js') as any;

  // Databases secrets live in the login Keychain. Hand the addon over before
  // startServer() so the first request already sees it; without it the
  // server's secret store reports itself unavailable.
  const keychain = loadKeychainAddon();
  if (keychain) server.setSecretBackend(keychain);
  // Before startServer(): under Electron the Databases routes and db:* events refuse everything until set.
  server.setDbRendererSecret(dbRendererSecret);

  // Native terminal overlay. The host
  // is inert (isAvailable() === false, every call a no-op) when the addon
  // didn't load, so wiring it unconditionally is safe with the flag unset.
  const sm = server.getSessionManager();
  nativeTerminal = new NativeTerminalHost({
    addon: loadNativeTerminalAddon(),
    onOutput: (cb: (sessionId: string, data: string) => void) => sm.onOutput(cb),
    onReplay: (cb: (sessionId: string, data: string) => void) => sm.onReplay(cb),
    onStatus: (cb: (sessionId: string, status: string) => void) => sm.onStatus(cb),
    flushOutput: (id: string) => sm.flushOutput(id),
    isMirrorSettled: (id: string) => sm.isMirrorSettled(id),
    afterMirrorWrite: (id: string) => sm.afterMirrorWrite(id),
    setViewing: (id: string, viewing: boolean) => sm.setNativeViewer(id, viewing),
    writeToSession: (id: string, d: string) => sm.writeToSession(id, d),
    resizeSession: (id: string, c: number, r: number) => sm.resizeFromNative(id, c, r),
    getReplaySnapshot: (id: string, flavor?: 'full' | 'screen') => sm.getReplaySnapshot(id, flavor),
    // Route the key-window transition to the window that actually hosts this
    // session's overlay, not to every renderer: two Argus windows each track
    // their own focused tile, and broadcasting would let one window's click
    // steal the other's focus state.
    openExternal: (url: string) => openExternalAllowlisted(url),
    notifyBell: (id: string) => sendToNativeTermWindow(id, 'native-term:bell', { sessionId: id }),
    // Raw text first, so ⌘C always puts something on the clipboard even when no
    // renderer answers (window reloading). The owning renderer then replaces it
    // with the formatted text (native-term:write-clipboard).
    notifyCopy: (id: string, text: string) => {
      // Strip the start-column prefix and bold-run marks (U+FDD3/U+FDD0/U+FDD1,
      // see client terminalCopy.ts) the native view adds; only the renderer
      // reads them.
      clipboard.writeText(text.replace(/^\uFDD3\d+\uFDD3/, '').replace(/[\uFDD0\uFDD1]/g, ''));
      sendToNativeTermWindow(id, 'native-term:copy', { sessionId: id, text });
    },
    notifyDropPaths: (id: string, paths: string[]) =>
      sendToNativeTermWindow(id, 'native-term:drop-paths', { sessionId: id, paths }),
    notifyFocus: (id: string, focused: boolean) => {
      if (focused) nativeKeySessions.add(id);
      else nativeKeySessions.delete(id);
      applyMenuAcceleratorGating();
      appearanceHost?.refresh();
      sendToNativeTermWindow(id, 'native-term:focus', { sessionId: id, focused });
    },
  });

  // A session that exits or is deleted must drop its overlay immediately rather
  // than waiting for React to unmount the tile — with Mosaic there can be many.
  // onSessionDeleted is a single assignable property that server/src/index.ts
  // already sets (to clear the window-registry assignment) — capture and call
  // through rather than overwrite it.
  const priorOnSessionDeleted = sm.onSessionDeleted as ((id: string) => void) | undefined;
  sm.onSessionDeleted = (id: string) => {
    try {
      nativeTerminal!.detach(id);
      untrackNativeTermSession(id);
    } catch (err) {
      console.error('[native-term] detach on session delete failed for', id, err);
    }
    priorOnSessionDeleted?.(id);
  };

  // Every renderer → main handler below first checks the sender is the main
  // frame of our own 127.0.0.1 page (ipcMain otherwise accepts any frame of any
  // webContents) and that the payload has the expected shape.
  const trusted = (e: IpcSenderLike) => isTrustedSender(e, appOrigin());
  // The preload reads the Databases renderer secret once, synchronously; only our own main frame gets it.
  ipcMain.on('db:renderer-secret', (e) => { e.returnValue = answerDbRendererSecret(e, trusted, dbRendererSecret); });

  // macOS appearance → renderer (accent, Reduce Transparency, Increase
  // Contrast, active window, fullscreen), and the renderer's theme → the
  // window material. Before any window exists: the preload reads the first
  // snapshot synchronously.
  appearanceHost = initAppearanceHost({
    trusted,
    windows: getAllAppWindows,
    keyOverlayOwners: getKeyOverlayOwners,
    // View → Use Light/Dark Appearance names the switch it would make.
    onThemeChanged: (dark) => {
      if (!setMenuAppearance(dark) || !Menu.getApplicationMenu()) return;
      Menu.setApplicationMenu(buildAppMenu());
      applyMenuAcceleratorGating();
    },
  });
  /** Common native-term guard: trusted sender + object payload with a valid sessionId. */
  const ntArgs = (e: IpcSenderLike, arg: unknown): Record<string, unknown> & { sessionId: string } | null =>
    trusted(e) && isPlainObject(arg) && isSessionId(arg.sessionId) ? (arg as Record<string, unknown> & { sessionId: string }) : null;

  // invoke (not send): the renderer must know whether an overlay is actually
  // live so it can fall back to xterm.js when attach fails instead of being
  // left staring at a permanently blank transparent hole.
  ipcMain.handle('native-term:attach', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a || !isRect(a.rect) || (a.fontSize !== undefined && !isFontPx(a.fontSize))) return false;
    const { sessionId, rect } = a;
    const fontSize = a.fontSize as number | undefined;
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return false;
    const handle = win.getNativeWindowHandle();
    // Zoom is restored per window on load (window.ts), so it can already be
    // non-1 here; the host needs it before the first frame.
    nativeTerminal!.setZoom(handle, win.webContents.getZoomFactor());
    const ok = nativeTerminal!.attach(sessionId, handle, rect, fontSize);
    // Tracked only on success — bookkeeping for an overlay that was never
    // actually created would be pure leak.
    if (ok) trackNativeTermAttach(sessionId, win);
    return ok;
  });
  // Scoped to the requesting window like detach below: when a session moves
  // windows, the tile it left collapses before it unmounts, and its 0x0 report
  // would otherwise hide the overlay the new window now owns.
  ipcMain.on('native-term:rect', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a || !isRect(a.rect)) return;
    const { sessionId, rect } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    // Zoom is read here because every zoom change (menu, load restore, sibling propagation) reflows the hole and re-reports; setZoom no-ops when unchanged.
    if (win) nativeTerminal!.setZoom(win.getNativeWindowHandle(), win.webContents.getZoomFactor());
    nativeTerminal!.setRect(sessionId, rect, win?.getNativeWindowHandle());
  });
  // Renderer-initiated detach must be scoped to the window making the
  // request: a session can move to a new window (attach's reparent branch),
  // and the tile it left behind unmounts on its own independent timing,
  // firing this same detach afterward. The requesting window is resolved
  // from e.sender rather than trusted from the payload — a renderer must
  // not be able to name an arbitrary window — and NativeTerminalHost ignores
  // the call when that window is no longer the session's current parent.
  // untrackNativeTermSession must only run when the host actually detached;
  // otherwise a stale, ignored call would wipe the *new* window's ownership
  // record out from under it.
  ipcMain.on('native-term:detach', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    const detached = nativeTerminal!.detach(sessionId, win?.getNativeWindowHandle());
    if (detached) untrackNativeTermSession(sessionId);
  });
  ipcMain.handle('native-term:available', (e) => trusted(e) && nativeTerminal!.isAvailable());

  // Find bar / focus — window-scoped too: the tile a session left behind in
  // its old window closes the find bar on unmount, and must not close the one
  // the new window has open. open/close take no search term — the renderer
  // only toggles SwiftTerm's own find bar (see NativeTerminalHost.openFindBar),
  // so both are fire-and-forget.
  ipcMain.on('native-term:open-find-bar', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.openFindBar(sessionId, win?.getNativeWindowHandle());
  });
  ipcMain.on('native-term:close-find-bar', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.closeFindBar(sessionId, win?.getNativeWindowHandle());
  });
  ipcMain.on('native-term:focus', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.focusOverlay(sessionId, win?.getNativeWindowHandle());
  });
  // A layout divider drag holds back the overlay's pty resizes (the xterm
  // path's suspendResize), so only the size the drag ends at reaches the agent.
  ipcMain.on('native-term:set-resize-suspended', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId, suspended } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.setResizeSuspended(sessionId, suspended === true, win?.getNativeWindowHandle());
  });

  ipcMain.on('native-term:clear-scrollback', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    nativeTerminal!.clearScrollback(a.sessionId);
  });

  // Plain text plus, when the renderer sent one, an HTML rendering for rich-text
  // targets (Slack, Gmail, Docs). Both flavors land in one write so a paste never
  // sees one without the other.
  ipcMain.on('native-term:write-clipboard', (e, arg: unknown) => {
    if (!trusted(e) || !isPlainObject(arg)) return;
    const { text, html } = arg;
    if (typeof text !== 'string' || text.length > 10_000_000) return;
    if (typeof html === 'string' && html.length > 0 && html.length <= 20_000_000) clipboard.write({ text, html });
    else clipboard.writeText(text);
  });

  // Theme apply — not window-scoped: every window applies the same theme, so a
  // stale window's call is indistinguishable from the owner's. Fired by the
  // renderer both right after a successful attach and on every light/dark
  // toggle (TerminalShellNativeHole).
  ipcMain.on('native-term:set-theme', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a || !isPlainObject(a.theme)) return;
    nativeTerminal!.setTheme(a.sessionId, a.theme as unknown as Theme);
  });

  // Unfocused-tile scrim. Window-scoped: dimming depends on which window the
  // tile is focused in, so a stale window's opinion must not win.
  ipcMain.on('native-term:set-dimmed', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.setDimmed(a.sessionId, a.dimmed === true, a.isDark === true, win?.getNativeWindowHandle());
  });

  ipcMain.on('native-term:set-font-size', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a || !isFontPx(a.px)) return;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.setFontSize(a.sessionId, a.px, win?.getNativeWindowHandle());
  });

  // Suppression transport for the overlay-suppression hook (Phase 2, Task 6).
  // A child NSWindow always paints above the parent's web content, so a DOM
  // surface (modal, menu, tooltip...) that would render above a native
  // terminal must hide it for the duration. hide/show are no-ops when the
  // addon never loaded (flag unset), same as every other NativeTerminalHost
  // call — safe to wire unconditionally. Scoped to the requesting window for
  // the same reason as detach above: a stale suppress/unsuppress from a
  // session's old window must not touch the overlay its new window owns.
  ipcMain.on('native-term:suppress', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.hide(sessionId, win?.getNativeWindowHandle());
  });
  ipcMain.on('native-term:unsuppress', (e, arg: unknown) => {
    const a = ntArgs(e, arg);
    if (!a) return;
    const { sessionId } = a;
    const win = BrowserWindow.fromWebContents(e.sender);
    nativeTerminal!.show(sessionId, win?.getNativeWindowHandle());
  });

  // Open URLs in the system default browser (called from the xterm link
  // provider's click handler, and from a native overlay's requestOpenLink).
  ipcMain.handle('shell:openExternal', (event, url: unknown) => {
    if (!trusted(event) || typeof url !== 'string') return;
    openExternalAllowlisted(url);
  });

  // Relaunch to apply a startup-only setting (e.g. the pty backend switch).
  ipcMain.on('app:relaunch', (e) => {
    if (!trusted(e)) return;
    app.relaunch();
    app.exit(0);
  });

  // Dock badge sync — renderer mirrors waiting-session count
  ipcMain.on('dock:setBadge', (event, count: unknown) => {
    if (process.platform !== 'darwin' || !trusted(event) || typeof count !== 'number') return;
    app.dock?.setBadge(count > 0 ? String(count) : '');
  });

  // Native notifications: see postNotification (module level).

  // Packaged delivery goes through the vendored terminal-notifier.app (see
  // electron/resources/terminal-notifier/README.md). Ad-hoc signed bundles are
  // untrusted, so usernoted silently drops both Electron's native Notification
  // posts AND `osascript display notification` (osascript is attributed to the
  // responsible process — Argus itself — not to a trusted system bundle, which
  // is why the 0.16.42 osascript route never delivered). terminal-notifier is
  // its own .app, so its posts are attributed to it; macOS prompts the user
  // once to allow "terminal-notifier" and then delivery works.
  const resolveTerminalNotifier = (): string | null => {
    const override = process.env.ARGUS_TERMINAL_NOTIFIER_PATH;
    if (override) return existsSync(override) ? override : null;
    const bin = join('terminal-notifier', 'terminal-notifier.app', 'Contents', 'MacOS', 'terminal-notifier');
    if (app.isPackaged) {
      const bundled = join(process.resourcesPath, bin);
      return existsSync(bundled) ? bundled : null;
    }
    // Dev: compiled main.js is in electron/dist/ — resources are one level up
    const devPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', bin);
    return existsSync(devPath) ? devPath : null;
  };
  terminalNotifierPath = resolveTerminalNotifier();

  ipcMain.on('notif:show', (e, payload: NotifPayload) => { if (trusted(e) && isPlainObject(payload)) postNotification(payload); });
  // A pane key, never a URL: only the fixed x-apple.systempreferences URLs in
  // systemSettings.ts can open, so openExternalAllowlisted stays http(s)/mailto.
  ipcMain.on('system:openSettings', (e, pane: unknown) => {
    if (!trusted(e)) return;
    const url = systemSettingsUrl(pane);
    if (url) void shell.openExternal(url);
  });

  ipcMain.on('notif:close', (event, id: unknown) => {
    if (!trusted(event) || typeof id !== 'string') return;
    if (app.isPackaged && terminalNotifierPath) {
      // -sender so this -remove attributes to Argus (see deliverNotifClick):
      // an unattributed terminal-notifier spawn can source-fail and bounce Terminal.
      runNotifier(['-remove', id, '-sender', 'com.antonio.argus'], (err) => {
        if (err) console.error(`[notif] terminal-notifier -remove failed id=${id}:`, err);
      });
      return;
    }
    const notif = activeNotifs.get(id);
    if (notif) {
      notif.close();
      activeNotifs.delete(id);
    }
  });

  // Application menu — gives Cmd+N/W/,/K/Shift+L the native menu-bar treatment.
  Menu.setApplicationMenu(buildAppMenu());

  // Renderer reports Monaco editor focus enter/leave so the Monaco-colliding
  // accelerators (menuAcceleratorGating.ts) can be disabled exactly while an
  // editor would otherwise lose its own Cmd+D/E/F/L/Shift+L to the menu. The
  // reporting window is resolved from e.sender, not trusted from the payload —
  // a renderer must not be able to name an arbitrary window. Also re-applied
  // on every OS window-focus change, since which window's belief is
  // authoritative can change without either window reporting anything new.
  // Renderer -> main: the resolved keyboard bindings. Rebuild the menu only on
  // a real change — setApplicationMenu recreates every item, which drops the
  // enabled/disabled state applyMenuAcceleratorGating owns, so it is re-applied
  // immediately after.
  ipcMain.on('menu:set-shortcuts', (e, raw: unknown) => {
    const shortcuts = trusted(e) ? sanitizeShortcuts(raw ?? {}) : null;
    if (!shortcuts || !setMenuShortcuts(shortcuts)) return;
    Menu.setApplicationMenu(buildAppMenu());
    applyMenuAcceleratorGating();
  });

  // Renderer -> main: the menu commands with their live accelerators, so the
  // renderer never keeps its own copy of the menu (see menuModel.ts).
  ipcMain.handle('menu:describe', (e) => (trusted(e) ? describeMenuCommands() : []));
  // Renderer -> main: run a main-owned menu command (New Window, Reload, Zoom,
  // Merge All Windows, Quit & Stop All, Argus on GitHub). Trusted sender and
  // the static main-run allowlist only; the id is the whole payload.
  ipcMain.on('menu:invoke', (e, raw: unknown) => {
    const id = menuInvokeTarget(e, raw, appOrigin());
    if (id) MAIN_HANDLERS[id]();
  });

  // Help surfaces (plan 002): About, Copy Diagnostics, Report an Issue. Main
  // assembles the diagnostics from its own runtime facts, the in-process
  // server's counts and the log tails; there is no REST route (the API is
  // reachable over ngrok). The text goes to the clipboard, never back over
  // IPC: the renderer only learns whether it worked.
  const appFacts = (): AppFacts => ({
    appVersion: readAppVersion(),
    packaged: app.isPackaged,
    macos: process.getSystemVersion(),
    arch: process.arch,
    versions: process.versions,
    build: readBuildStamp(join(__dirname, 'build-info.json')),
  });
  const buildDiagnostics = (): { markdown: string; summary: string } =>
    server.hostBuildDiagnostics(appEnvironment(appFacts()), {
      recent: logRing.tail(80),
      update: readTail(join(app.getPath('userData'), 'update.log'), 40),
    });
  ipcMain.handle('help:app-info', (e) => (trusted(e) ? appInfo(appFacts()) : null));
  const helpAction = (e: IpcSenderLike, openIssue: boolean): HelpActionResult => {
    if (!trusted(e)) return { ok: false, error: 'Refused' };
    try {
      const { markdown, summary } = buildDiagnostics();
      clipboard.writeText(markdown);
      if (openIssue) openExternalAllowlisted(buildIssueUrl(summary, readAppVersion()));
      return { ok: true };
    } catch (err) {
      console.error('[help] diagnostics failed:', err);
      return { ok: false, error: 'Argus could not collect its diagnostics' };
    }
  };
  ipcMain.handle('help:copy-diagnostics', (e) => helpAction(e, false));
  ipcMain.handle('help:report-issue', (e) => helpAction(e, true));

  ipcMain.on('editor-focus:changed', (e, focused: unknown) => {
    if (!trusted(e)) return;
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) editorFocusByWindow.set(win, focused === true);
    applyMenuAcceleratorGating();
  });
  app.on('browser-window-focus', () => applyMenuAcceleratorGating());

  // Inject native folder-picker dialog so the server can open macOS directory sheets.
  // Serialize concurrent calls: a double-click/held-shortcut in the renderer must not
  // stack two native dialogs — reuse the in-flight promise instead.
  let pickInFlight: Promise<string | null> | null = null;
  server.setPickFolderFn(async (): Promise<string | null> => {
    if (pickInFlight) return pickInFlight;
    pickInFlight = dialog
      .showOpenDialog({ properties: ['openDirectory'], title: 'Select project folder' })
      .then((result) => (result.canceled ? null : (result.filePaths[0] ?? null)))
      .finally(() => { pickInFlight = null; });
    return pickInFlight;
  });

  // Databases export: the server asks for a path here, never the renderer. One dialog at a
  // time; each export gets its own answer. Reveal is driven by an export id on the server.
  const exportDialogs = createDialogQueue();
  server.setDbExportHost({
    pickSavePath: (o: { defaultName: string; extension: string; windowId?: string }): Promise<string | null> => exportDialogs(async () => {
      const opts = dbExportDialogOptions(o.defaultName, o.extension, app.getPath('documents'));
      // A sheet on the window that asked; the focused one if it has closed since.
      const win = dialogParent(o.windowId, getAppWindow, () => BrowserWindow.getFocusedWindow());
      const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      return r.canceled ? null : (r.filePath ?? null);
    }),
    reveal: (p: string): void => { shell.showItemInFolder(p); },
  });

  // Inject brew-based self-update so the in-app "Update now" button works in the desktop app.
  server.setApplyUpdateFn(applyBrewUpdate);

  await server.startServer().catch(async (err: Error) => {
    await dialog.showMessageBox({
      type: 'error',
      title: 'Argus — Port conflict',
      message: `Could not start server: ${err.message}\n\nAnother process may already be using port ${process.env.ARGUS_PORT || '5757'}. Close it and try again.`,
      buttons: ['Quit'],
    });
    setAppQuitting(true);
    app.quit();
    throw err;
  });
  shutdownServer = server.shutdownServer as () => Promise<void>;
  shutdownServerStoppingAll = server.shutdownServerStoppingAll as () => Promise<void>;
  getExitSessionsOnQuit = server.getExitSessionsOnQuit as () => boolean;
  getConfirmExitOnQuit = server.getConfirmExitOnQuit as () => boolean;
  setConfirmExitOnQuit = server.setConfirmExitOnQuit as (v: boolean) => Promise<void>;
  getConfirmQuitDirectSessions = server.getConfirmQuitDirectSessions as () => boolean;
  setConfirmQuitDirectSessions = server.setConfirmQuitDirectSessions as (v: boolean) => Promise<void>;
  getActiveSessionSummaries = server.getActiveSessionSummaries as () => QuitSummary[];
  getOpenDbTransactions = server.getOpenDbTransactions as () => OpenDbTx[];

  hostCreateWindowFn = server.hostCreateWindow as () => Promise<void>;
  hostDeleteWindowFn = server.hostDeleteWindow as (id: string) => Promise<void>;
  hostMergeAllFn = server.hostMergeAll as (targetId: string) => Promise<void>;
  getWindowRegistryStateFn = server.getWindowRegistryState as () => WindowRegistryStateLike;

  server.setWindowHooks({
    onCreate: (id: string) => { createAppWindow(id); },
    onClose: (id: string) => { launchGate?.rehome(id); dbWriteGate?.rehome(id); destroyAppWindow(id); },
    onFocus: (id: string) => { focusAppWindow(id); },
  });
  // Secondary red-button close → server deletes the record (sessions merge back
  // to main) → onClose hook destroys the BrowserWindow.
  // An open console transaction in the window asks first (a reminder: closing ends no transaction).
  setSecondaryCloseHandler((id) => {
    void confirmWindowClose(id)
      .then((go) => (go ? hostDeleteWindowFn?.(id) : undefined))
      .catch(console.error);
  });
  // Main red-button close → server promotes the oldest surviving window
  // (its BrowserWindow is adopted as the new main); with no other windows,
  // fall back to hide-and-keep-alive.
  const hostCloseMainRequestFn = server.hostCloseMainRequest as () => Promise<string | null>;
  setMainCloseHandler(() => {
    void (async () => {
      if (!(await confirmWindowClose('main'))) return;
      const promotedId = await hostCloseMainRequestFn();
      if (!promotedId) {
        hideMainWindow();
        return;
      }
      destroyAppWindow('main');
      adoptAsMain(promotedId);
      launchGate?.rehome(promotedId);
      dbWriteGate?.rehome(promotedId);
    })().catch(console.error);
  });

  const launchService = server.getLaunchService() as import('../../server/dist/services/launch/LaunchService.js').LaunchService;
  const hostLaunch = server.hostLaunch as (v: import('@argus/shared').ValidatedLaunch, windowId: string, launcherId?: string, spawnedBy?: string) => Promise<{ id: string }>;
  const sendTo = (windowId: string, channel: string, payload?: unknown) => {
    const win = getAppWindow(windowId) ?? getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  launchGate = createLaunchGate({
    now: () => Date.now(),
    newId: () => randomUUID(),
    validate: (req) => launchService.validate(req),
    resolveRun: (id) => launchService.resolveRun(id),
    launch: (v, w, l, by) => hostLaunch(v, w, l, by),
    saveLauncher: (i) => launchService.add(i),
    targetWindow: () => getFocusedWindowId(),
    changed: (w, reason) => {
      // A new card (or a dedupe re-focus) brings Argus to the front — the user
      // just clicked a link in another app, so a visible-but-behind window must
      // come forward too. Expiry ticks and rehomes never do.
      if (reason === 'added') bringLaunchWindowToFront(w);
      sendTo(w, 'launch:changed');
    },
    toast: (w, message, tone) => sendTo(w, 'launch:toast', { message, tone }),
    highlight: (w, sessionId) => { bringLaunchWindowToFront(w); sendTo(w, 'notif:click', sessionId); },
    notifyIfBackground: (view, w) => {
      if (BrowserWindow.getFocusedWindow()) return;
      postNotification(
        { id: view.id, title: 'Launch waiting for approval', subtitle: view.label, body: `${view.agent} in ${view.folder}`, attributeToApp: true },
        () => focusAppWindow(launchGate?.windowOf(view.id) ?? 'main'),
      );
    },
  });
  dbWriteGate = createDbWriteGate({
    now: () => Date.now(),
    newId: () => randomUUID(),
    targetWindow: () => getFocusedWindowId(),
    // Never steals focus (agent-initiated): a dock bounce in the background plus the notification
    // below. An expiry carries who asked, for the window's toast.
    changed: dbWriteChanged({
      send: (w, hint) => sendTo(w, 'dbwrite:changed', hint),
      appFocused: () => BrowserWindow.getFocusedWindow() !== null,
      requestAttention: () => { if (process.platform === 'darwin') app.dock?.bounce('informational'); },
    }),
    notifyIfBackground: (view, w) => {
      if (BrowserWindow.getFocusedWindow()) return;
      // Never the statement: it can carry row values, and Notification Center keeps it.
      postNotification(
        { id: view.id, title: 'Database write waiting for approval', subtitle: view.dataSourceName, body: `${view.requestedBy} wants to change data`, attributeToApp: true },
        () => focusAppWindow(dbWriteGate?.windowOf(view.id) ?? 'main'),
      );
    },
  });
  setInterval(() => { launchGate?.tick(); dbWriteGate?.tick(); }, 30_000).unref();
  // F10: MCP start_session goes through the same gate (card + approval) as a link.
  // Typed from the server's own export (a type-only import), so a signature change fails typecheck.
  const setMcpLaunchHook: typeof import('../../server/dist/index.js').setMcpLaunchHook = server.setMcpLaunchHook;
  setMcpLaunchHook((v, caller, signal) => launchGate!.request(v, caller, signal));
  // An agent's write to a prod data source waits on a card here. Without Electron (dev:web) the hook
  // stays unset and the server refuses such writes.
  const setMcpDbWriteHook: typeof import('../../server/dist/index.js').setMcpDbWriteHook = server.setMcpDbWriteHook;
  setMcpDbWriteHook((req, signal) => dbWriteGate!.request(req, signal));

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /** Only an Argus window's main frame may drive launches. Returns its window id. */
  const launchSender = (e: Electron.IpcMainInvokeEvent, requireFocus: boolean): string | null => {
    if (e.senderFrame !== e.sender.mainFrame) return null;
    const w = windowIdOf(e.sender);
    if (!w) return null;
    if (requireFocus && !getAppWindow(w)?.isFocused()) return null;
    return w;
  };
  const refused = { ok: false as const, error: 'Refused: not a focused Argus window' };

  ipcMain.handle('launch:list', (e) => {
    const w = launchSender(e, false);
    return w && launchGate ? launchGate.list(w) : [];
  });
  ipcMain.handle('launch:approve', (e, arg: { id: unknown; saveAs?: { id: unknown; label: unknown; overwrite?: unknown }; trust?: unknown }) => {
    const sender = launchSender(e, true);
    if (!sender || !launchGate) return refused;
    if (typeof arg?.id !== 'string' || !UUID_RE.test(arg.id)) return { ok: false, error: 'Bad id' };
    if (launchGate.windowOf(arg.id) !== sender) return refused;
    const s = arg.saveAs;
    if (s !== undefined && !(s && typeof s.id === 'string' && typeof s.label === 'string')) {
      return { ok: false, error: 'Bad input' };
    }
    const saveAs = s ? { id: s.id as string, label: s.label as string, overwrite: s.overwrite === true } : undefined;
    return launchGate.approve(arg.id, saveAs, arg.trust === true);
  });
  ipcMain.handle('launch:discard', (e, id: unknown) => {
    const sender = launchSender(e, false);
    if (!sender || typeof id !== 'string' || !UUID_RE.test(id)) return;
    if (launchGate?.windowOf(id) !== sender) return;
    launchGate.discard(id);
  });
  // DB write cards: same sender rules as launches. Approve needs a focused window's main frame;
  // both approve and deny act only on a card of the sender's own window.
  ipcMain.handle('dbwrite:list', (e) => {
    const w = launchSender(e, false);
    return w && dbWriteGate ? dbWriteGate.list(w) : [];
  });
  ipcMain.handle('dbwrite:approve', (e, id: unknown) => {
    const sender = launchSender(e, true);
    if (!sender || !dbWriteGate) return refused;
    if (typeof id !== 'string' || !UUID_RE.test(id)) return { ok: false, error: 'Bad id' };
    if (dbWriteGate.windowOf(id) !== sender) return refused;
    return dbWriteGate.approve(id);
  });
  ipcMain.handle('dbwrite:deny', (e, id: unknown) => {
    const sender = launchSender(e, false);
    if (!sender || typeof id !== 'string' || !UUID_RE.test(id)) return;
    if (dbWriteGate?.windowOf(id) !== sender) return;
    dbWriteGate.deny(id);
  });
  ipcMain.handle('launcher:list', (e) => (launchSender(e, false) ? launchService.list() : []));
  ipcMain.handle('launcher:rename', (e, arg: { id: unknown; label: unknown }) => {
    if (!launchSender(e, true)) return refused;
    if (typeof arg?.id !== 'string' || typeof arg.label !== 'string') return { ok: false, error: 'Bad input' };
    return launchService.rename(arg.id, arg.label);
  });
  ipcMain.handle('launcher:delete', (e, id: unknown) => {
    if (!launchSender(e, true)) return refused;
    if (typeof id !== 'string') return { ok: false, error: 'Bad input' };
    return launchService.remove(id);
  });

  // Settings export / import (plan 007). Same gate as the launcher writes:
  // our main frame, in a focused Argus window. No path ever comes from the
  // renderer — main picks it through a dialog or the fixed backup folder, and
  // remembers the last one so "Show in Finder" needs no path either.
  const settingsSender = (e: Electron.IpcMainInvokeEvent) => (trusted(e) ? launchSender(e, true) : null);
  const lastSettingsFile: { export?: string; backup?: string } = {};
  const jsonFilter = [{ name: 'Argus settings', extensions: ['json'] }];
  ipcMain.handle('settings:save-file', async (e, text: unknown) => {
    const w = settingsSender(e);
    if (!w) return refused;
    if (!isSettingsPayload(text)) return { ok: false, error: 'Bad input' };
    const opts = { title: 'Export Settings', defaultPath: join(app.getPath('documents'), defaultExportName(new Date())), filters: jsonFilter };
    const win = getAppWindow(w);
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    await writeFile(res.filePath, text, 'utf8');
    lastSettingsFile.export = res.filePath;
    return { ok: true, path: res.filePath };
  });
  ipcMain.handle('settings:open-file', async (e) => {
    const w = settingsSender(e);
    if (!w) return refused;
    const opts = { title: 'Import Settings', properties: ['openFile' as const], filters: jsonFilter };
    const win = getAppWindow(w);
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const file = res.canceled ? undefined : res.filePaths[0];
    if (!file) return { ok: false, canceled: true };
    // Size before read: a huge or special file is refused without loading it.
    const info = await stat(file);
    if (!info.isFile() || info.size > SETTINGS_PAYLOAD_MAX_BYTES) {
      return { ok: false, error: 'That file is larger than 1 MB, so it is not an Argus settings file.' };
    }
    return { ok: true, text: await readFile(file, 'utf8') };
  });
  ipcMain.handle('settings:backup', async (e, text: unknown) => {
    if (!settingsSender(e)) return refused;
    if (!isSettingsPayload(text)) return { ok: false, error: 'Bad input' };
    const dir = join(app.getPath('userData'), 'settings-backups');
    await mkdir(dir, { recursive: true });
    const file = join(dir, backupFileName(new Date()));
    await writeFile(file, text, 'utf8');
    for (const old of backupsToPrune(await readdir(dir))) await unlink(join(dir, old)).catch(() => {});
    lastSettingsFile.backup = file;
    return { ok: true, path: file };
  });
  // The data source sheet's SSH key picker: same gate as the settings dialogs. Answers a path only,
  // never the file's content (the server reads the key when it connects); null when refused or canceled.
  ipcMain.handle('db:pick-ssh-key', async (e) => {
    const w = settingsSender(e);
    if (!w) return null;
    const opts = sshKeyDialogOptions(app.getPath('home'));
    const win = getAppWindow(w);
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return res.canceled ? null : res.filePaths[0] ?? null;
  });
  ipcMain.handle('settings:reveal', (e, which: unknown) => {
    if (!settingsSender(e)) return false;
    const file = which === 'export' || which === 'backup' ? lastSettingsFile[which] : undefined;
    if (!file) return false;
    shell.showItemInFolder(file);
    return true;
  });
  // Each launcher is re-validated on this Mac (agent installed, folder present,
  // flags safe) and saved through the same path as "Save as launcher".
  ipcMain.handle('launcher:import', async (e, raw: unknown) => {
    if (!settingsSender(e)) return refused;
    const items = sanitizeLauncherImport(raw);
    if (!items) return { ok: false, error: 'Bad input' };
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const item of items) {
      const v = await launchService.validate(item.request);
      if (!v.ok) { results.push({ id: item.id, ok: false, error: v.error }); continue; }
      const saved = await launchService.add({ id: item.id, label: item.label, validated: v.value, overwrite: item.overwrite });
      results.push(saved.ok ? { id: item.id, ok: true } : { id: item.id, ok: false, error: saved.error });
    }
    return { ok: true, results };
  });

  // Dev only: the unbundled Electron binary would show the Electron atom. A
  // packaged build must keep the bundle icon (Assets.car via CFBundleIconName) —
  // setIcon overrides it with a flat bitmap and loses the Dark/Tinted/Clear
  // variants while the app runs.
  if (process.platform === 'darwin' && !app.isPackaged) {
    const dockIcon = nativeImage.createFromPath(join(__dirname, '..', 'assets', 'icon.png'));
    app.dock?.setIcon(dockIcon);
    // Mark the dev instance so it's distinguishable from the installed app when
    // both run at once.
    app.dock?.setBadge('dev');
  }

  // Full restore: one BrowserWindow per persisted registry window. Main first
  // so it exists as fallback focus target.
  const registryState = getWindowRegistryStateFn();
  createAppWindow('main');
  for (const w of registryState.windows) {
    if (!w.isMain) createAppWindow(w.id);
  }

  // Drain queued deep links once the main renderer has loaded and restore has
  // settled (so run/<id> focus-if-live sees restored sessions).
  const mainWin = getMainWindow();
  const rendererReady = new Promise<void>((resolve) => {
    if (!mainWin || !mainWin.webContents.isLoading()) resolve();
    else {
      mainWin.webContents.once('did-finish-load', () => resolve());
      mainWin.webContents.once('did-fail-load', () => resolve());
    }
  });
  const whenRestored = server.whenSessionsRestored as () => Promise<void>;
  void Promise.all([rendererReady, whenRestored()]).then(() => {
    launchReady = true;
    for (const u of pendingLaunchUrls.splice(0)) handleLaunchUrl(u);
  });

  // Surface a failed Phase-2 install from the previous run: if the cache install
  // errored after we quit, the helper relaunched the OLD version and left a
  // marker. Tell the user honestly instead of pretending the update succeeded.
  surfaceFailedInstall();
}

/**
 * Show + clear the Phase-2 install-failure marker written by startPhase2.
 * The marker is re-checked against cask state first: older versions' phase 2
 * trusted brew's exit code and could leave a marker although the cask upgraded.
 */
function surfaceFailedInstall(): void {
  const failMarker = join(app.getPath('userData'), 'update.failed');
  if (!existsSync(failMarker)) return;
  let exitCode = '';
  try { exitCode = readFileSync(failMarker, 'utf8').trim(); } catch { /* ignore */ }
  const logFile = join(app.getPath('userData'), 'update.log');
  const shell = process.env.SHELL || '/bin/zsh';
  // execFile has no default timeout: a held brew lock or a blocking rc file would
  // park the login shell and swallow a real failure. A timeout sets `err`, so a
  // hang falls through to the dialog (fails closed).
  execFile(shell, ['-l', '-c', buildCaskCurrentCheck(UPDATE_CASK)], { timeout: 15000, killSignal: 'SIGKILL' }, (err) => {
    if (!err) {
      try { appendFileSync(logFile, `[argus-update] ${new Date().toISOString()} failure marker ignored: argus is current\n`); } catch { /* best-effort */ }
      try { unlinkSync(failMarker); } catch { /* best-effort */ }
      return;
    }
    void dialog.showMessageBox({
      type: 'warning',
      title: 'Argus — Update did not install',
      message: 'The latest version was downloaded but Homebrew could not install it.',
      detail: `Argus reopened the previous version.${exitCode ? ` (brew exit ${exitCode})` : ''}\n\nTry the update again, or run "brew upgrade --cask argus" in a terminal.\nDetails: ${logFile}`,
      buttons: ['OK'],
    });
    try { unlinkSync(failMarker); } catch { /* best-effort */ }
  });
}

// Single-instance lock: a second launch of the SAME profile focuses the existing
// window and quits. The lock keys off the userData dir, which now differs by mode
// ('…/argus-dev' for dev, '…/argus' for packaged — see module-load setup), so dev
// and the installed app each hold their own lock and run side by side. This branch
// only fires for a second launch of the same mode; logged so the "instant quit"
// isn't mistaken for a crash.
if (!app.requestSingleInstanceLock()) {
  console.log(
    '[electron] another Argus instance already holds the single-instance lock ' +
    `(userData "${app.getPath('userData')}", app "${app.getName()}"); quitting. ` +
    'Focusing the existing window instead.',
  );
  app.quit();
} else {
  app.on('second-instance', () => { showWindow(); });

  // Custom URL scheme for notification-click deep-linking (packaged: Info.plist
  // CFBundleURLTypes via electron-builder `protocols` registers 'argus'; this call
  // covers dev, which uses 'argus-dev' so deep-links route to the dev instance).
  app.setAsDefaultProtocolClient(SCHEME);
  // macOS routes `open <SCHEME>://notif/<id>` here (the running instance, since we
  // hold the single-instance lock). Registered before whenReady so a launch-on-
  // click delivers once the renderer is ready.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleLaunchUrl(url);
  });

  app.whenReady().then(() => {
    main().catch((err) => {
      console.error('[electron] startup error:', err);
      app.quit();
    });
  });
}

// Prevent Electron from quitting when the last window is closed. Closing only
// hides the window (and the dock icon); the app stays alive so agents keep
// streaming. Quitting goes through the Argus menu / Cmd+Q.
app.on('window-all-closed', () => {
  // Do nothing — the hidden window keeps the app alive
});

// Reopen paths now that the menu-bar icon is gone: relaunching Argus hits the
// single-instance lock and fires 'second-instance' → showWindow; clicking the
// dock icon (while the window is visible, or after an unhide) fires 'activate'.
app.on('activate', () => { showWindow(); });

// Resolve the tmux binary the same way PtyManager does (server/src/services/
// PtyManager.ts resolveTmux): ARGUS_TMUX_PATH override → binary bundled in the
// packaged .app → system tmux on PATH. null means no tmux to kill.
function resolveTmuxBinary(): string | null {
  if (process.env.ARGUS_TMUX_PATH) return process.env.ARGUS_TMUX_PATH;
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const bundled = join(resourcesPath, 'tmux', `tmux-${process.arch}`);
    try {
      if (existsSync(bundled)) return bundled;
    } catch {
      /* ignore */
    }
  }
  try {
    const which = execFileSync('which', ['tmux'], { encoding: 'utf-8' }).trim();
    if (which) return which;
  } catch {
    /* tmux not on PATH */
  }
  return null;
}

// Best-effort escalation when graceful stop-all times out: force-kill Argus's
// isolated tmux server so a stuck shutdown can't leave orphaned tmux + pty
// processes running after Argus itself quits. The socket name matches
// PtyManager's `TMUX_SOCKET` (ARGUS_TMUX_SOCKET || 'argus') — set per-mode at
// startup ('argus-dev' for dev, 'argus'/app name for packaged) so this only
// ever kills THIS instance's server, never a sibling install's. Never throws:
// tmux already dead / no server running / binary missing must not block quit.
function killTmuxServerBestEffort(): void {
  try {
    const tmuxBin = resolveTmuxBinary();
    if (!tmuxBin) return;
    const socket = process.env.ARGUS_TMUX_SOCKET || 'argus';
    execFileSync(tmuxBin, ['-L', socket, 'kill-server'], { timeout: 3000, stdio: 'ignore' });
    console.warn(`[electron] force-killed tmux server (-L ${socket}) after shutdown timeout`);
  } catch {
    // Swallow — best-effort cleanup; the quit must proceed regardless.
  }
}

// Shows a quit-confirmation dialog attached to the main window when it's actually
// visible; otherwise the window is hidden (closed to tray/dock) and parenting to it
// would show the sheet on an invisible window, making ⌘Q appear to do nothing.
// `parentless` (a window-close reminder is up) never queues the quit sheet behind it.
function showQuitDialog(opts: Electron.MessageBoxOptions, parentless = false) {
  const win = getMainWindow();
  if (!parentless && win && !win.isDestroyed() && win.isVisible()) {
    return dialog.showMessageBox(win, opts);
  }
  app.focus({ steal: true });
  return dialog.showMessageBox(opts);
}

/** Open console transactions; a failing lookup never holds up quit or a window close. */
function openDbTransactions(): OpenDbTx[] {
  try {
    return getOpenDbTransactions?.() ?? [];
  } catch (err) {
    console.error('[db] listing open transactions failed:', err);
    return [];
  }
}

// Windows whose open-transaction sheet is up: a second close while it shows asks nothing more.
const windowCloseAsking = new Set<string>();

/**
 * Closing a window whose consoles hold open transactions: a sheet on that window reminds that
 * they stay open (closing a window ends no transaction). True to go on with the close.
 */
async function confirmWindowClose(windowId: string): Promise<boolean> {
  const opts = windowCloseTxPrompt(openDbTransactions(), windowId);
  if (!opts) return true;
  if (windowCloseAsking.has(windowId)) return false;
  const win = getAppWindow(windowId);
  windowCloseAsking.add(windowId);
  try {
    const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (r.response !== 1) return false;
    // The window may have gone, or been promoted to main, while the sheet was up.
    return !win || (!win.isDestroyed() && windowIdOf(win.webContents) === windowId);
  } finally {
    windowCloseAsking.delete(windowId);
  }
}

let quitting = false;
// Every quit dialog goes through it: another ⌘Q while one is up shows no second one, and Cancel
// disarms Quit & Stop All and the quitting flag the updater sets, so the app is back to normal.
const quitAsker = createQuitAsker({
  show: showQuitDialog,
  closeReminderUp: () => windowCloseAsking.size > 0,
  resetQuit: () => { setStopAllOnQuit(false); setAppQuitting(false); },
});
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  if (quitAsker.asking) return;

  // Open console transactions ask first: Cancel keeps the app before any other dialog.
  const txOpts = quitTxPrompt(openDbTransactions());
  if (!txOpts) {
    askAboutSessionsAndQuit();
    return;
  }
  void quitAsker.ask(txOpts).then(({ go }) => {
    if (go) askAboutSessionsAndQuit(); // Cancel — stay open, transactions untouched.
  });
});

/** The session confirmations (stop-all / direct), then shutdown and quit. */
function askAboutSessionsAndQuit(): void {
  // "Quit & Stop All" (explicit menu item) sets the flag; the Confirmations setting
  // makes plain Cmd+Q terminate everything too. Either one means stop-all.
  const explicitStopAll = getStopAllOnQuit();
  const settingStopAll = getExitSessionsOnQuit?.() ?? false;
  const wantStopAll = explicitStopAll || settingStopAll;

  // Runs the actual shutdown + quit once any confirmation has cleared.
  const proceed = () => {
    quitting = true;
    // Save window state before shutdown so position/fullscreen survives a restart.
    saveAllWindowStates();
    // Signal the window close-handler that this is a real quit, not a hide.
    setAppQuitting(true);
    // Tear down any native terminal overlays (no-op when the addon never loaded).
    nativeTerminal?.dispose();

    // Default quit detaches (keep-alive); stop-all terminates every agent.
    const chosen = wantStopAll ? shutdownServerStoppingAll : shutdownServer;
    const doShutdown = chosen ?? (() => Promise.resolve());
    const timeout = new Promise<void>((resolve) => setTimeout(() => {
      console.warn('[electron] shutdown timed out after 10s — forcing quit');
      // Graceful stop-all didn't finish in time: only stop-all quits promise to
      // terminate agents, so escalate by force-killing the tmux server rather
      // than leaving orphaned tmux + pty processes behind. (Default detach-quit
      // intentionally keeps the server alive, so don't kill it there.)
      if (wantStopAll) killTmuxServerBestEffort();
      resolve();
    }, 10_000));
    Promise.race([doShutdown(), timeout])
      .catch(console.error)
      .finally(() => app.quit());
  };

  const decision = decideQuitConfirmation({
    explicitStopAll,
    exitSessionsOnQuit: settingStopAll,
    confirmExitOnQuit: getConfirmExitOnQuit?.() ?? true,
    confirmQuitDirectSessions: getConfirmQuitDirectSessions?.() ?? true,
    sessions: getActiveSessionSummaries?.() ?? [],
  });

  if (decision.kind === 'stop-all') {
    const sessions = decision.sessions;

    // Engine is labelled per shell so the list matches what the Create sheet and
    // Settings call them. It does NOT change the outcome — stop-all terminates
    // every shell regardless of how it was drawn — so the label is
    // identification, not a warning.
    const label = (s: { name: string; terminalEngine?: string }) =>
      s.terminalEngine === 'native' ? `• ${s.name}  (Advanced)` : `• ${s.name}`;
    const names = sessions.slice(0, 10).map(label).join('\n');
    const extra = sessions.length > 10 ? `\n…and ${sessions.length - 10} more` : '';
    const opts = {
      type: 'warning' as const,
      title: 'Stop all sessions?',
      message: `Quitting will stop ${sessions.length} session${sessions.length === 1 ? '' : 's'}.`,
      detail:
        `These sessions will stop and can’t be resumed:\n\n${names}${extra}\n\n`
        + 'Turn off “Stop all sessions when quitting” in Settings → General to keep them running instead.',
      buttons: ['Cancel', 'Stop All and Quit'],
      defaultId: 1,
      cancelId: 0,
      checkboxLabel: "Don't ask again",
      checkboxChecked: false,
    };
    void quitAsker.ask(opts).then(({ go, checkboxChecked }) => {
      if (!go) return; // Cancel — stay open, sessions untouched.
      if (checkboxChecked) setConfirmExitOnQuit?.(false).catch(console.error);
      proceed();
    });
    return;
  }

  if (decision.kind === 'direct') {
    const names = decision.sessions.slice(0, 10).map((s) => `• ${s.name}`).join('\n');
    const extra = decision.sessions.length > 10 ? `\n…and ${decision.sessions.length - 10} more` : '';
    const opts = {
      type: 'warning' as const,
      title: 'Quit Argus?',
      // macOS shows `message` as the bold headline; `title` is ignored there.
      message: `Quit and stop ${decision.sessions.length} session${decision.sessions.length === 1 ? '' : 's'}?`,
      detail: `These sessions end when Argus quits:\n\n${names}${extra}\n\nThey'll stay in your list with a Restart button. Everything else keeps running.`,
      buttons: ['Cancel', 'Quit'],
      defaultId: 1,
      cancelId: 0,
      checkboxLabel: "Don't ask again",
      checkboxChecked: false,
    };
    void quitAsker.ask(opts).then(({ go, checkboxChecked }) => {
      if (!go) return; // Cancel — stay open, sessions untouched.
      if (checkboxChecked) setConfirmQuitDirectSessions?.(false).catch(console.error);
      proceed();
    });
    return;
  }

  proceed();
}
