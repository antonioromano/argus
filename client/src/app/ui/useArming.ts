import { useEffect, useRef, useState } from 'react';

/** An approval card's primary action arms this long after it appears. Electron main refuses a
 *  DB write approve sooner too (electron/src/dbWriteGate.ts; check-dep-sync pins the pair). */
export const START_DELAY_MS = 1000;

/**
 * Click-jack guard for approval cards. The action arms START_DELAY_MS after the card appears, and
 * re-arms whenever the card moves (`index`) or the window regains focus, so a click aimed elsewhere
 * can't approve it. `armed` drives the render; `isArmed()` reads a ref that mirrors the completed
 * arming period, so a click landing before React re-renders still sees the truth.
 */
export function useArming(index: number): { armed: boolean; isArmed: () => boolean } {
  const [epoch, setEpoch] = useState(0);
  const [armedKey, setArmedKey] = useState('');
  const armedKeyRef = useRef('');
  const armKey = `${index}:${epoch}`;
  useEffect(() => {
    const t = setTimeout(() => { armedKeyRef.current = armKey; setArmedKey(armKey); }, START_DELAY_MS);
    return () => clearTimeout(t);
  }, [armKey]);
  useEffect(() => {
    const onFocus = () => { armedKeyRef.current = ''; setEpoch((n) => n + 1); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  return { armed: armedKey === armKey, isArmed: () => armedKeyRef.current === armKey };
}
