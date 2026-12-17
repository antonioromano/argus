import { useCallback, useEffect, useRef } from 'react';
import { api } from '../../services/api.js';
import type { IntroFlow } from './intro.js';

interface Options {
  /** The intro this launch still owes the user (introToShow), or null. */
  pending: IntroFlow | null;
  windowId: string;
  /** Some overlay is already on screen in this window. */
  overlayOpen: boolean;
  /** The intro sheet is what's on screen in this window. */
  introOpen: boolean;
  /** The update check gave up: hold the intro until the next launch. */
  blocked: boolean;
  open: (flow: IntroFlow) => void;
  close: () => void;
}

/**
 * Opens the one-time What's new / Welcome sheet in exactly one window: the one
 * the user is in. A window asks only while it has focus; the first to ask
 * claims the sheet on the server and the others stay quiet. An app that
 * starts in the background waits for the first window the user switches to.
 *
 * Once another window finishes the sheet (config's introSeen catches up, so
 * `pending` clears), a copy this window opened by itself closes. A sheet the
 * user opened from the Help menu is left alone.
 */
export function useIntroAutoShow({ pending, windowId, overlayOpen, introOpen, blocked, open, close }: Options): void {
  // Opened (or given up) once per launch: a slow config write must not reopen it.
  const doneRef = useRef(false);
  // This window opened the sheet by itself (not from the Help menu).
  const autoRef = useRef(false);
  const askingRef = useRef(false);
  const latest = useRef({ pending, overlayOpen, open });
  useEffect(() => { latest.current = { pending, overlayOpen, open }; });

  useEffect(() => { if (blocked) doneRef.current = true; }, [blocked]);

  const tryClaim = useCallback(() => {
    const { pending: flow, overlayOpen: busy } = latest.current;
    if (!flow || busy || doneRef.current || askingRef.current || !document.hasFocus()) return;
    askingRef.current = true;
    api.claimIntro(windowId)
      .then((granted) => {
        const now = latest.current;
        if (!granted || !now.pending || now.overlayOpen || doneRef.current) return;
        doneRef.current = true;
        autoRef.current = true;
        now.open(now.pending);
      })
      .catch(console.error)
      .finally(() => { askingRef.current = false; });
  }, [windowId]);

  useEffect(() => { tryClaim(); }, [pending, overlayOpen, tryClaim]);
  useEffect(() => {
    window.addEventListener('focus', tryClaim);
    return () => window.removeEventListener('focus', tryClaim);
  }, [tryClaim]);

  useEffect(() => {
    if (!introOpen) { autoRef.current = false; return; }
    if (!pending && autoRef.current) {
      autoRef.current = false;
      close();
    }
  }, [pending, introOpen, close]);
}
