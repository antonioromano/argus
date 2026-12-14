import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { CONSOLE_TEXT_MAX_BYTES, utf8Bytes } from './sqlStatements.js';

/** Edits are saved this long after the last keystroke. */
export const CONSOLE_SAVE_DEBOUNCE_MS = 500;

/**
 * Databases beta: a console tab's text, loaded from and saved to the server
 * (`dbconsoles.json`), and whether this window owns the console.
 *
 * Saves are debounced and serialized (one PUT at a time, always the latest text). A pending save
 * is flushed at once on unmount and when the window loses focus, and sent with `keepalive` on
 * `pagehide` (reload, quit). Text over the server's cap is
 * never sent: `tooLong` says so instead (a 413 sets it too).
 *
 * Ownership is "last window wins" on the server. The console is `ownedElsewhere` once the owner
 * reported by the workspace becomes another window, or a save comes back 409. The hook never
 * claims by itself: `claim` (the console becoming visible, or "Show here") takes it. Edits this
 * window could not save (a 409 mid-typing, or still pending) are re-sent and win; otherwise it
 * reloads the text the other window saved.
 */
export function useConsoleText(tabId: string, windowId: string, owner: string | null | undefined): {
  text: string;
  loading: boolean;
  error: unknown;
  ownedElsewhere: boolean;
  tooLong: boolean;
  setText(t: string): void;
  claim(): Promise<void>;
  flush(): Promise<void>;
  reload(): void;
} {
  const [text, setTextState] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [tooLong, setTooLong] = useState(false);
  const [conflict, setConflict] = useState(false);
  // The owner as this window last learned it: from the workspace (only when that value
  // changes), or itself after a claim that the workspace has not reported yet.
  const [known, setKnown] = useState<{ prop: string | null | undefined; owner: string | null | undefined }>({ prop: owner, owner });
  if (known.prop !== owner) setKnown({ prop: owner, owner });
  const ownedElsewhere = conflict || (known.owner != null && known.owner !== windowId);

  const pending = useRef<string | null>(null);
  /** Edits a 409 refused (another window owned the console); re-sent when this window takes it back. */
  const rejected = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const loadSeq = useRef(0);
  const alive = useRef(true);
  /** The text on screen came from a load (or this window's own edits since). */
  const loaded = useRef(false);
  const elsewhere = useRef(ownedElsewhere);
  useEffect(() => { elsewhere.current = ownedElsewhere; }, [ownedElsewhere]);

  /** Fetches the text; the caller shows `loading` first (state is only set once it answers). */
  const load = useCallback((): Promise<void> => {
    const seq = ++loadSeq.current;
    const settle = (next: { text: string } | { error: unknown }) => {
      if (!alive.current || seq !== loadSeq.current) return;
      if ('error' in next) {
        setError(next.error);
      } else {
        setError(null);
        loaded.current = true;
        setTextState(next.text);
        setTooLong(utf8Bytes(next.text) > CONSOLE_TEXT_MAX_BYTES);
      }
      setLoading(false);
    };
    return api.getDbConsole(tabId).then(settle, (error: unknown) => settle({ error }));
  }, [tabId]);

  const reload = useCallback(() => {
    setLoading(true);
    void load();
  }, [load]);

  const save = useCallback((): Promise<void> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const next = pending.current;
    if (next === null) return chain.current;
    pending.current = null;
    chain.current = chain.current.then(async () => {
      try {
        await api.saveDbConsole(tabId, windowId, next);
      } catch (err) {
        if (!alive.current) return;
        if (err instanceof ApiError && err.status === 409) {
          // Another window took the console mid-typing: keep these edits for a take-over.
          rejected.current = next;
          setConflict(true);
        }
        else if (err instanceof ApiError && err.status === 413) setTooLong(true);
        else toastError(err, 'Couldn’t save the console');
      }
    });
    return chain.current;
  }, [tabId, windowId]);

  const setText = useCallback((t: string) => {
    setTextState(t);
    if (utf8Bytes(t) > CONSOLE_TEXT_MAX_BYTES) {
      // The server would refuse it (413): keep the last saved text there and say why.
      setTooLong(true);
      pending.current = null;
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      return;
    }
    setTooLong(false);
    pending.current = t;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void save(); }, CONSOLE_SAVE_DEBOUNCE_MS);
  }, [save]);

  /**
   * Takes the console. Never shows Loading on its own (that would unmount the editor and lose
   * its undo, cursor and scroll): only when the text must be fetched again, because it never
   * loaded or another window may have changed it.
   */
  const claim = useCallback(async () => {
    const stale = !loaded.current || elsewhere.current;
    try {
      await api.claimDbConsole(tabId, windowId);
    } catch (err) {
      if (alive.current) toastError(err, 'Couldn’t show the console here');
      return;
    }
    if (!alive.current) return;
    setConflict(false);
    setKnown((k) => ({ ...k, owner: windowId }));
    const mine = pending.current ?? rejected.current;
    rejected.current = null;
    if (mine === null) {
      if (stale) {
        setLoading(true);
        await load();
      }
      return;
    }
    // Edits this window never got to save win (last window wins): keep them on screen, send them,
    // and let no load still in flight replace them.
    loadSeq.current++;
    pending.current = mine;
    setTextState(mine);
    setLoading(false);
    await save();
  }, [tabId, windowId, load, save]);

  useEffect(() => {
    alive.current = true;
    void load();
    const onBlur = () => { void save(); };
    // Reload or quit: the page may be gone before a queued save starts, so send now with
    // keepalive (outside the queue: nothing after this runs anyway).
    const onPageHide = () => {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      const next = pending.current;
      if (next === null) return;
      pending.current = null;
      api.saveDbConsole(tabId, windowId, next, { keepalive: true }).catch(() => {});
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      void save();
      alive.current = false;
    };
  }, [load, save, tabId, windowId]);

  // Ownership went to another window: send what is pending (best effort) before the editor goes.
  useEffect(() => {
    if (ownedElsewhere) void save();
  }, [ownedElsewhere, save]);

  return { text, loading, error, ownedElsewhere, tooLong, setText, claim, flush: save, reload };
}
