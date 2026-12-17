import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView } from '@argus/shared';
import { useDataSources } from './useDataSources.js';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
}));
vi.mock('../services/api.js', () => ({
  api: {
    listDataSources: mocks.list, createDataSource: mocks.create,
    updateDataSource: mocks.update, deleteDataSource: mocks.remove,
  },
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const view = (id: string, name = id): DataSourceView => ({
  id, name, engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'none', readOnly: false,
  hasPassword: false, hasSshPassphrase: false,
});

/** Minimal socket: records listeners so a test can fire server events. */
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

const box = {} as { cur: ReturnType<typeof useDataSources> };
const cur = () => box.cur;
/** Every committed render, to catch a one-commit flash. */
let commits: Array<{ loading: boolean; ids: string[] }> = [];
function Probe({ enabled }: { enabled: boolean }) {
  const v = useDataSources(enabled, socket as never);
  useEffect(() => { box.cur = v; commits.push({ loading: v.loading, ids: v.dataSources.map((d) => d.id) }); });
  return null;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  socket = fakeSocket();
  mocks.list.mockReset().mockResolvedValue([view('a')]);
  mocks.create.mockReset(); mocks.update.mockReset(); mocks.remove.mockReset();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const mount = async (enabled: boolean) => { await act(async () => { root.render(createElement(Probe, { enabled })); }); };

describe('useDataSources', () => {
  it('fetches nothing and is empty while disabled', async () => {
    await mount(false);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(cur().dataSources).toEqual([]);
    expect(cur().loading).toBe(false);
  });

  it('loads when enabled', async () => {
    await mount(true);
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a']);
    expect(cur().loading).toBe(false);
    expect(cur().error).toBeNull();
  });

  it('create appends the saved view', async () => {
    mocks.create.mockResolvedValue(view('b'));
    await mount(true);
    await act(async () => { await cur().create({} as never); });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a', 'b']);
  });

  it('update replaces the entry in place', async () => {
    mocks.update.mockResolvedValue(view('a', 'renamed'));
    await mount(true);
    await act(async () => { await cur().update('a', {} as never); });
    expect(cur().dataSources[0].name).toBe('renamed');
  });

  it('remove drops it', async () => {
    mocks.remove.mockResolvedValue(undefined);
    await mount(true);
    await act(async () => { await cur().remove('a'); });
    expect(cur().dataSources).toEqual([]);
  });

  it('a failed load exposes the error and an empty list', async () => {
    const boom = new Error('nope');
    mocks.list.mockRejectedValue(boom);
    await mount(true);
    expect(cur().error).toBe(boom);
    expect(cur().dataSources).toEqual([]);
    expect(cur().loading).toBe(false);
  });

  it('a failed create rejects and leaves the list alone', async () => {
    mocks.create.mockRejectedValue(new Error('bad'));
    await mount(true);
    await act(async () => { await expect(cur().create({} as never)).rejects.toThrow('bad'); });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a']);
  });

  it('reload refetches and clears a prior error', async () => {
    mocks.list.mockRejectedValueOnce(new Error('x'));
    await mount(true);
    expect(cur().error).not.toBeNull();
    await act(async () => { await cur().reload(); });
    expect(cur().error).toBeNull();
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a']);
  });

  it('flag off: reload is a no-op, nothing listens, no error, no loop', async () => {
    await mount(false);
    await act(async () => { await cur().reload(); });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(socket.count('db:changed')).toBe(0);
    expect(cur().error).toBeNull();
    expect(cur().loading).toBe(false);
  });

  it('an older reload resolving after a newer one does not overwrite it', async () => {
    await mount(true);
    const older = deferred<DataSourceView[]>();
    const newer = deferred<DataSourceView[]>();
    mocks.list.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    let p1!: Promise<void>; let p2!: Promise<void>;
    await act(async () => { p1 = cur().reload(); p2 = cur().reload(); });
    await act(async () => { newer.resolve([view('new')]); await p2; });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['new']);
    expect(cur().loading).toBe(false);
    await act(async () => { older.resolve([view('old')]); await p1; });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['new']);
    expect(cur().loading).toBe(false);
  });

  it('a load in flight when the flag goes off is dropped', async () => {
    await mount(true);
    const late = deferred<DataSourceView[]>();
    mocks.list.mockReturnValueOnce(late.promise);
    let p!: Promise<void>;
    await act(async () => { p = cur().reload(); });
    await mount(false);
    mocks.list.mockResolvedValue([view('fresh')]);
    const fresh = deferred<DataSourceView[]>();
    mocks.list.mockReturnValueOnce(fresh.promise);
    await mount(true);
    await act(async () => { late.resolve([view('stale')]); await p; });
    expect(cur().dataSources.map((d) => d.id)).not.toContain('stale');
    expect(cur().loading).toBe(true);
    await act(async () => { fresh.resolve([view('fresh')]); });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['fresh']);
  });

  it('off then on reports loading until the new load settles (no stale list)', async () => {
    await mount(true);
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a']);
    await mount(false);
    const next = deferred<DataSourceView[]>();
    mocks.list.mockReturnValueOnce(next.promise);
    commits = [];
    await mount(true);
    // No commit shows the old list, or anything as loaded, before the new load lands.
    expect(commits.length).toBeGreaterThan(0);
    for (const c of commits) expect(c).toEqual({ loading: true, ids: [] });
    await act(async () => { next.resolve([view('b')]); });
    expect(cur().loading).toBe(false);
    expect(cur().dataSources.map((d) => d.id)).toEqual(['b']);
  });

  it('reloads on db:changed while enabled; stops listening when off', async () => {
    await mount(true);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    mocks.list.mockResolvedValue([view('a'), view('c')]);
    await act(async () => { socket.fire('db:changed'); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a', 'c']);
    await mount(false);
    expect(socket.count('db:changed')).toBe(0);
    socket.fire('db:changed');
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('a failed reload keeps the last good list and sets the error', async () => {
    await mount(true);
    const boom = new Error('blip');
    mocks.list.mockRejectedValueOnce(boom);
    await act(async () => { socket.fire('db:changed'); });
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a']);
    expect(cur().error).toBe(boom);
    expect(cur().loading).toBe(false);
    await act(async () => { await cur().reload(); });
    expect(cur().error).toBeNull();
  });

  it('db:changed bursts during an in-flight load coalesce into one trailing reload', async () => {
    const first = deferred<DataSourceView[]>();
    mocks.list.mockReturnValueOnce(first.promise);
    await mount(true);
    mocks.list.mockResolvedValue([view('a'), view('z')]);
    await act(async () => { socket.fire('db:changed'); socket.fire('db:changed'); socket.fire('db:changed'); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve([view('a')]); });
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(cur().dataSources.map((d) => d.id)).toEqual(['a', 'z']);
    expect(cur().loading).toBe(false);
  });
});
