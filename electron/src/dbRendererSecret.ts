/**
 * The per-launch Databases renderer secret (see server/src/middleware/dbRendererGate.ts).
 *
 * Main mints it once, hands it to the in-process server (`setDbRendererSecret`) and answers the
 * app window's preload over the sync IPC `db:renderer-secret`. It goes nowhere else: not
 * `process.env` (every session inherits it), not a window URL or query string, not
 * `additionalArguments`, not a log line. Pure (no electron import) so it is unit-tested directly.
 */
import { randomBytes } from 'node:crypto';
import type { IpcSenderLike } from './ipcGuards.js';

/** 32 random bytes as base64url: 43 characters. */
export function mintDbRendererSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** The secret for our own app window's main frame (`trusted(e)`), null for anything else. */
export function answerDbRendererSecret(
  e: IpcSenderLike,
  trusted: (e: IpcSenderLike) => boolean,
  secret: string,
): string | null {
  try {
    return trusted(e) ? secret : null;
  } catch {
    return null;
  }
}
