import { describe, it, expect } from 'vitest';
import { windowTitle } from './windowTitle.js';

describe('windowTitle', () => {
  it('is plain Argus with a single window', () => {
    expect(windowTitle({ waiting: 0, windowCount: 1, label: 'Window 1' })).toBe('Argus');
  });

  it('appends the window label when more than one window is open', () => {
    expect(windowTitle({ waiting: 0, windowCount: 2, label: 'Window 2' })).toBe('Argus — Window 2');
  });

  it('keeps the waiting count in front', () => {
    expect(windowTitle({ waiting: 3, windowCount: 1 })).toBe('(3) Argus');
    expect(windowTitle({ waiting: 3, windowCount: 2, label: 'Docs' })).toBe('(3) Argus — Docs');
  });

  it('falls back to plain Argus before the label is known', () => {
    expect(windowTitle({ waiting: 0, windowCount: 2 })).toBe('Argus');
  });
});
