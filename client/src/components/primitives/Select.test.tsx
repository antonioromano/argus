import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Select } from './Select.js';
import { chooseOption, selectOptionValues } from './selectTestUtils.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const OPTIONS = [
  { value: 'claude', label: 'Claude Code', hint: 'default' },
  { value: 'codex', label: 'Codex' },
  { value: 'gone', label: 'Gone', disabled: true },
  { value: 'gemini', label: 'Gemini' },
];

let container: HTMLDivElement;
let root: Root;
let onChange: ReturnType<typeof vi.fn<(value: string) => void>>;

function render(value = 'claude', extra: { disabled?: boolean } = {}) {
  act(() => root.render(<Select aria-label="Agent" value={value} options={OPTIONS} onChange={onChange} {...extra} />));
}
const field = () => container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
const list = () => document.getElementById(field().getAttribute('aria-controls') ?? '') as HTMLElement | null;
const key = (k: string) => act(() => { field().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
const active = () => document.getElementById(field().getAttribute('aria-activedescendant') ?? '')?.getAttribute('data-value');

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onChange = vi.fn<(value: string) => void>();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Select', () => {
  it('shows the current label on a combobox and lists every option, current one checked', () => {
    render('codex');
    expect(field().textContent).toBe('Codex');
    expect(field().getAttribute('aria-expanded')).toBe('false');
    expect(selectOptionValues(field())).toEqual(['claude', 'codex', 'gone', 'gemini']);
    act(() => field().click());
    const selected = list()!.querySelector('[aria-selected="true"]')!;
    expect(selected.getAttribute('data-value')).toBe('codex');
    expect(list()!.querySelector('[data-value="claude"]')!.textContent).toContain('default');
  });

  it('picks an option with the pointer and closes', () => {
    render();
    chooseOption(field(), 'gemini');
    expect(onChange).toHaveBeenCalledWith('gemini');
    expect(list()).toBeNull();
  });

  it('does not fire for the current value or a disabled option', () => {
    render();
    chooseOption(field(), 'claude');
    chooseOption(field(), 'gone');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('opens from the keyboard, skips disabled rows, picks with Enter', () => {
    render();
    key('ArrowDown');
    expect(field().getAttribute('aria-expanded')).toBe('true');
    expect(active()).toBe('claude');
    key('ArrowDown');
    expect(active()).toBe('codex');
    key('ArrowDown');
    expect(active()).toBe('gemini');
    key('Enter');
    expect(onChange).toHaveBeenCalledWith('gemini');
    expect(list()).toBeNull();
  });

  it('jumps by typed letters and closes on Escape without picking', () => {
    render();
    key('Enter');
    key('g');
    expect(active()).toBe('gemini');
    key('Escape');
    expect(list()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('closes on a press outside', () => {
    render();
    act(() => field().click());
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(list()).toBeNull();
  });

  it('a disabled field does not open', () => {
    render('claude', { disabled: true });
    act(() => field().click());
    key('ArrowDown');
    expect(list()).toBeNull();
  });
});
