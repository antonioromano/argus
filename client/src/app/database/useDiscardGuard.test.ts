import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, Fragment, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CLOSE_TAB_MESSAGE, useDiscardGuard } from './useDiscardGuard.js';

const mocks = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock('../../components/primitives/Toast.js', () => ({ pushToast: mocks.pushToast }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let n = 0;
let saving = false;
const box = {} as { cur: ReturnType<typeof useDiscardGuard> };
function Host() {
  const g = useDiscardGuard(() => n, () => saving);
  useEffect(() => { box.cur = g; });
  return createElement(Fragment, null, g.sheet);
}

let container: HTMLDivElement; let root: Root;
const dialog = () => document.querySelector('[role="alertdialog"]');
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  n = 0;
  saving = false;
  mocks.pushToast.mockReset();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
  act(() => root.render(createElement(Host)));
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('useDiscardGuard', () => {
  it('runs the action at once when nothing is pending', () => {
    const action = vi.fn();
    act(() => box.cur.guard(action));
    expect(action).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('asks first, with the count; Discard changes runs the action', () => {
    n = 3;
    const action = vi.fn();
    act(() => box.cur.guard(action));
    expect(action).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('Discard 3 changes?');
    expect(dialog()!.textContent).toContain('The rows will be replaced, so these changes will be lost.');
    act(() => button('Discard changes')!.click());
    expect(action).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('Cancel runs nothing (and its onCancel); the focus starts on Cancel', async () => {
    n = 1;
    const action = vi.fn();
    const onCancel = vi.fn();
    act(() => box.cur.guard(action, { onCancel }));
    expect(dialog()!.textContent).toContain('Discard 1 change?');
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(undefined))); });
    expect(document.activeElement).toBe(button('Cancel'));
    act(() => button('Cancel')!.click());
    expect(action).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('a count and message given with the call win over the hook’s', () => {
    const action = vi.fn();
    act(() => box.cur.guard(action, { count: () => 2, message: CLOSE_TAB_MESSAGE }));
    expect(dialog()!.textContent).toContain('Discard 2 changes?');
    expect(dialog()!.textContent).toContain('Closing the tab loses these changes.');
  });

  it('a second question replaces the first, which counts as cancelled', () => {
    n = 1;
    const first = vi.fn();
    const firstCancel = vi.fn();
    const second = vi.fn();
    act(() => box.cur.guard(first, { onCancel: firstCancel }));
    act(() => box.cur.guard(second));
    expect(firstCancel).toHaveBeenCalledTimes(1);
    act(() => button('Discard changes')!.click());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
  describe('a Submit in flight', () => {
    const SAVING = 'The changes are being saved. Edit again once that finishes.';

    it('refuses before asking, and says why', () => {
      n = 2;
      saving = true;
      const action = vi.fn();
      const onCancel = vi.fn();
      act(() => box.cur.guard(action, { onCancel }));
      expect(dialog()).toBeNull();
      expect(action).not.toHaveBeenCalled();
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(mocks.pushToast).toHaveBeenCalledWith(SAVING, 'warn');
    });

    it('one that started while the sheet was open refuses the Discard', () => {
      n = 1;
      const action = vi.fn();
      act(() => box.cur.guard(action));
      saving = true;
      act(() => button('Discard changes')!.click());
      expect(action).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      expect(mocks.pushToast).toHaveBeenCalledWith(SAVING, 'warn');
    });

    it('one that finished while the sheet was open (nothing pending now): Discard runs the action once', () => {
      n = 1;
      const action = vi.fn();
      act(() => box.cur.guard(action));
      n = 0;
      const discard = button('Discard changes')!;
      act(() => { discard.click(); discard.click(); });
      expect(action).toHaveBeenCalledTimes(1);
      expect(mocks.pushToast).not.toHaveBeenCalled();
    });
  });
});
