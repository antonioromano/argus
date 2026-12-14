import type { DataSource, TestConnectionResult, TestConnectionStep } from '@argus/shared';
import { withDeadline } from './deadline.js';
import { effectiveTlsMode, TLS_REFUSED_MESSAGE } from './tls.js';
import type { DbConnection, DbDriver } from './drivers/types.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const AUTH_CODES = new Set(['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR']);
/** mysql2 refusing to send the password without TLS (see buildMysqlConfig). */
const TLS_REFUSED_CODES = new Set(['PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED']);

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
  driver: DbDriver,
): Promise<TestConnectionResult> {
  const steps: TestConnectionStep[] = [];
  const t0 = Date.now();
  const timeoutMs = ds.options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  let conn: DbConnection;
  try {
    conn = await driver.connect({
      host: ds.host,
      port: ds.port,
      user: ds.user,
      password: secrets.password,
      database: ds.database,
      tls: effectiveTlsMode(ds),
      connectTimeoutMs: timeoutMs,
    });
  } catch (err) {
    const ms = Date.now() - t0;
    const code = (err as { code?: string })?.code ?? '';
    if (TLS_REFUSED_CODES.has(code)) {
      steps.push({ id: 'connect', ok: true, ms }, { id: 'login', ok: false, ms, error: TLS_REFUSED_MESSAGE });
      return { ok: false, steps };
    }
    const error = describe(err, secrets.password);
    if (AUTH_CODES.has(code)) {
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
      steps.push({ id: 'query', ok: false, ms: Date.now() - q0, error: describe(err, secrets.password) });
      return { ok: false, steps };
    }
    return { ok: true, steps, serverVersion: conn.serverVersion() };
  } finally {
    await withDeadline(conn.close(), 1000, 'close timed out').catch(() => {});
  }
}

function describe(err: unknown, password: string | null): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (password) msg = msg.split(password).join('***');
  return msg;
}
