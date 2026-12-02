import { useState } from 'react';

/** localStorage key of the Mosaic minimized row's hidden state. */
export const MINROW_HIDDEN_KEY = 'argus-minrow-hidden';

function readHidden(): boolean {
  try { return localStorage.getItem(MINROW_HIDDEN_KEY) === '1'; } catch { return false; }
}

/** Whether the minimized row is hidden, persisted like the sidebar's collapsed state. */
export function useMinRowHidden(): [boolean, () => void] {
  const [hidden, setHidden] = useState(readHidden);
  const toggle = () => setHidden((h) => {
    const next = !h;
    try { localStorage.setItem(MINROW_HIDDEN_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    return next;
  });
  return [hidden, toggle];
}
