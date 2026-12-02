import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ViewControl } from './ViewControl.js';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

const seg = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

describe('ViewControl', () => {
  it('labels each segment and marks the visible ones as pressed', () => {
    act(() => root.render(
      <ViewControl
        sidebarShown
        onToggleSidebar={() => {}}
        minimized={{ count: 3, shown: false, onToggle: () => {} }}
      />,
    ));
    expect(seg('toggle-sidebar')!.textContent).toBe('Sidebar');
    expect(seg('toggle-minimized-row')!.textContent).toBe('Minimized3');
    expect(seg('toggle-sidebar')!.getAttribute('aria-pressed')).toBe('true');
    expect(seg('toggle-minimized-row')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('each segment calls its own toggle', () => {
    const sidebar = vi.fn(), row = vi.fn();
    act(() => root.render(
      <ViewControl
        sidebarShown={false}
        onToggleSidebar={sidebar}
        minimized={{ count: 0, shown: true, onToggle: row }}
      />,
    ));
    click(seg('toggle-sidebar')!);
    click(seg('toggle-minimized-row')!);
    expect([sidebar.mock.calls.length, row.mock.calls.length]).toEqual([1, 1]);
  });

  it('omits the Minimized segment outside Mosaic', () => {
    act(() => root.render(<ViewControl sidebarShown onToggleSidebar={() => {}} />));
    expect(seg('toggle-minimized-row')).toBeNull();
  });
});
