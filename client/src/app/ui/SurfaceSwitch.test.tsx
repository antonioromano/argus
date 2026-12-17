import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SurfaceSwitch } from './SurfaceSwitch.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const seg = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const hover = (el: Element) => {
  act(() => { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
  act(() => { vi.advanceTimersByTime(1500); });
};
const bubble = () => document.body.querySelector('[role="tooltip"]')?.textContent ?? '';

describe('SurfaceSwitch', () => {
  it('renders Sessions and Database with the tab count; aria-pressed follows the surface', () => {
    act(() => root.render(<SurfaceSwitch surface="database" tabCount={2} onSessions={() => {}} onDatabase={() => {}} />));
    expect(seg('surface-sessions').textContent).toBe('Sessions');
    expect(seg('surface-database').textContent).toBe('Database2');
    expect(seg('surface-sessions').getAttribute('aria-pressed')).toBe('false');
    expect(seg('surface-database').getAttribute('aria-pressed')).toBe('true');
    act(() => root.render(<SurfaceSwitch surface="sessions" tabCount={2} onSessions={() => {}} onDatabase={() => {}} />));
    expect(seg('surface-sessions').getAttribute('aria-pressed')).toBe('true');
    expect(seg('surface-database').getAttribute('aria-pressed')).toBe('false');
  });

  it('each segment calls its own handler', () => {
    const sessions = vi.fn(), database = vi.fn();
    act(() => root.render(<SurfaceSwitch surface="sessions" tabCount={1} onSessions={sessions} onDatabase={database} />));
    click(seg('surface-database'));
    click(seg('surface-sessions'));
    expect([sessions.mock.calls.length, database.mock.calls.length]).toEqual([1, 1]);
  });

  it('with no tabs Database is disabled and says why', () => {
    const database = vi.fn();
    act(() => root.render(<SurfaceSwitch surface="sessions" tabCount={0} onSessions={() => {}} onDatabase={database} />));
    const db = seg('surface-database');
    expect(db.disabled).toBe(true);
    expect(db.textContent).toBe('Database');
    click(db);
    expect(database).not.toHaveBeenCalled();
    // A disabled button gets no pointer events; the tip hangs on its wrapper.
    hover(db.parentElement!);
    expect(bubble()).toContain('Open a table or console first');
  });
});
