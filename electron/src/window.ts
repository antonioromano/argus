import { BrowserWindow, app, shell, screen } from 'electron';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync, writeFileSync } from 'fs';
import { isAppNavigation } from './ipcGuards.js';
import { resolveMenuTarget } from './menuTarget.js';
import { trafficLights, DEFAULT_TITLEBAR_H } from './titlebarMetrics.js';
import { debounce, resolveInitialBounds, MIN_WIDTH, MIN_HEIGHT } from './windowBounds.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAIN_WINDOW_ID = 'main'; // mirror of @argus/shared MAIN_WINDOW_ID (electron avoids the runtime dep)

const windows = new Map<string, BrowserWindow>();
const zoomLevels = new Map<string, number>();
// Windows being torn down programmatically (server-initiated) — their 'close'
// event must NOT re-trigger the delete round-trip.
const destroying = new Set<string>();
let appIsQuitting = false;
let stopAllOnQuit = false;
let onSecondaryClose: ((windowId: string) => void) | null = null;
let onMainClose: (() => void) | null = null;

interface PersistedWindowState {
  fullscreen: boolean;
  /** Zoomed (green button / double-click); restored after create. */
  maximized?: boolean;
  displayId: number;
  bounds: { x: number; y: number; width: number; height: number };
  zoomLevel?: number; // whole-app zoom (Cmd +/-/0); persists across relaunch
}
// windowId → state. Legacy (pre-multi-window) file was a single PersistedWindowState.
type WindowStateFile = Record<string, PersistedWindowState>;

function windowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json');
}

