import { createConnection, type ConnectionOptions } from 'mysql2/promise';
import { withDeadline } from '../deadline.js';
import { isLoopbackHost, mysqlSslOptions } from '../tls.js';
import type { DbConnectOptions, DbConnection, DbDriver } from './types.js';

/**
 * mysql2 connection options, built field by field so nothing else reaches it.
 * No cleartext password path without TLS: `mysql_clear_password` is never
 * registered (no `authPlugins`, `enableCleartextPlugin` false), and the
 * caching_sha2_password / sha256_password full-auth step may fetch the
 * server's RSA public key over a plain connection only for a loopback host
 * (local dev MySQL). mysql2 refuses both with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED /
 * MYSQL_CLEAR_PASSWORD_NOT_ENABLED; testConnection maps those to the login step.
 */
export function buildMysqlConfig(opts: DbConnectOptions): ConnectionOptions {
  return {
    host: opts.host,
    port: opts.port,
    user: opts.user,
    password: opts.password ?? undefined,
    database: opts.database,
    connectTimeout: opts.connectTimeoutMs,
    ssl: mysqlSslOptions(opts.tls, opts.host),
    enableCleartextPlugin: false,
    allowPublicKeyRetrieval: opts.tls === 'off' && isLoopbackHost(opts.host),
  };
}

export const mysqlDriver: DbDriver = {
  async connect(opts: DbConnectOptions): Promise<DbConnection> {
    const conn = await createConnection(buildMysqlConfig(opts));
    // A fatal socket error with no pending command would otherwise be an
    // uncaught 'error' event (this runs in Electron main). Swallow it; never log options.
    conn.on('error', () => {});
    // mysql2 exposes no public server-version accessor; ask the server once.
    let version = '';
    try {
      const [rows] = await withDeadline(conn.query('SELECT VERSION() AS v'), opts.connectTimeoutMs, 'Server did not answer in time');
      version = String((rows as Array<{ v?: unknown }>)[0]?.v ?? '');
    } catch (err) {
      conn.destroy();
      throw err;
    }
    return {
      async query(sql) {
        const [rows] = await conn.query(sql);
        return rows;
      },
      serverVersion: () => version,
      close: () => withDeadline(conn.end(), 1000, 'close timed out').catch(() => conn.destroy()),
      destroy: () => conn.destroy(),
    };
  },
};
