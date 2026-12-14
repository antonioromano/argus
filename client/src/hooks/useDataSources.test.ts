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

const box = {} as { cur: ReturnType<typeof useDataSources> };
const cur = () => box.cur;
function Probe({ enabled }: { enabled: boolean }) {
  const v = useDataSources(enabled);
  useEffect(() => { box.cur = v; });
  return null;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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
});
