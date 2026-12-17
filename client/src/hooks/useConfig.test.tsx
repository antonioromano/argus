import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_CONFIG, type AppConfig } from '@argus/shared';

const mocks = vi.hoisted(() => ({ getConfig: vi.fn(), updateConfig: vi.fn() }));
vi.mock('../services/api.js', () => ({ api: { getConfig: mocks.getConfig, updateConfig: mocks.updateConfig } }));

import { useConfig } from './useConfig.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

function fakeSocket() {
  type Fn = () => void;
  const on = new Map<string, Set<Fn>>();
  const io = new Map<string, Set<Fn>>();
  const add = (m: Map<string, Set<Fn>>) => (ev: string, fn: Fn) => { if (!m.has(ev)) m.set(ev, new Set()); m.get(ev)!.add(fn); };
  const del = (m: Map<string, Set<Fn>>) => (ev: string, fn: Fn) => { m.get(ev)?.delete(fn); };
  return {
    on: add(on), off: del(on),
    io: { on: add(io), off: del(io) },
    fire: (ev: string) => { for (const fn of [...(on.get(ev) ?? [])]) fn(); },
    fireIo: (ev: string) => { for (const fn of [...(io.get(ev) ?? [])]) fn(); },
    count: (ev: string) => on.get(ev)?.size ?? 0,
  };
}

const cfg = (extra: Partial<AppConfig>): AppConfig => ({ ...structuredClone(DEFAULT_CONFIG), ...extra });
const box = {} as { cur: ReturnType<typeof useConfig> };
function Host({ socket }: { socket?: ReturnType<typeof fakeSocket> }) {
  const v = useConfig(socket as never);
  useEffect(() => { box.cur = v; });
  return null;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.getConfig.mockReset().mockResolvedValue(cfg({ betaDatabase: false }));
  mocks.updateConfig.mockReset();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };

describe('useConfig across windows', () => {
  it('re-reads config when another window saves (config:changed)', async () => {
    const socket = fakeSocket();
    await act(async () => { root.render(<Host socket={socket} />); });
    await flush();
    expect(box.cur.config?.betaDatabase).toBe(false);
    mocks.getConfig.mockResolvedValue(cfg({ betaDatabase: true }));
    act(() => socket.fire('config:changed'));
    await flush();
    expect(box.cur.config?.betaDatabase).toBe(true);
    // Not this window's edit: profiles must not write back because of it.
    expect(box.cur.localEditAt).toBe(0);
  });

  it('catches up after a reconnect, and stops listening on unmount', async () => {
    const socket = fakeSocket();
    await act(async () => { root.render(<Host socket={socket} />); });
    await flush();
    mocks.getConfig.mockResolvedValue(cfg({ mcpServerEnabled: true }));
    act(() => socket.fireIo('reconnect'));
    await flush();
    expect(box.cur.config?.mcpServerEnabled).toBe(true);
    act(() => root.unmount());
    expect(socket.count('config:changed')).toBe(0);
    act(() => { root = createRoot(container); });
  });

  it('a re-read that started before this window’s own save never overwrites it', async () => {
    const socket = fakeSocket();
    await act(async () => { root.render(<Host socket={socket} />); });
    await flush();
    let answerGet!: (c: AppConfig) => void;
    mocks.getConfig.mockReturnValue(new Promise<AppConfig>((r) => { answerGet = r; }));
    act(() => socket.fire('config:changed'));
    mocks.updateConfig.mockResolvedValue(cfg({ betaDatabase: true }));
    await act(async () => { await box.cur.updateConfig({ betaDatabase: true }); });
    await act(async () => { answerGet(cfg({ betaDatabase: false })); });
    await flush();
    expect(box.cur.config?.betaDatabase).toBe(true);
  });

  it('works without a socket (mobile reads once)', async () => {
    await act(async () => { root.render(<Host />); });
    await flush();
    expect(box.cur.config?.betaDatabase).toBe(false);
  });
});
