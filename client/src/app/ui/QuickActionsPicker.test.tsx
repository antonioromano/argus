import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TileQuickAction } from '@argus/shared';
import { QuickActionsPicker } from './QuickActionsPicker.js';
import { moveAction, pinnedQuickActions } from '../../constants/tileActions.js';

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

function render(value: TileQuickAction[], onChange = vi.fn()) {
  act(() => root.render(<QuickActionsPicker value={value} onChange={onChange} />));
  return onChange;
}
const rows = () => [...container.querySelectorAll<HTMLElement>('.argus-qa-row')];
const sw = (id: string) => container.querySelector<HTMLButtonElement>(`[data-action="${id}"] [role="switch"]`)!;

describe('QuickActionsPicker', () => {
  it('lists pinned actions first, in order, then the rest under the menu divider', () => {
    render(['shell', 'diff']);
    expect(rows().map((r) => r.dataset.action)).toEqual(['shell', 'diff', 'files', 'clone', 'restart', 'done', 'apply']);
    expect(rows().slice(0, 2).every((r) => r.dataset.on === 'true')).toBe(true);
    expect(container.querySelector('.argus-qa-divider')?.textContent).toContain('In ⋯ menu only');
  });

  it('pins at the end and unpins in place', () => {
    const onChange = render(['diff']);
    act(() => sw('files').click());
    expect(onChange).toHaveBeenLastCalledWith(['diff', 'files']);
    act(() => sw('diff').click());
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('disables the remaining switches at four pinned', () => {
    const onChange = render(['diff', 'files', 'shell', 'clone']);
    expect(sw('restart').disabled).toBe(true);
    expect(sw('diff').disabled).toBe(false);
    act(() => sw('restart').click());
    expect(onChange).not.toHaveBeenCalled();
  });

  it('moves a pinned action with Alt+arrow on its grip', () => {
    const onChange = render(['diff', 'files', 'shell']);
    const grip = container.querySelector<HTMLButtonElement>('[data-action="shell"] .argus-qa-grip')!;
    act(() => { grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true })); });
    expect(onChange).toHaveBeenLastCalledWith(['diff', 'shell', 'files']);
  });

  it('has no grip on unpinned rows (only pinned ones reorder)', () => {
    render(['diff']);
    expect(container.querySelector('[data-action="files"] button.argus-qa-grip')).toBeNull();
    expect(container.querySelector('[data-action="files"]')!.getAttribute('draggable')).toBe('false');
  });
});

describe('pinnedQuickActions / moveAction', () => {
  it('defaults to diff, drops unknowns and repeats, caps at four', () => {
    expect(pinnedQuickActions(undefined)).toEqual(['diff']);
    expect(pinnedQuickActions([])).toEqual([]);
    expect(pinnedQuickActions(['diff', 'diff', 'nope' as TileQuickAction, 'files', 'shell', 'clone', 'restart']))
      .toEqual(['diff', 'files', 'shell', 'clone']);
  });

  it('moves within bounds and ignores out-of-range moves', () => {
    expect(moveAction(['diff', 'files', 'shell'], 2, 0)).toEqual(['shell', 'diff', 'files']);
    expect(moveAction(['diff', 'files'], 0, -1)).toEqual(['diff', 'files']);
  });
});

describe('QuickActionsPicker focus', () => {
  it('keeps keyboard focus on a switch after its row moves group', async () => {
    let value: TileQuickAction[] = ['diff'];
    const onChange = vi.fn((next: TileQuickAction[]) => { value = next; render(value, onChange); });
    render(value, onChange);
    sw('files').focus();
    act(() => sw('files').click());
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });
    expect(value).toEqual(['diff', 'files']);
    expect(document.activeElement).toBe(sw('files'));
  });
});

