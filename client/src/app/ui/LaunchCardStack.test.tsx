import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingDbWriteView, PendingLaunchView } from '@argus/shared';
import {
  registerOverlay, setSuppressionTransport, resetOverlayRegistryForTests,
} from '../../hooks/nativeOverlayRegistry.js';
import { LaunchCardStack } from './LaunchCardStack.js';
import { focusPendingLaunch, hasPendingLaunch } from './launchFocus.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view: PendingLaunchView = {
  id: 'id-1', source: 'new', label: 'x', agent: 'claude', folder: '/tmp/x', args: [], command: 'claude',
  warnings: [], state: 'pending', receivedAt: 0, canSaveAsLauncher: true,
};
const view2: PendingLaunchView = { ...view, id: 'id-2', agent: 'codex', folder: '/tmp/newest', receivedAt: 5 };
const dbw = (id: string, receivedAt: number, requestedBy = 'worker'): PendingDbWriteView => ({
  id, dataSourceName: 'Prod DB', target: 'app (h/app)', statement: `DELETE FROM t -- ${id}`, requestedBy, receivedAt,
});

let container: HTMLDivElement; let root: Root;
let pending: PendingLaunchView[];
let writes: PendingDbWriteView[];
let roCallback: (() => void) | null = null;
const disconnect = vi.fn();
let hidden: string[]; let shown: string[];
// jsdom has no layout: the stack's rect is whatever this says.
let stackRect = { x: 600, y: 64, width: 460, height: 300 };

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  roCallback = null; disconnect.mockClear(); pending = [view]; writes = [];
  stackRect = { x: 600, y: 64, width: 460, height: 300 };
  resetOverlayRegistryForTests();
  hidden = []; shown = [];
  setSuppressionTransport({ hide: (id) => hidden.push(id), show: (id) => shown.push(id) });
  vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { roCallback = cb; } observe() {} unobserve() {} disconnect = disconnect; });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const r = this.getAttribute('aria-label') === 'Pending approvals' ? stackRect : { x: 0, y: 0, width: 0, height: 0 };
    return { ...r, top: r.y, left: r.x, right: r.x + r.width, bottom: r.y + r.height, toJSON() {} } as DOMRect;
  });
  (window as unknown as { electronLaunch: unknown }).electronLaunch = {
    list: async () => pending, onChanged: () => () => {}, onToast: () => () => {}, approve: async () => ({ ok: true }), discard: async () => {},
  };
  (window as unknown as { electronDbWrite: unknown }).electronDbWrite = {
    list: async () => writes, onChanged: () => () => {}, approve: async () => ({ ok: true }), deny: async () => {},
  };
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  delete (window as unknown as { electronLaunch?: unknown }).electronLaunch;
  delete (window as unknown as { electronDbWrite?: unknown }).electronDbWrite;
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});

