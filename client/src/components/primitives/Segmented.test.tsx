import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Segmented } from './Segmented.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const HINT = 'Commit or roll back the open transaction first.';

describe('Segmented', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const render = (disabled: boolean) => act(() => root.render(
    <Segmented
      label="Transaction mode"
      value="auto"
      options={[{ value: 'auto', label: 'Auto', title: disabled ? HINT : undefined }, { value: 'manual', label: 'Manual' }]}
      onChange={() => {}}
      disabled={disabled}
    />,
  ));
  const radio = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent === name)!;
  const bubble = () => document.body.querySelector('[role="tooltip"]');

  it('L1: hovering the wrapper of a disabled option shows its hint (Electron sends the disabled button no hover)', () => {
    render(true);
    const auto = radio('Auto');
    expect(auto.disabled).toBe(true);
    // The disabled button lets the pointer through to its wrapper, which owns the hover.
    expect(auto.style.pointerEvents).toBe('none');
    const wrapper = auto.parentElement!;
    expect(wrapper.getAttribute('role')).not.toBe('radiogroup');
    act(() => { wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(500); });
    expect(bubble()?.textContent).toBe(HINT);
    // The button keeps its accessible description.
    expect(auto.getAttribute('aria-description')).toBe(HINT);
  });

  it('the wrapper is always there: toggling disabled keeps the same button (focus is never lost)', () => {
    render(false);
    const before = radio('Auto');
    expect(before.style.pointerEvents).toBe('');
    render(true);
    expect(radio('Auto')).toBe(before);
    render(false);
    expect(radio('Auto')).toBe(before);
  });
});
