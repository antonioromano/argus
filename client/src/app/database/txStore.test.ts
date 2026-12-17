import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { DbTxAck, DbTxState } from '@argus/shared';
import { DbTxRegistry, NO_TX, formatTxAge, txLostMessage, useTx } from './txStore.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const mocks = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));

function fakeSocket() {
  type Fn = (...args: unknown[]) => void;
  const handlers = new Map<string, Set<Fn>>();
  return {
    connected: true,
    emit: vi.fn(),
    listeners: (ev: string) => handlers.get(ev)?.size ?? 0,
    on: (ev: string, fn: Fn) => { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev)!.add(fn); },
    off: (ev: string, fn: Fn) => { handlers.get(ev)?.delete(fn); },
    fire: (ev: string, ...args: unknown[]) => { for (const fn of [...(handlers.get(ev) ?? [])]) fn(...args); },
  };
}
let socket = fakeSocket();
const make = (windowId = 'main') => new DbTxRegistry(socket as never, windowId);
const st = (seq: number, open = true, manual = true): DbTxState => ({ open, since: open ? 1000 : null, manual, seq });
/** The ack callback of the last emit. */
const lastAck = () => socket.emit.mock.calls.at(-1)![2] as (a: DbTxAck) => void;

beforeEach(() => {
  socket = fakeSocket();
  mocks.pushToast.mockReset();
});