describe('LaunchCardStack', () => {
  it('I1: keeps native overlays hidden under the stack as tiles register, move and the window resizes', async () => {
    vi.useFakeTimers();
    registerOverlay('under', { x: 700, y: 100, width: 200, height: 200 });
    registerOverlay('left', { x: 0, y: 100, width: 200, height: 200 });
    await act(async () => { root.render(<LaunchCardStack />); });
    expect(hidden).toEqual(['under']);

    registerOverlay('late', { x: 800, y: 200, width: 100, height: 100 });   // new session under the card
    expect(hidden).toEqual(['under', 'late']);

    registerOverlay('under', { x: 100, y: 400, width: 200, height: 200 });  // reflow out from under it
    expect(shown).toEqual(['under']);

    stackRect = { x: 50, y: 64, width: 460, height: 300 };                  // window narrowed: stack moved
    window.dispatchEvent(new Event('resize'));
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(hidden).toContain('left');

    stackRect = { x: 50, y: 64, width: 460, height: 700 };                  // stack grew (content)
    expect(roCallback).not.toBeNull();
    await act(async () => { roCallback!(); vi.advanceTimersByTime(50); });
    expect(hidden.filter((h) => h === 'under')).toHaveLength(2);           // re-covered after growth

    act(() => root.unmount());
    expect(disconnect).toHaveBeenCalled();
    expect(shown.sort()).toEqual(['late', 'left', 'under', 'under']);
    root = createRoot(container);
  });

  it('caps its height to the viewport and scrolls', async () => {
    await act(async () => { root.render(<LaunchCardStack />); });
    const stack = container.querySelector('[aria-label="Pending approvals"]') as HTMLElement;
    // jsdom reorders calc terms, so assert the parts
    expect(stack.style.maxHeight).toContain('100vh');
    expect(stack.style.maxHeight).toContain('64px');
    expect(stack.style.overflowY).toBe('auto');
  });

  it('M9: the assertive live region announces only the newest card, not the whole stack', async () => {
    pending = [view, view2];
    await act(async () => { root.render(<LaunchCardStack />); });
    const stack = container.querySelector('[aria-label="Pending approvals"]') as HTMLElement;
    expect(stack.getAttribute('aria-live')).toBeNull();
    const live = container.querySelectorAll('[aria-live="assertive"]');
    expect(live).toHaveLength(1);
    expect(live[0].textContent).toBe('Launch request: codex in /tmp/newest');
  });
  it('File → Review Pending Launch focuses the pending launch, and is a no-op once unmounted', async () => {
    await act(async () => { root.render(<LaunchCardStack />); });
    const target = container.querySelector<HTMLElement>('[data-testid="launch-prompt"], [data-testid="launch-card"] button');
    expect(target).not.toBeNull();
    act(() => focusPendingLaunch());
    expect(document.activeElement).toBe(target);

    act(() => root.unmount());
    expect(() => focusPendingLaunch()).not.toThrow();
    root = createRoot(container);
  });

  describe('DB write cards', () => {
    const dbCards = () => [...container.querySelectorAll('[data-testid="dbwrite-card"]')];
    const launchCards = () => [...container.querySelectorAll('[data-testid="launch-card"]')];

    it('renders DB cards even with no pending launches', async () => {
      pending = []; writes = [dbw('w1', 3)];
      await act(async () => { root.render(<LaunchCardStack />); });
      expect(dbCards()).toHaveLength(1);
      expect(launchCards()).toHaveLength(0);
    });

    it('renders nothing when both lists are empty', async () => {
      pending = []; writes = [];
      await act(async () => { root.render(<LaunchCardStack />); });
      expect(container.innerHTML).toBe('');
    });

    it('DB cards go first, oldest first, and share the visible cap with launches', async () => {
      pending = [view]; writes = [dbw('w2', 9), dbw('w1', 3)];
      await act(async () => { root.render(<LaunchCardStack />); });
      const cards = [...container.querySelectorAll('[data-testid="dbwrite-card"], [data-testid="launch-card"]')];
      expect(cards).toHaveLength(2);
      expect(cards.map((c) => c.getAttribute('data-testid'))).toEqual(['dbwrite-card', 'dbwrite-card']);
      expect(cards[0].textContent).toContain('-- w1');
      expect(container.textContent).toContain('+1 more');
    });

    it('announces the newest DB card by who asked', async () => {
      pending = [view]; writes = [dbw('w1', 99, 'migrator')];
      await act(async () => { root.render(<LaunchCardStack />); });
      const live = container.querySelectorAll('[aria-live="assertive"]');
      expect(live).toHaveLength(1);
      expect(live[0].textContent).toBe('Database write request from migrator');
    });

    it('keeps native overlays hidden under a stack of only DB cards', async () => {
      pending = []; writes = [dbw('w1', 3)];
      registerOverlay('under', { x: 700, y: 100, width: 200, height: 200 });
      await act(async () => { root.render(<LaunchCardStack />); });
      expect(hidden).toEqual(['under']);
    });

    it('File → Review Pending Launch reaches a DB card, and the palette row sees it', async () => {
      pending = []; writes = [dbw('w1', 3)];
      await act(async () => { root.render(<LaunchCardStack />); });
      expect(hasPendingLaunch()).toBe(true);
      act(() => focusPendingLaunch());
      const focused = document.activeElement as HTMLElement;
      expect(focused.tagName).toBe('BUTTON');
      expect(focused.closest('[data-testid="dbwrite-card"]')).not.toBeNull();
    });

    it('no cards: nothing to review', async () => {
      pending = []; writes = [];
      await act(async () => { root.render(<LaunchCardStack />); });
      expect(hasPendingLaunch()).toBe(false);
    });
  });
});
