import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MINROW_HIDDEN_KEY, useMinRowHidden } from './minRowState.js';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let container: HTMLDivElement;
let root: Root;
const seen: { current: [boolean, () => void] | null } = { current: null };

function Probe({ out }: { out: typeof seen }) {
  // eslint-disable-next-line react-hooks/immutability -- test probe hands the hook's value out
  out.current = useMinRowHidden();
  return null;
}

const api = () => seen.current!;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); root.render(<Probe out={seen} />); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

const fromOtherWindow = (value: '0' | '1') => act(() => {
  localStorage.setItem(MINROW_HIDDEN_KEY, value);
  window.dispatchEvent(new StorageEvent('storage', { key: MINROW_HIDDEN_KEY, newValue: value }));
});

describe('useMinRowHidden', () => {
  it('toggling stores the state for the other windows', () => {
    act(() => api()[1]());
    expect(api()[0]).toBe(true);
    expect(localStorage.getItem(MINROW_HIDDEN_KEY)).toBe('1');
  });

  it('follows a hide, then a show, made in another window', () => {
    fromOtherWindow('1');
    expect(api()[0]).toBe(true);
    fromOtherWindow('0');
    expect(api()[0]).toBe(false);
  });

  it('ignores other keys', () => {
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'something-else', newValue: '1' })); });
    expect(api()[0]).toBe(false);
  });
});
