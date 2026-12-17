import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_CONFIG, type AppConfig } from '@argus/shared';
import { KeyboardPane } from './KeyboardPane.js';
import { SETTINGS_BY_ID, isSettingVisible } from '../catalog.js';
import { searchSettings } from '../search.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const render = (config: Partial<AppConfig>) =>
  act(() => { root.render(<KeyboardPane config={{ ...DEFAULT_CONFIG, ...config }} onSave={vi.fn() as never} />); });

describe('KeyboardPane — beta-gated shortcuts', () => {
  it('lists ⌘⇧D only while the Databases beta is on', () => {
    render({ betaDatabase: false });
    expect(container.textContent).not.toContain('Switch between Sessions and Database');
    render({ betaDatabase: true });
    expect(container.textContent).toContain('Switch between Sessions and Database');
  });

  it('its catalog row is hidden, and not found by settings search, while off', () => {
    const s = SETTINGS_BY_ID['shortcut:toggle-database'];
    const on = { ...DEFAULT_CONFIG, betaDatabase: true };
    const off = { ...DEFAULT_CONFIG, betaDatabase: false };
    expect(isSettingVisible(s, off)).toBe(false);
    expect(isSettingVisible(s, on)).toBe(true);
    const hit = (c: AppConfig) => searchSettings('sessions and database', c).some((h) => h.setting.id === s.id);
    expect(hit(off)).toBe(false);
    expect(hit(on)).toBe(true);
  });
});
