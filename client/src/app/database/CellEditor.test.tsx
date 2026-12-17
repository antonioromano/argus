import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CellEditor } from './CellEditor.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const focus = vi.hoisted(() => ({ focused: vi.fn(), blurred: vi.fn() }));
vi.mock('../../utils/editorFocusReporting.js', () => ({ noteEditorFocused: focus.focused, noteEditorBlurred: focus.blurred }));

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
  focus.focused.mockClear(); focus.blurred.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); globalThis.IS_REACT_ACT_ENVIRONMENT = undefined; });

function render(initial: string | null, onCommit = vi.fn(), onCancel = vi.fn(), onParentKey = vi.fn()) {
  act(() => root.render(
    <div onKeyDown={onParentKey}>
      <CellEditor initial={initial} label="Edit a" onCommit={onCommit} onCancel={onCancel} />
    </div>,
  ));
  return { onCommit, onCancel, onParentKey };
}
const input = () => container.querySelector<HTMLInputElement>('input.argus-db-cell-editor')!;
const key = (k: string, over: KeyboardEventInit = {}) => {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over });
  act(() => { input().dispatchEvent(ev); });
  return ev;
};
/** Types into the controlled input the way React sees it. */
function type(text: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { set.call(input(), text); input().dispatchEvent(new Event('input', { bubbles: true })); });
}

describe('CellEditor', () => {
  it('opens focused with the text selected and reports the focus like Monaco', () => {
    render('hello');
    expect(input().value).toBe('hello');
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(5);
    expect(input().getAttribute('aria-label')).toBe('Edit a');
    expect(focus.focused).toHaveBeenCalledTimes(1);
  });

  it('Enter commits and moves down; keys never reach the grid', () => {
    const { onCommit, onParentKey } = render('x');
    type('y');
    key('Enter');
    expect(onCommit).toHaveBeenCalledWith('y', 'down');
    expect(onParentKey).not.toHaveBeenCalled();
  });

  it('Tab commits and moves right (the browser’s focus move is cancelled)', () => {
    const { onCommit } = render('x');
    const ev = key('Tab');
    expect(ev.defaultPrevented).toBe(true);
    expect(onCommit).toHaveBeenCalledWith('x', 'right');
  });

  it('Escape cancels without committing', () => {
    const { onCommit, onCancel } = render('x');
    type('changed');
    key('Escape');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('a NULL value opens empty, and committing the empty text sends the empty string, not NULL', () => {
    const { onCommit } = render(null);
    expect(input().value).toBe('');
    key('Enter');
    expect(onCommit).toHaveBeenCalledWith('', 'down');
  });

  it('blur commits a typed value in place; blur with nothing typed cancels', () => {
    const typed = render('a');
    type('b');
    act(() => { input().blur(); });
    expect(typed.onCommit).toHaveBeenCalledWith('b', 'none');
    expect(focus.blurred).toHaveBeenCalled();
    const untouched = render(null, vi.fn(), vi.fn());
    act(() => root.render(<div />));
    act(() => root.render(<CellEditor initial={null} label="Edit a" onCommit={untouched.onCommit} onCancel={untouched.onCancel} />));
    act(() => { input().blur(); });
    expect(untouched.onCommit).not.toHaveBeenCalled();
    expect(untouched.onCancel).toHaveBeenCalled();
  });

  it('commits once: Enter then the blur it causes do not commit twice', () => {
    const { onCommit, onCancel } = render('a');
    type('b');
    key('Enter');
    act(() => { input().blur(); });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('unmounting while focused reports the blur, so the menu accelerators come back', () => {
    render('a');
    focus.blurred.mockClear();
    act(() => root.render(<div />));
    expect(focus.blurred).toHaveBeenCalledTimes(1);
  });

  it('keys that end an IME composition neither commit nor cancel', () => {
    const { onCommit, onCancel } = render('x');
    type('かな');
    key('Enter', { isComposing: true });
    key('Escape', { keyCode: 229 });
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    key('Enter');
    expect(onCommit).toHaveBeenCalledWith('かな', 'down');
  });

  it('⌘S commits in place and lets the key reach the grid (which submits)', () => {
    const { onCommit, onParentKey } = render('x');
    type('y');
    const ev = key('s', { metaKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(onCommit).toHaveBeenCalledWith('y', 'none');
    expect(onParentKey).toHaveBeenCalledTimes(1);
  });
});