describe('DbTxRegistry', () => {
  it('get of an unknown tab is NO_TX', () => {
    const r = make();
    expect(r.get('nope')).toBe(NO_TX);
    expect(NO_TX).toEqual({ open: false, since: null, manual: false, seq: 0 });
  });

  it('a stale workspace never overwrites a newer event', () => {
    const r = make();
    socket.fire('db:tx', { tabId: 't1', state: st(5) });
    expect(r.get('t1')).toEqual(st(5));
    r.seed({ t1: st(4, false) });
    expect(r.get('t1')).toEqual(st(5));
    r.seed({ t1: st(6, false) });
    expect(r.get('t1')).toEqual(st(6, false));
  });

  it('an older event never overwrites a newer state', () => {
    const r = make();
    r.seed({ t1: st(3) });
    socket.fire('db:tx', { tabId: 't1', state: st(2, false) });
    expect(r.get('t1')).toEqual(st(3));
  });

  it('subscribers fire on change only', () => {
    const r = make();
    const fn = vi.fn();
    const off = r.subscribe(fn);
    r.seed({ t1: st(1) });
    expect(fn).toHaveBeenCalledTimes(1);
    r.seed({ t1: st(1) });
    socket.fire('db:tx', { tabId: 't1', state: st(0) });
    expect(fn).toHaveBeenCalledTimes(1);
    socket.fire('db:tx', { tabId: 't1', state: st(2, false) });
    expect(fn).toHaveBeenCalledTimes(2);
    r.seed({});
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    socket.fire('db:tx', { tabId: 't1', state: st(3) });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('keeps the same state object until it changes', () => {
    const r = make();
    r.seed({ t1: st(1) });
    const a = r.get('t1');
    r.seed({ t1: st(1) });
    expect(r.get('t1')).toBe(a);
  });

  describe('the lost toast', () => {
    const lost = (windowId: string | null) => socket.fire('db:tx-lost', { tabId: 't1', dataSourceName: 'Shop prod', windowId });

    it('shows in the owner window', () => {
      make('w2');
      lost('w2');
      expect(mocks.pushToast).toHaveBeenCalledWith('The transaction on Shop prod was rolled back because the connection closed.', 'warn');
    });

    it('shows in the main window when the console has no owner', () => {
      make('main');
      lost(null);
      expect(mocks.pushToast).toHaveBeenCalledTimes(1);
      expect(mocks.pushToast).toHaveBeenCalledWith(txLostMessage('Shop prod'), 'warn');
    });

    it('a loss during a Commit is uncertain: it may have saved', () => {
      make('w2');
      socket.fire('db:tx-lost', { tabId: 't1', dataSourceName: 'Shop prod', windowId: 'w2', duringCommit: true });
      expect(mocks.pushToast).toHaveBeenCalledWith('The connection to Shop prod closed during Commit. Check whether the changes were saved.', 'warn');
    });

    it('shows nowhere else', () => {
      const w2 = make('w2');
      lost(null);
      lost('main');
      w2.dispose();
      make('main');
      lost('w2');
      expect(mocks.pushToast).not.toHaveBeenCalled();
    });
  });

  it('txLostMessage is the spec copy', () => {
    expect(txLostMessage('Shop')).toBe('The transaction on Shop was rolled back because the connection closed.');
    expect(txLostMessage('Shop', true)).toBe('The connection to Shop closed during Commit. Check whether the changes were saved.');
  });

  it('setMode emits db:tx-mode and applies an ok ack’s state by the seq rule', async () => {
    const r = make('w1');
    r.seed({ t1: st(4, false, false) });
    const p = r.setMode('t1', true);
    expect(socket.emit).toHaveBeenCalledWith('db:tx-mode', { tabId: 't1', windowId: 'w1', manual: true }, expect.any(Function));
    lastAck()({ ok: true, state: st(5, false, true) });
    await expect(p).resolves.toEqual({ ok: true, state: st(5, false, true) });
    expect(r.get('t1')).toEqual(st(5, false, true));

    // An event already past the ack's seq wins.
    const p2 = r.setMode('t1', false);
    socket.fire('db:tx', { tabId: 't1', state: st(7, false, false) });
    lastAck()({ ok: true, state: st(6, false, true) });
    await p2;
    expect(r.get('t1')).toEqual(st(7, false, false));
  });

  it('end emits db:tx-end with confirmed only when given, and passes a confirm ack through', async () => {
    const r = make('w1');
    r.seed({ t1: st(2) });
    const p = r.end('t1', 'commit');
    expect(socket.emit).toHaveBeenCalledWith('db:tx-end', { tabId: 't1', windowId: 'w1', action: 'commit' }, expect.any(Function));
    lastAck()({ ok: false, confirm: { target: 'Shop prod (h/shop)' } });
    await expect(p).resolves.toEqual({ ok: false, confirm: { target: 'Shop prod (h/shop)' } });
    expect(r.get('t1')).toEqual(st(2));

    const p2 = r.end('t1', 'commit', { confirmed: true });
    expect(socket.emit).toHaveBeenLastCalledWith('db:tx-end', { tabId: 't1', windowId: 'w1', action: 'commit', confirmed: true }, expect.any(Function));
    lastAck()({ ok: true, state: st(3, false) });
    await p2;
    expect(r.get('t1')).toEqual(st(3, false));
  });

  it('end sends the since it answers about when given, null included', () => {
    const r = make('w1');
    void r.end('t1', 'rollback', { since: 1234 });
    expect(socket.emit).toHaveBeenLastCalledWith('db:tx-end', { tabId: 't1', windowId: 'w1', action: 'rollback', since: 1234 }, expect.any(Function));
    void r.end('t1', 'commit', { confirmed: true, since: null });
    expect(socket.emit).toHaveBeenLastCalledWith('db:tx-end', { tabId: 't1', windowId: 'w1', action: 'commit', confirmed: true, since: null }, expect.any(Function));
  });

  it('answers { ok: false, error } at once while disconnected, and settles in-flight acks on disconnect', async () => {
    const r = make();
    socket.connected = false;
    await expect(r.end('t1', 'rollback')).resolves.toEqual({ ok: false, error: 'Not connected to Argus. Try again.' });
    expect(socket.emit).not.toHaveBeenCalled();

    socket.connected = true;
    const p = r.setMode('t1', true);
    socket.fire('disconnect');
    await expect(p).resolves.toEqual({ ok: false, error: 'Connection lost.' });
    lastAck()({ ok: true, state: st(9) });
    expect(r.get('t1')).toBe(NO_TX);
  });

  it('dispose removes the listeners and settles what is in flight', async () => {
    const r = make();
    expect(socket.listeners('db:tx')).toBe(1);
    expect(socket.listeners('db:tx-lost')).toBe(1);
    expect(socket.listeners('disconnect')).toBe(1);
    const p = r.end('t1', 'rollback');
    r.dispose();
    expect(socket.listeners('db:tx')).toBe(0);
    expect(socket.listeners('db:tx-lost')).toBe(0);
    expect(socket.listeners('disconnect')).toBe(0);
    await expect(p).resolves.toMatchObject({ ok: false });
    await expect(r.setMode('t1', true)).resolves.toMatchObject({ ok: false });
  });
});

describe('useTx', () => {
  it('reads the tab’s state live, and NO_TX without a registry', () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const seen: DbTxState[] = [];
    function Probe({ registry }: { registry: DbTxRegistry | null }) {
      const s = useTx(registry, 't1');
      useEffect(() => { seen.push(s); });
      return null;
    }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(Probe, { registry: null })));
    expect(seen.at(-1)).toBe(NO_TX);
    const r = make();
    act(() => root.render(createElement(Probe, { registry: r })));
    act(() => socket.fire('db:tx', { tabId: 't1', state: st(1) }));
    expect(seen.at(-1)).toEqual(st(1));
    const renders = seen.length;
    act(() => socket.fire('db:tx', { tabId: 't2', state: st(2) }));
    expect(seen).toHaveLength(renders);
    act(() => root.unmount());
  });
});

describe('formatTxAge', () => {
  it('reads m:ss under an hour and h:mm:ss after', () => {
    expect(formatTxAge(5000)).toBe('0:05');
    expect(formatTxAge(754000)).toBe('12:34');
    expect(formatTxAge(3723000)).toBe('1:02:03');
    expect(formatTxAge(0)).toBe('0:00');
    expect(formatTxAge(-500)).toBe('0:00');
    expect(formatTxAge(59999)).toBe('0:59');
  });
});
