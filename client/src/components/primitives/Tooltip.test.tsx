import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Tooltip } from './Tooltip.js';
import { shortcutKeys } from '../../keyboard/combo.js';
import { IconButton } from './IconButton.js';
import { X } from 'lucide-react';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

describe('shortcutKeys', () => {
  it('splits a mac combo into one chip per modifier plus the key', () => {
    expect(shortcutKeys('⌘⇧D')).toEqual(['⌘', '⇧', 'D']);
    expect(shortcutKeys('⌥↑')).toEqual(['⌥', '↑']);
    expect(shortcutKeys('⌘↵')).toEqual(['⌘', '↵']);
  });
  it('splits a Ctrl+… combo on +', () => {
    expect(shortcutKeys('Ctrl+Shift+D')).toEqual(['Ctrl', 'Shift', 'D']);
  });
  it('keeps a lone key, a named key and a literal plus whole', () => {
    expect(shortcutKeys('W')).toEqual(['W']);
    expect(shortcutKeys('⌘Space')).toEqual(['⌘', 'Space']);
    expect(shortcutKeys('⌘+')).toEqual(['⌘', '+']);
  });
});

describe('Tooltip content', () => {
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
  const bubble = () => document.body.querySelector('[role="tooltip"]') as HTMLElement;
  const hover = (el: Element) => {
    act(() => { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(500); });
  };

  it('shows the shortcut as key chips beside the label, not in it', () => {
    act(() => root.render(<IconButton icon={X} label="Close session" shortcut="⌘W" />));
    const btn = container.querySelector('button')!;
    expect(btn.getAttribute('aria-label')).toBe('Close session');
    expect(btn.getAttribute('aria-keyshortcuts')).toBe('Meta+W');
    hover(btn);
    const kbds = Array.from(bubble().querySelectorAll('kbd')).map((k) => k.textContent);
    expect(kbds).toEqual(['⌘', 'W']);
    expect(bubble().classList.contains('argus-tip--keys')).toBe(true);
  });

  it('renders a detail line under the label', () => {
    act(() => root.render(
      <Tooltip content="Diff" detail="Uncommitted changes"><button>d</button></Tooltip>,
    ));
    hover(container.querySelector('button')!);
    expect(bubble().querySelector('.argus-tip-detail')?.textContent).toBe('Uncommitted changes');
    expect(bubble().querySelector('kbd')).toBeNull();
  });

  it('lets plain text wrap but keeps structured content on its own layout', () => {
    act(() => root.render(<Tooltip content="Plain"><button>p</button></Tooltip>));
    hover(container.querySelector('button')!);
    expect(bubble().classList.contains('argus-tip--text')).toBe(true);
    act(() => root.render(<Tooltip content={<div>rows</div>}><button>p</button></Tooltip>));
    expect(bubble().classList.contains('argus-tip--text')).toBe(false);
  });

  it('mounts no bubble until first shown, and describes the trigger in text', () => {
    act(() => root.render(<Tooltip content="Diff" detail="Uncommitted changes"><button>d</button></Tooltip>));
    expect(bubble()).toBeNull();
    expect(container.querySelector('button')!.getAttribute('aria-description')).toBe('Diff, Uncommitted changes');
  });

  it('does not repeat a hint that only says the aria-label', () => {
    act(() => root.render(<Tooltip content="Close"><button aria-label="Close">x</button></Tooltip>));
    expect(container.querySelector('button')!.getAttribute('aria-description')).toBeNull();
  });

  it('hides on press, even if hover and focus both started a timer', () => {
    act(() => root.render(<Tooltip content="Hint"><button>b</button></Tooltip>));
    const b = container.querySelector('button')!;
    act(() => { b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    act(() => { b.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
    act(() => { b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(bubble()?.style.opacity ?? '0').toBe('0');
  });

  it('keeps its trigger mounted when the hint comes and goes', () => {
    act(() => root.render(<Tooltip content=""><button>t</button></Tooltip>));
    const before = container.querySelector('button');
    act(() => root.render(<Tooltip content="Now a hint"><button>t</button></Tooltip>));
    expect(container.querySelector('button')).toBe(before);
    act(() => root.render(<Tooltip content={undefined}><button>t</button></Tooltip>));
    expect(container.querySelector('button')).toBe(before);
  });

  it('keeps a control mounted when it turns disabled (no wrapper swap)', () => {
    act(() => root.render(<Tooltip content="Send"><button>s</button></Tooltip>));
    const before = container.querySelector('button');
    act(() => root.render(<Tooltip content="Send"><button disabled>s</button></Tooltip>));
    expect(container.querySelector('button')).toBe(before);
  });
});

describe('shortcut helpers', () => {
  it('reads a literal plus key', async () => {
    const { shortcutKeys, ariaShortcut } = await import('../../keyboard/combo.js');
    expect(shortcutKeys('Ctrl++')).toEqual(['Ctrl', '+']);
    expect(ariaShortcut('⌘⇧D')).toBe('Meta+Shift+D');
    expect(ariaShortcut('Ctrl+Shift+D')).toBe('Control+Shift+D');
  });
});
