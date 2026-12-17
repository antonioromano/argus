import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useCopyPrefs, type CopyPrefsApi } from './useCopyPrefs.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const KEY = 'argus.dbCopy';
let container: HTMLDivElement; let root: Root;
let prefs: CopyPrefsApi;
const see = (p: CopyPrefsApi) => { prefs = p; };
function Probe({ onPrefs }: { onPrefs(p: CopyPrefsApi): void }) {
  const p = useCopyPrefs();
  useEffect(() => { onPrefs(p); });
  return null;
}
function mount() { act(() => root.render(createElement(Probe, { onPrefs: see }))); }

beforeEach(() => {
  localStorage.clear();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  localStorage.clear();
});

describe('useCopyPrefs', () => {
  it('defaults to TSV with headers', () => {
    mount();
    expect(prefs.format).toBe('tsv');
    expect(prefs.headers).toBe(true);
  });

  it('persists the format and the headers toggle', () => {
    mount();
    act(() => prefs.setFormat('markdown'));
    act(() => prefs.setHeaders(false));
    expect(prefs.format).toBe('markdown');
    expect(prefs.headers).toBe(false);
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ format: 'markdown', headers: false });
    // A fresh mount reads them back.
    act(() => root.unmount());
    act(() => { root = createRoot(container); });
    mount();
    expect(prefs.format).toBe('markdown');
    expect(prefs.headers).toBe(false);
  });

  it('ignores junk: invalid stored values fall back to the defaults', () => {
    localStorage.setItem(KEY, '{not json');
    mount();
    expect(prefs.format).toBe('tsv');
    expect(prefs.headers).toBe(true);
    act(() => root.unmount());
    localStorage.setItem(KEY, JSON.stringify({ format: 'xlsx', headers: 'yes' }));
    act(() => { root = createRoot(container); });
    mount();
    expect(prefs.format).toBe('tsv');
    expect(prefs.headers).toBe(true);
    act(() => root.unmount());
    localStorage.setItem(KEY, JSON.stringify({ format: 'csv', headers: 3 }));
    act(() => { root = createRoot(container); });
    mount();
    expect(prefs.format).toBe('csv');
    expect(prefs.headers).toBe(true);
  });
});