function loadWindowStates(): WindowStateFile {
  try {
    const parsed = JSON.parse(readFileSync(windowStatePath(), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && 'bounds' in (parsed as object)) {
      // Legacy single-window shape → migrate as the main window's state.
      return { [MAIN_WINDOW_ID]: parsed as PersistedWindowState };
    }
    return (parsed as WindowStateFile) ?? {};
  } catch {
    return {};
  }
}

export function saveAllWindowStates(): void {
  const states = loadWindowStates(); // keep entries for windows not currently open
  for (const [id, win] of windows) {
    if (win.isDestroyed()) continue;
    states[id] = {
      fullscreen: win.isFullScreen(),
      maximized: win.isMaximized(),
      displayId: screen.getDisplayMatching(win.getBounds()).id,
      bounds: win.getNormalBounds(),
      zoomLevel: zoomLevels.get(id) ?? 0,
    };
  }
  try {
    writeFileSync(windowStatePath(), JSON.stringify(states));
  } catch {
    // non-critical
  }
}

// Bounds used to be written only on quit and window teardown, so a crash or a
// force-quit reopened every window where it was at the previous clean quit.
// Moves and resizes now save too, coalesced: both fire per frame mid-drag.
const saveSoon = debounce(saveAllWindowStates, 500);

export function setSecondaryCloseHandler(fn: (windowId: string) => void): void {
  onSecondaryClose = fn;
}

/** Main-window red-button close. The handler asks the server whether to
 *  promote a surviving window (real close) or hide (no other windows). */
export function setMainCloseHandler(fn: () => void): void {
  onMainClose = fn;
}

/** Hide the main window and, when nothing else is visible, the dock icon —
 *  the app stays alive so agents keep streaming (pre-multi-window behavior). */
export function hideMainWindow(): void {
  const win = windows.get(MAIN_WINDOW_ID);
  if (!win || win.isDestroyed()) return;
  win.hide();
  if (![...windows.values()].some((w) => !w.isDestroyed() && w.isVisible())) {
    app.dock?.hide();
  }
}

/**
 * Re-key a surviving BrowserWindow onto the 'main' id after the server
 * promoted its registry record (hostCloseMainRequest). The window reloads
 * with ?windowId=main so its renderer takes on the main identity; tmux
 * capture-pane replay repaints its terminals after the reload.
 */
export function adoptAsMain(oldId: string): void {
  const win = windows.get(oldId);
  if (!win || win.isDestroyed()) return;
  windows.delete(oldId);
  const zoom = zoomLevels.get(oldId) ?? 0;
  zoomLevels.delete(oldId);
  destroying.delete(oldId);
  // The old main was just destroyed — clear any stale tombstone so the
  // adopted window's future close events aren't mistaken for a teardown.
  destroying.delete(MAIN_WINDOW_ID);
  windows.set(MAIN_WINDOW_ID, win);
  zoomLevels.set(MAIN_WINDOW_ID, zoom);
  const port = process.env.ARGUS_PORT || '5757';
  win.loadURL(`http://127.0.0.1:${port}/?windowId=${MAIN_WINDOW_ID}`);
}

export function setAppQuitting(v: boolean): void {
  appIsQuitting = v;
}

// Whether the pending quit should also STOP all agent sessions (vs. the default
// keep-alive quit that detaches and leaves them running in tmux). Set by the
// "Quit & Stop All Sessions" menu item; read in before-quit.
export function setStopAllOnQuit(v: boolean): void {
  stopAllOnQuit = v;
}

export function getStopAllOnQuit(): boolean {
  return stopAllOnQuit;
}

export function createAppWindow(windowId: string): BrowserWindow {
  const saved = loadWindowStates()[windowId];
  zoomLevels.set(windowId, saved?.zoomLevel ?? 0);

  // Saved display if still connected (else primary), sized to fit it; the
  // saved position only when the title bar would be reachable (both axes).
  const init = resolveInitialBounds(saved, screen.getAllDisplays(), screen.getPrimaryDisplay());

  const win = new BrowserWindow({
    width: init.width,
    height: init.height,
    ...(init.x !== undefined ? { x: init.x, y: init.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    titleBarStyle: 'hiddenInset',
    // Centred on the default toolbar row; the renderer moves them when the
    // density changes the toolbar height (appearance:titlebar-height).
    trafficLightPosition: { x: trafficLights(DEFAULT_TITLEBAR_H).x, y: trafficLights(DEFAULT_TITLEBAR_H).y },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    // A native terminal tile is a child NSWindow that becomes KEY when clicked,
    // leaving this window non-key while the app stays active. Without this,
    // macOS spends the next click on the Argus UI (Expand, Exit focus, a tile
    // header, any button) just making this window key again, and the click
    // itself is dropped — every action after typing in a native tile took two
    // clicks.
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Sandbox the renderer. The preload only uses contextBridge/ipcRenderer/
      // webUtils — all available in sandboxed preloads — so the drop-path bridge
      // and IPC keep working while the renderer (which paints untrusted bytes:
      // filenames, diffs, terminal output) loses direct OS access.
      sandbox: true,
      preload: join(__dirname, 'preload.js'),
      // Keep the renderer painting while the window is hidden — reduces how often
      // the WebGL terminal surface loses its GPU context on hide/show.
      backgroundThrottling: false,
    },
  });

  // 127.0.0.1 (not "localhost"): the server binds IPv4 loopback, but macOS
  // resolves "localhost" to ::1 (IPv6) first — which can land on a *different*
  // server (e.g. a sibling Argus fork) that happens to hold the same port on
  // IPv6. Pinning 127.0.0.1 guarantees we reach our own server.
  const port = process.env.ARGUS_PORT || '5757';
  win.loadURL(`http://127.0.0.1:${port}/?windowId=${windowId}`);

  // With native-terminal tracing on, forward the renderer's own trace lines to
  // the terminal. The renderer half of the geometry story (what it measured
  // for a hole) is only visible in the devtools console, and Argus wires no
  // devtools accelerator — so without this the two halves cannot be read
  // together. Filtered to the trace tag: this is not a general console mirror.
  if (process.env.ARGUS_NATIVE_TERM_DEBUG === '1') {
    win.webContents.on('console-message', (e) => {
      // Event-object form: the positional (event, level, message, ...) overload
      // is deprecated and warns on every load.
      if (e.message.startsWith('[native-term:trace]')) console.log('[renderer]', e.message);
    });
    win.webContents.once('did-finish-load', () => {
      // Saves the user a devtools round-trip to set the localStorage flag.
      void win.webContents.executeJavaScript(
        "try { localStorage.setItem('argusNativeTermDebug', '1'); } catch {}",
      );
    });
  }

  // Re-apply the tracked whole-app zoom on every load — webContents resets zoom
  // to 0 on reload/route change otherwise. Unconditional so a 0 (100%) level is
  // honoured too, and always the *current* tracked value, never a stale snapshot.
  win.webContents.on('did-finish-load', () => {
    win.webContents.setZoomLevel(zoomLevels.get(windowId) ?? 0);
  });

  // Route external links to the system default browser instead of opening an
  // in-app Electron frame. Covers target="_blank"/window.open and xterm.js
  // WebLinksAddon clicks (both go through setWindowOpenHandler), plus bare
  // <a href> navigations that would otherwise replace the app (will-navigate).
  // Scheme allowlist is deliberate — never hand file:/custom schemes to the OS.
  const appOrigin = `http://127.0.0.1:${port}`;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:)/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (isAppNavigation(url, appOrigin)) return; // in-app nav (reload, routing) OK
    e.preventDefault();
    if (/^(https?:|mailto:)/.test(url)) shell.openExternal(url);
  });

  win.once('ready-to-show', () => {
    if (saved?.maximized && !saved.fullscreen) win.maximize();
    win.show();
    if (saved?.fullscreen) win.setFullScreen(true);
    app.dock?.show();
  });

  // Drop the vibrancy while in native fullscreen. Nothing sits behind a
  // fullscreen window, so the effect is invisible there, but its backdrop
  // view leaks on every display reconfiguration (monitor unplug/replug, wake
  // with an external display): measured +316 MB of CG image/CoreAnimation per
  // replug in the main process for a fullscreen window, 0 for the same window
  // un-fullscreened. Restored on leaving fullscreen.
  win.on('enter-full-screen', () => { win.setVibrancy(null); saveSoon(); });
  win.on('leave-full-screen', () => { win.setVibrancy('sidebar'); saveSoon(); });
  win.on('resize', saveSoon);
  win.on('move', saveSoon);
  win.on('maximize', saveSoon);
  win.on('unmaximize', saveSoon);

  // Resolve this BrowserWindow's CURRENT registry id at event time — adoption
  // (adoptAsMain) re-keys a window from its uuid to 'main' after creation, so
  // the id captured at construction can go stale.
  const currentId = (): string => {
    for (const [id, w] of windows) if (w === win) return id;
    return windowId;
  };

  win.on('close', (e) => {
    const id = currentId();
    if (appIsQuitting || destroying.has(id)) return; // allow real close
    if (id === MAIN_WINDOW_ID) {
      // Main: the host decides — promote a surviving window (real close) or
      // hide + keep the app alive (no other windows). Fallback hide when no
      // handler is injected (plain-node dev without the Electron host flow).
      e.preventDefault();
      if (onMainClose) onMainClose();
      else hideMainWindow();
      return;
    }
    // Secondary: real close, but the server owns the decision — it deletes the
    // window record (merging sessions back to main) and calls destroyAppWindow
    // via the onClose host hook.
    e.preventDefault();
    onSecondaryClose?.(id);
  });
  win.on('closed', () => {
    // Clean up by live lookup only: after adoptAsMain re-keys another window
    // onto 'main', a stale captured id must not delete the adopted entry.
    for (const [id, w] of windows) {
      if (w === win) {
        windows.delete(id);
        zoomLevels.delete(id);
        destroying.delete(id);
        return;
      }
    }
  });
  windows.set(windowId, win);

  return win;
}

