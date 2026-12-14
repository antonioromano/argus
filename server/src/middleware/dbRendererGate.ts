/**
 * Renderer-only gate for the beta Databases surface (`/api/databases*` and every `db:*` socket event).
 *
 * Why: with no password set, the local REST API and sockets accept any process on this Mac, and
 * every session gets `ARGUS_PORT`. Without this gate an agent running inside Argus could edit a
 * data source (turn off `readOnly`, change `color`), or send `db:run` / `POST /changes` with
 * `confirmed: true` and skip the prod confirmation. Electron main mints a per-launch secret, hands
 * it to this gate (`setDbRendererSecret`) and to the app window's preload over a sender-checked
 * sync IPC, and never puts it in `process.env`, a window URL, `additionalArguments` or a log line,
 * so no session can read it.
 *
 * The gate is an extra check after the exposure gate (`isExposedRequest`), never a replacement.
 *
 * Residuals (accepted):
 * - A local process can still edit `server/data/datasources.json` on disk, or script the UI.
 * - `dev:web` (plain node, no Electron) runs with the gate open: a developer-only surface.
 * - Starting Electron with `--remote-debugging-port` lets any local process read the secret
 *   (through the DevTools protocol, from the renderer).
 * - `dev:web` started from a shell inside an Argus session without `env -u ARGUS_DATA_DIR ...`
 *   inherits the app's data dir, so it runs an unguarded server on the real data sources.
 */
import { timingSafeEqual } from 'crypto';

/** Request header the Argus window sends on /api/databases* requests. */
export const DB_SECRET_HEADER = 'x-argus-db-secret';
export const RENDERER_ONLY = 'Databases only answer the Argus app window.';

/** Shortest secret `setSecret` accepts (main mints 43 base64url chars). */
const MIN_SECRET_LENGTH = 32;

export interface DbRendererGate {
  /** True when `presented` equals the per-launch secret (constant-time). With no secret set: false when
   *  embedded in Electron (fail closed until main hands it over), true in plain-node dev:web (documented residual). */
  allows(presented: unknown): boolean;
}

export function createDbRendererGate(opts: { embedded: boolean }): DbRendererGate & {
  /** Once per process; a second call, or a string under 32 chars, throws. Never logs, never touches process.env. */
  setSecret(secret: string): void;
} {
  let secret: Buffer | null = null;
  return {
    allows(presented: unknown): boolean {
      if (secret === null) return !opts.embedded;
      if (typeof presented !== 'string' || presented.length === 0) return false;
      const given = Buffer.from(presented, 'utf8');
      // timingSafeEqual throws on unequal lengths; the length itself is not the secret.
      if (given.length !== secret.length) return false;
      return timingSafeEqual(given, secret);
    },
    setSecret(value: string): void {
      if (secret !== null) throw new Error('The databases renderer secret is already set.');
      if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) {
        throw new Error('The databases renderer secret is too short.');
      }
      secret = Buffer.from(value, 'utf8');
    },
  };
}
