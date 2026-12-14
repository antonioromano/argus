import type { DataSource, TestConnectionResult, TestConnectionStep } from '@argus/shared';
import { withDeadline } from './deadline.js';
import { connectOptionsFor, describeDbError, TLS_REFUSED_CODES } from './connectOptions.js';
import type { DbConnection, DbDriver } from './drivers/types.js';

const AUTH_CODES = new Set(['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR']);

/**
 * mysql2 folds TCP connect, handshake and authentication into one
 * `createConnection` promise, so the phases cannot be timed separately.
 * We split by error code instead: auth-denied errors mean the server was
 * reached (connect ok, login failed); anything else (ECONNREFUSED, ETIMEDOUT,
 * ENOTFOUND, handshake errors, unknown) is a connect failure. The `ms` of the
 * connect and login steps is the one combined measured span, not a per-phase split.
 */
export async function testConnection(
  ds: DataSource,
  secrets: { password: string | null },
  driver: Pick<DbDriver, 'connect'>,
): Promise<TestConnectionResult> {
  const steps: TestConnectionStep[] = [];
  const t0 = Date.now();
  const opts = connectOptionsFor(ds, secrets.password);
  const timeoutMs = opts.connectTimeoutMs;
  let conn: DbConnection;
  try {
    conn = await driver.connect(opts);
  } catch (err) {
    const ms = Date.now() - t0;
    const code = (err as { code?: string })?.code ?? '';
    const error = describeDbError(err, secrets.password);
    // The server was reached: auth denied, or it wants the password without TLS.
    if (AUTH_CODES.has(code) || TLS_REFUSED_CODES.has(code)) {
      steps.push({ id: 'connect', ok: true, ms }, { id: 'login', ok: false, ms, error });
    } else {
      steps.push({ id: 'connect', ok: false, ms, error });
    }
    return { ok: false, steps };
  }

  try {
    const connectMs = Date.now() - t0;
    steps.push({ id: 'connect', ok: true, ms: connectMs }, { id: 'login', ok: true, ms: connectMs });
    const q0 = Date.now();
    try {
      await withDeadline(conn.query('SELECT 1'), timeoutMs, `Query timed out after ${timeoutMs} ms`);
      steps.push({ id: 'query', ok: true, ms: Date.now() - q0 });
    } catch (err) {
      conn.destroy?.(); // a stalled server must not keep the socket (or close()) hanging
      steps.push({ id: 'query', ok: false, ms: Date.now() - q0, error: describeDbError(err, secrets.password) });
      return { ok: false, steps };
    }
    return { ok: true, steps, serverVersion: conn.serverVersion() };
  } finally {
    await withDeadline(conn.close(), 1000, 'close timed out').catch(() => {});
  }
}