export function destroyAppWindow(windowId: string): void {
  const win = windows.get(windowId);
  if (!win || win.isDestroyed()) return;
  // Persist bounds before teardown so a re-created window with the same id
  // (unlikely but possible) lands where it was.
  saveAllWindowStates();
  destroying.add(windowId);
  win.destroy();
}

export function getAppWindow(windowId: string): BrowserWindow | null {
  const win = windows.get(windowId);
  return win && !win.isDestroyed() ? win : null;
}

/** Which Argus window owns this webContents (IPC sender check). null = not ours. */
export function windowIdOf(wc: Electron.WebContents): string | null {
  for (const [id, win] of windows) if (!win.isDestroyed() && win.webContents === wc) return id;
  return null;
}

export function getMainWindow(): BrowserWindow | null {
  return getAppWindow(MAIN_WINDOW_ID);
}

// Windows hosting a native terminal overlay that is currently key. Set by
// main.ts, which owns the session→window map; see menuTarget.ts for why
// getFocusedWindow() alone is not enough.
let keyOverlayOwners: () => Iterable<BrowserWindow | null | undefined> = () => [];

export function setKeyOverlayOwners(fn: () => Iterable<BrowserWindow | null | undefined>): void {
  keyOverlayOwners = fn;
}

export function getKeyOverlayOwners(): Iterable<BrowserWindow | null | undefined> {
  return keyOverlayOwners();
}

/** Every live Argus window (for pushing per-window state such as appearance). */
export function getAllAppWindows(): BrowserWindow[] {
  return [...windows.values()].filter((w) => !w.isDestroyed());
}

export function getFocusedWindowId(): string {
  const focused = resolveMenuTarget(BrowserWindow.getFocusedWindow(), keyOverlayOwners());
  if (focused) {
    for (const [id, win] of windows) if (win === focused) return id;
  }
  return MAIN_WINDOW_ID;
}

export function focusAppWindow(windowId: string): void {
  const win = getAppWindow(windowId) ?? getMainWindow();
  if (!win) return;
  app.dock?.show();
  win.show();
  win.focus();
}

export function showWindow(): void {
  focusAppWindow(MAIN_WINDOW_ID);
}

export function setZoomLevelForFocused(level: number): void {
  const id = getFocusedWindowId();
  zoomLevels.set(id, level);
  getAppWindow(id)?.webContents.setZoomLevel(level);
}

export function getZoomLevelForFocused(): number {
  return zoomLevels.get(getFocusedWindowId()) ?? 0;
}
