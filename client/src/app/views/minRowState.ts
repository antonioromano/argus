import { useEffect, useState } from 'react';

/** localStorage key of the Mosaic minimized row's hidden state. */
export const MINROW_HIDDEN_KEY = 'argus-minrow-hidden';

function readHidden(): boolean {
  try { return localStorage.getItem(MINROW_HIDDEN_KEY) === '1'; } catch { return false; }
}

/**
 * Whether the minimized row is hidden, persisted like the sidebar's collapsed
 * state. Shared by every window: another window's toggle arrives as a
 * `storage` event (all windows share one origin) and this one follows it.
 */
export function useMinRowHidden(): [boolean, () => void] {
  const [hidden, setHidden] = useState(readHidden);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === MINROW_HIDDEN_KEY && e.newValue !== null) setHidden(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const toggle = () => setHidden((h) => {
    const next = !h;
    try { localStorage.setItem(MINROW_HIDDEN_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    return next;
  });
  return [hidden, toggle];
}
