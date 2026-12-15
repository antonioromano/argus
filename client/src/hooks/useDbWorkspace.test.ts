import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbTab, DbWorkspace } from '@argus/shared';
import { useDbWorkspace } from './useDbWorkspace.js';

const mocks = vi.hoisted(() => ({ workspace: vi.fn(), open: vi.fn(), close: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }));
vi.mock('../services/api.js', () => ({
  api: { getDbWorkspace: mocks.workspace, openDbTab: mocks.open, closeDbTab: mocks.close, connectDataSource: mocks.connect, disconnectDataSource: mocks.disconnect },
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

function fakeSocket() {
  const handlers = new Map<string, Set<() => void>>();
  return {
    on: (ev: string, fn: () => void) => { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev)!.add(fn); },
    off: (ev: string, fn: () => void) => { handlers.get(ev)?.delete(fn); },
    fire: (ev: string) => { for (const fn of [...(handlers.get(ev) ?? [])]) fn(); },
    count: (ev: string) => handlers.get(ev)?.size ?? 0,
  };
}
let socket = fakeSocket();

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const tab = (id: string, over: Partial<DbTab> = {}): DbTab => ({ id, dataSourceId: 'ds', kind: 'console', title: id, createdAt: 1, ...over });
const ws = (tabs: DbTab[], connections: DbWorkspace['connections'] = []): DbWorkspace => ({ tabs, connections, owners: {}, transactions: {} });

const box = {} as { cur: ReturnType<typeof useDbWorkspace> };
const cur = () => box.cur;
function Probe({ enabled }: { enabled: boolean }) {
  const v = useDbWorkspace(enabled, socket as never);
  useEffect(() => { box.cur = v; });
  return null;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  socket = fakeSocket();
  mocks.workspace.mockReset().mockResolvedValue(ws([tab('t1')], [{ dataSourceId: 'ds', serverVersion: '8.0' }]));
  mocks.open.mockReset(); mocks.close.mockReset(); mocks.connect.mockReset(); mocks.disconnect.mockReset();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const mount = async (enabled: boolean) => { await act(async () => { root.render(createElement(Probe, { enabled })); }); };

describe('useDbWorkspace', () => {
  it('disabled: no fetch, no socket listener, empty, reload is a no-op', async () => {
    await mount(false);
    await act(async () => { await cur().reload(); });
    expect(mocks.workspace).not.toHaveBeenCalled();
    expect(socket.count('db:changed')).toBe(0);
    expect(cur().tabs).toEqual([]);
    expect(cur().connections).toEqual([]);
    expect(cur().loading).toBe(false);
    expect(cur().error).toBeNull();
  });

  it('enabled: loads tabs and connections', async () => {
    await mount(true);
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1']);
    expect(cur().connections).toEqual([{ dataSourceId: 'ds', serverVersion: '8.0' }]);
    expect(cur().loading).toBe(false);
  });

  it('exposes the console owners, empty while disabled', async () => {
    await mount(false);
    expect(cur().owners).toEqual({});
    mocks.workspace.mockResolvedValue({ ...ws([tab('t1')]), owners: { t1: 'w2' } });
    await mount(true);
    expect(cur().owners).toEqual({ t1: 'w2' });
  });

  it('a failed load exposes the raw error', async () => {
    const boom = new Error('nope');
    mocks.workspace.mockRejectedValue(boom);
    await mount(true);
    expect(cur().error).toBe(boom);
    expect(cur().tabs).toEqual([]);
    expect(cur().loading).toBe(false);
  });

  it('reloads on db:changed and stops listening when disabled', async () => {
    await mount(true);
    mocks.workspace.mockResolvedValue(ws([tab('t1'), tab('t2')]));
    await act(async () => { socket.fire('db:changed'); });
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1', 't2']);
    await mount(false);
    expect(socket.count('db:changed')).toBe(0);
  });

  it('openTab adds the returned tab once even if it already existed', async () => {
    await mount(true);
    mocks.open.mockResolvedValue(tab('t1', { title: 'renamed' }));
    await act(async () => { await cur().openTab({ dataSourceId: 'ds', kind: 'console' }); });
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1']);
    expect(cur().tabs[0].title).toBe('renamed');
    mocks.open.mockResolvedValue(tab('t9'));
    let got: DbTab | undefined;
    await act(async () => { got = await cur().openTab({ dataSourceId: 'ds', kind: 'console' }); });
    expect(got?.id).toBe('t9');
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1', 't9']);
  });

  it('closeTab removes it; connect records the state once', async () => {
    await mount(true);
    mocks.close.mockResolvedValue(undefined);
    await act(async () => { await cur().closeTab('t1'); });
    expect(mocks.close).toHaveBeenCalledWith('t1');
    expect(cur().tabs).toEqual([]);
    mocks.connect.mockResolvedValue({ dataSourceId: 'ds', serverVersion: '8.4' });
    await act(async () => { await cur().connect('ds'); });
    mocks.connect.mockResolvedValue({ dataSourceId: 'other', serverVersion: '5.7' });
    await act(async () => { await cur().connect('other'); });
    expect(cur().connections).toEqual([{ dataSourceId: 'ds', serverVersion: '8.4' }, { dataSourceId: 'other', serverVersion: '5.7' }]);
  });

  it('disconnect drops the connection', async () => {
    await mount(true);
    mocks.disconnect.mockResolvedValue(undefined);
    await act(async () => { await cur().disconnect('ds'); });
    expect(mocks.disconnect).toHaveBeenCalledWith('ds');
    expect(cur().connections).toEqual([]);
  });

  it('a failed mutation rejects and leaves state alone', async () => {
    await mount(true);
    mocks.open.mockRejectedValue(new Error('bad'));
    await act(async () => { await expect(cur().openTab({ dataSourceId: 'ds', kind: 'console' })).rejects.toThrow('bad'); });
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1']);
  });

  it('a reload that resolves after a newer one is ignored', async () => {
    await mount(true);
    const older = deferred<DbWorkspace>();
    const newer = deferred<DbWorkspace>();
    mocks.workspace.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    let p1!: Promise<void>; let p2!: Promise<void>;
    await act(async () => { p1 = cur().reload(); p2 = cur().reload(); });
    expect(cur().loading).toBe(true);
    await act(async () => { newer.resolve(ws([tab('new')])); await p2; });
    expect(cur().tabs.map((t) => t.id)).toEqual(['new']);
    expect(cur().loading).toBe(false);
    await act(async () => { older.resolve(ws([tab('old')])); await p1; });
    expect(cur().tabs.map((t) => t.id)).toEqual(['new']);
  });

  it('off then on shows loading and no stale tabs until the new load lands', async () => {
    await mount(true);
    await mount(false);
    const next = deferred<DbWorkspace>();
    mocks.workspace.mockReturnValueOnce(next.promise);
    await mount(true);
    expect(cur().loading).toBe(true);
    expect(cur().tabs).toEqual([]);
    await act(async () => { next.resolve(ws([tab('t5')])); });
    expect(cur().tabs.map((t) => t.id)).toEqual(['t5']);
    expect(cur().loading).toBe(false);
  });

  it('a failed reload keeps the open tabs and sets the error', async () => {
    await mount(true);
    const boom = new Error('blip');
    mocks.workspace.mockRejectedValueOnce(boom);
    await act(async () => { socket.fire('db:changed'); });
    expect(cur().tabs.map((t) => t.id)).toEqual(['t1']);
    expect(cur().connections).toEqual([{ dataSourceId: 'ds', serverVersion: '8.0' }]);
    expect(cur().error).toBe(boom);
  });
});
