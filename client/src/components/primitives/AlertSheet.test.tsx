import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AlertSheet } from './AlertSheet.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const buttons = () => [...container.querySelectorAll('button')];
const texts = () => buttons().map((b) => b.textContent?.trim());
const render = (p: { confirmLoading?: boolean; altLoading?: boolean }) => act(() => root.render(
  <AlertSheet
    isOpen title="Close?" message="m" confirmLabel="Commit and close" confirmDestructive
    onConfirm={vi.fn()} onCancel={vi.fn()} altAction={{ label: 'Roll back and close', onClick: vi.fn() }} {...p}
  />,
));

describe('AlertSheet loading', () => {
  it('confirmLoading: the confirm button reads Working…, every button waits', () => {
    render({ confirmLoading: true });
    expect(texts()).toEqual(['Cancel', 'Roll back and close', 'Working…']);
    expect(buttons().every((b) => b.disabled)).toBe(true);
    expect(buttons()[2].getAttribute('aria-busy')).toBe('true');
    expect(buttons()[1].hasAttribute('aria-busy')).toBe(false);
  });

  it('altLoading: the alt button reads Working…, the confirm button keeps its label, every button waits', () => {
    render({ altLoading: true });
    expect(texts()).toEqual(['Cancel', 'Working…', 'Commit and close']);
    expect(buttons().every((b) => b.disabled)).toBe(true);
    expect(buttons()[1].getAttribute('aria-busy')).toBe('true');
    expect(buttons()[2].getAttribute('aria-busy')).toBe('false');
  });

  it('neither: labels as given, nothing disabled', () => {
    render({});
    expect(texts()).toEqual(['Cancel', 'Roll back and close', 'Commit and close']);
    expect(buttons().some((b) => b.disabled)).toBe(false);
    expect(buttons()[1].hasAttribute('aria-busy')).toBe(false);
  });
});

describe('AlertSheet layout', () => {
  const panel = () => container.querySelector<HTMLElement>('[role="alertdialog"]')!;

  it('L2: action labels never wrap, and a sheet with an alt action is wider', () => {
    act(() => root.render(<AlertSheet isOpen title="t" message="m" confirmLabel="OK" onConfirm={vi.fn()} onCancel={vi.fn()} />));
    const plain = parseFloat(panel().style.width);
    render({});
    for (const b of buttons()) {
      expect(b.style.whiteSpace).toBe('nowrap');
      expect(b.style.minWidth).toBe('max-content');
    }
    expect(parseFloat(panel().style.width)).toBeGreaterThan(plain);
  });

  it('acknowledgeOnly: one OK button that answers onCancel', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    act(() => root.render(<AlertSheet isOpen acknowledgeOnly title="t" message="m" confirmLabel="unused" onConfirm={onConfirm} onCancel={onCancel} />));
    expect(texts()).toEqual(['OK']);
    act(() => buttons()[0].click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
