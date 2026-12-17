import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbTab } from '@argus/shared';
import { dbSurfaceKey, clearWindowUiState } from '../state/windowUiState.js';
import { nextActiveTab, useDbSurface } from './useDbSurface.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const W = 'w1';
const tab = (id: string): DbTab => ({ id, dataSourceId: 'ds', kind: 'table', title: id, createdAt: 0 });
const T1 = tab('t1');
const T2 = tab('t2');
const T3 = tab('t3');

interface Props { enabled: boolean; tabs: DbTab[]; ready: boolean }
type Api = ReturnType<typeof useDbSurface>;

let container: HTMLDivElement;
let root: Root;

/** A probe component exposing the hook's latest return. */
function probe() {
  const box = { current: null as unknown as Api };
  function Probe(p: Props) {
    box.current = useDbSurface(p.enabled, p.tabs, p.ready, W);
    return null;
  }
  return { box, Probe };
}
let { box: result, Probe } = probe();

function mount(p: Props) {
  ({ box: result, Probe } = probe());
  act(() => root.render(createElement(Probe, p)));
}
const rerender = (p: Props) => act(() => root.render(createElement(Probe, p)));
/** A fresh hook instance, as after a window reload. */
function reload(p: Props) {
  act(() => root.unmount());
  act(() => { root = createRoot(container); });
  mount(p);
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

describe('useDbSurface', () => {
  it('disabled → sessions whatever is stored, and actions do nothing', () => {
    localStorage.setItem(dbSurfaceKey(W), JSON.stringify({ surface: 'database', activeTabId: 't1' }));
    mount({ enabled: false, tabs: [T1], ready: true });
    expect(result.current.surface).toBe('sessions');
    act(() => result.current.showDatabase('t1'));
    act(() => result.current.toggle());
    expect(result.current.surface).toBe('sessions');
  });

  it('showDatabase(t2) survives a reload, even while the workspace is still loading', () => {
    mount({ enabled: true, tabs: [T1, T2], ready: true });
    act(() => result.current.showDatabase('t2'));
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't2' });
    expect(JSON.parse(localStorage.getItem(dbSurfaceKey(W))!)).toEqual({ surface: 'database', activeTabId: 't2' });

    reload({ enabled: true, tabs: [], ready: false });
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't2' });
    rerender({ enabled: true, tabs: [T1, T2], ready: true });
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't2' });
  });

  it('showSessions remembers the tab; showDatabase() returns to it', () => {
    mount({ enabled: true, tabs: [T1, T2], ready: true });
    act(() => result.current.showDatabase('t2'));
    act(() => result.current.showSessions());
    expect(result.current).toMatchObject({ surface: 'sessions', activeTabId: 't2' });
    act(() => result.current.showDatabase());
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't2' });
  });

  it('showDatabase() with nothing remembered opens the first tab', () => {
    mount({ enabled: true, tabs: [T1, T2], ready: true });
    act(() => result.current.showDatabase());
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't1' });
  });

  it('active tab removed falls back to the tab after it, else before it, else Sessions', () => {
    mount({ enabled: true, tabs: [T1, T2, T3], ready: true });
    act(() => result.current.showDatabase('t2'));
    rerender({ enabled: true, tabs: [T1, T3], ready: true });
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't3' });
    rerender({ enabled: true, tabs: [T1], ready: true });
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't1' });
    rerender({ enabled: true, tabs: [], ready: true });
    expect(result.current).toMatchObject({ surface: 'sessions', activeTabId: null });
  });

  it('empty tabs while not ready never count as removed', () => {
    mount({ enabled: true, tabs: [T1], ready: true });
    act(() => result.current.showDatabase('t1'));
    rerender({ enabled: true, tabs: [], ready: false });
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't1' });
  });

  it('toggle with no tabs stays on Sessions; with tabs it flips', () => {
    mount({ enabled: true, tabs: [], ready: true });
    act(() => result.current.toggle());
    expect(result.current.surface).toBe('sessions');
    rerender({ enabled: true, tabs: [T1], ready: true });
    act(() => result.current.toggle());
    expect(result.current).toMatchObject({ surface: 'database', activeTabId: 't1' });
    act(() => result.current.toggle());
    expect(result.current.surface).toBe('sessions');
  });

  it('malformed storage reads as Sessions', () => {
    localStorage.setItem(dbSurfaceKey(W), '{"surface":"database"');
    mount({ enabled: true, tabs: [T1], ready: true });
    expect(result.current).toMatchObject({ surface: 'sessions', activeTabId: null });
  });

  it('the state lives under argus.dbSurface.<windowId> and the window sweep drops it', () => {
    expect(dbSurfaceKey(W)).toBe('argus.dbSurface.w1');
    localStorage.setItem(dbSurfaceKey(W), '{}');
    clearWindowUiState(W);
    expect(localStorage.getItem(dbSurfaceKey(W))).toBeNull();
  });
});

describe('nextActiveTab', () => {
  it('picks the next survivor, then the previous one, then null', () => {
    expect(nextActiveTab([T1, T2, T3], [T1, T3], 't2')).toBe('t3');
    expect(nextActiveTab([T1, T2, T3], [T1], 't3')).toBe('t1');
    expect(nextActiveTab([T1, T2, T3], [T1], 't2')).toBe('t1');
    expect(nextActiveTab([T1], [], 't1')).toBeNull();
  });

  it('an id it never saw falls back to the first tab', () => {
    expect(nextActiveTab([], [T2, T3], 'gone')).toBe('t2');
  });
});
