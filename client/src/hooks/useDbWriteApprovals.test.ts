import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbWriteChangedHint, PendingDbWriteView } from '@argus/shared';
import { useDbWriteApprovals } from './useDbWriteApprovals.js';

const toast = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock('../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../components/primitives/Toast.js')>()),
  pushToast: toast.pushToast,
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const v = (id: string, receivedAt = 1): PendingDbWriteView => ({
  id, dataSourceName: 'Prod DB', target: 'app (h/app)', statement: 'DELETE FROM t', requestedBy: 'worker', receivedAt,
});

let container: HTMLDivElement; let root: Root;
const box = {} as { cur: ReturnType<typeof useDbWriteApprovals> };
function Host() {
  const r = useDbWriteApprovals();
  useEffect(() => { box.cur = r; });
  return null;
}
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };

let listed: PendingDbWriteView[];
let listener: ((hint?: DbWriteChangedHint) => void) | null;
const bridge = {
  list: vi.fn(async () => listed),
  approve: vi.fn(async () => ({ ok: true as const })),
  deny: vi.fn(async () => {}),
  onChanged: vi.fn((cb: (hint?: DbWriteChangedHint) => void) => { listener = cb; return () => { listener = null; }; }),
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  listed = []; listener = null; toast.pushToast.mockReset();
  for (const f of Object.values(bridge)) f.mockClear();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  delete (window as { electronDbWrite?: unknown }).electronDbWrite;
});
const mount = async () => { await act(async () => { root.render(createElement(Host)); }); await flush(); };

describe('useDbWriteApprovals', () => {
  it('refreshes on the changed hint', async () => {
    window.electronDbWrite = bridge;
    listed = [v('a')];
    await mount();
    expect(box.cur.pending.map((p) => p.id)).toEqual(['a']);
    listed = [v('a'), v('b', 2)];
    await act(async () => { listener!(); });
    await flush();
    expect(box.cur.pending.map((p) => p.id)).toEqual(['a', 'b']);
    act(() => root.unmount());
    expect(listener).toBeNull();
    root = createRoot(container);
  });

  it('approve and deny go to the bridge', async () => {
    window.electronDbWrite = bridge;
    await mount();
    expect(await box.cur.approve('a')).toEqual({ ok: true });
    expect(bridge.approve).toHaveBeenCalledWith('a');
    await box.cur.deny('a');
    expect(bridge.deny).toHaveBeenCalledWith('a');
  });

  it('a throwing approve resolves to an error instead of rejecting', async () => {
    window.electronDbWrite = { ...bridge, approve: vi.fn(async () => { throw new Error('ipc gone'); }) };
    await mount();
    expect(await box.cur.approve('a')).toEqual({ ok: false, error: 'ipc gone' });
  });

  it('an expiry hint toasts who asked; a plain hint does not', async () => {
    window.electronDbWrite = bridge;
    await mount();
    await act(async () => { listener!(); });
    expect(toast.pushToast).not.toHaveBeenCalled();
    await act(async () => { listener!({ expired: { id: 'a', requestedBy: 'worker' } }); });
    expect(toast.pushToast).toHaveBeenCalledWith('Database write request from worker expired.', 'warn');
  });

  it('no bridge → empty and approve returns Unavailable', async () => {
    await mount();
    expect(box.cur.pending).toEqual([]);
    expect(await box.cur.approve('a')).toEqual({ ok: false, error: 'Unavailable' });
    await expect(box.cur.deny('a')).resolves.toBeUndefined();
  });
});
