import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionInfo } from '@argus/shared';
import { Mosaic } from './Mosaic.js';
import { SessionMenuProvider } from '../ui/SessionMenuProvider.js';

vi.mock('../ui/TerminalShell.js', () => ({ TerminalShell: () => null }));

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const socket = { on: () => {}, off: () => {}, emit: () => {} };
const mk = (id: string) => ({
  id, name: id, folderPath: `/tmp/${id}`, status: 'idle', agentType: 'claude', createdAt: 0, hasGitChanges: false,
}) as unknown as SessionInfo;

function render(minRowHidden: boolean) {
  const noop = () => {};
  const props = {
    sessions: [mk('a'), mk('b')], onReorder: noop, filter: '', socket, theme: 'dark',
    toggleMinimize: noop, restoreFromFilter: noop, restoreAll: noop, isMinimized: (id: string) => id === 'b',
    minRowHidden,
    isForeign: () => false, foreignLabel: () => '', onFocusForeign: noop, onOpenSession: noop,
    onTearOff: noop, onCreate: noop, onKill: noop, onRestart: noop,
  };
  act(() => root.render(
    <SessionMenuProvider
      actions={{ onOpen: vi.fn(), onKill: vi.fn(), onRestart: vi.fn(), onToggleMinimize: vi.fn(), onMarkDone: vi.fn(), canMarkDone: () => true }}
      onRename={vi.fn()}
    >
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal props */}
      <Mosaic {...(props as any)} />
    </SessionMenuProvider>,
  ));
}

const wrap = () => container.querySelector<HTMLElement>('.argus-mosaic-minwrap');

describe('Mosaic minimized row', () => {
  it('shows the chips while visible', () => {
    render(false);
    expect(wrap()!.hasAttribute('data-hidden')).toBe(false);
    expect(wrap()!.hasAttribute('inert')).toBe(false);
    expect(wrap()!.textContent).toContain('b');
  });

  it('stays mounted while hidden, so it can slide closed, but is inert', () => {
    render(false);
    render(true);
    expect(wrap()).not.toBeNull();
    expect(wrap()!.hasAttribute('data-hidden')).toBe(true);
    expect(wrap()!.hasAttribute('inert')).toBe(true);
  });
});
