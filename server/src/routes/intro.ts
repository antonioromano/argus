import { Router } from 'express';

/**
 * Which window shows the one-time What's new / Welcome sheet. Every window
 * wants to open it after an upgrade; the first one the user focuses claims it
 * here and the rest stay quiet. The claim lives in memory only, so it ends
 * with the app: a sheet left unfinished shows again at the next launch.
 *
 * A claim held by a window that has since closed is void, so the next window
 * the user focuses takes the sheet over. The same window asking again (a
 * reload) keeps it.
 */
export interface IntroClaimOptions {
  /** Whether a window with this id is still open (the window registry). */
  isWindowOpen: (windowId: string) => boolean;
}

export function createIntroRoutes({ isWindowOpen }: IntroClaimOptions): Router {
  const router = Router();
  let owner: string | null = null;

  router.post('/claim', (req, res) => {
    const windowId = (req.body ?? {}).windowId;
    if (typeof windowId !== 'string' || !windowId) {
      res.status(400).json({ error: 'windowId is required.' });
      return;
    }
    if (owner === null || owner === windowId || !isWindowOpen(owner)) owner = windowId;
    res.json({ granted: owner === windowId });
  });

  router.post('/release', (req, res) => {
    const windowId = (req.body ?? {}).windowId;
    if (typeof windowId === 'string' && owner === windowId) owner = null;
    res.json({ ok: true });
  });

  return router;
}
