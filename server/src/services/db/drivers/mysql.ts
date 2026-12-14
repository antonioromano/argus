import type { EventEmitter } from 'node:events';
import { createConnection, createPool, type ConnectionOptions, type Pool, type PoolOptions } from 'mysql2/promise';
import { withDeadline } from '../deadline.js';
import { isLoopbackHost, mysqlSslOptions } from '../tls.js';
import type { DbConnectOptions, DbConnection, DbDriver, DbPool } from './types.js';

/** Per-query client timeout and per-session server cap for metadata queries. */
export const METADATA_TIMEOUT_MS = 30000;

/**
 * mysql2 connection options, built field by field so nothing else reaches it.
 * No cleartext password path without TLS: `mysql_clear_password` is never
 * registered (no `authPlugins`, `enableCleartextPlugin` false), and the
 * caching_sha2_password / sha256_password full-auth step may fetch the
 * server's RSA public key over a plain connection only for a loopback host
 * (local dev MySQL). mysql2 refuses both with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED /
 * MYSQL_CLEAR_PASSWORD_NOT_ENABLED; describeDbError maps those to the TLS message.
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
  openPool: (o) => openMysqlPool(o),
};

/** The callback-API connection the pool hands to its 'connection' event. */
interface CoreConnection {
  on(event: 'error', listener: (err: Error) => void): unknown;
  query(sql: string, cb: (err: unknown) => void): unknown;
}

/**
 * A two-connection pool for one data source. Resolves once one connection is
 * up and has answered `SELECT VERSION()` within the connect timeout; any
 * failure there ends the pool and rejects. `create` is injectable for tests.
 */
export async function openMysqlPool(
  opts: DbConnectOptions,
  create: (cfg: PoolOptions) => Pool = createPool,
): Promise<DbPool> {
  const pool = create({ ...buildMysqlConfig(opts), connectionLimit: 2 });
  const end = () => withDeadline(pool.end(), 1000, 'close timed out').catch(() => {});
  // Never an uncaught 'error' event (this runs in Electron main); never log options.
  (pool as unknown as EventEmitter).on('error', () => {});
  pool.on('connection', (c) => {
    const conn = c as unknown as CoreConnection;
    // PoolConnection only listens `once`; a second fatal error would be uncaught.
    conn.on('error', () => {});
    // Bounds metadata queries server-side too. MariaDB has no such variable: ignore the error.
    conn.query(`SET SESSION max_execution_time = ${METADATA_TIMEOUT_MS}`, () => {});
  });

  let version = '';
  try {
    const conn = await pool.getConnection();
    try {
      const [rows] = await withDeadline(conn.query('SELECT VERSION() AS v'), opts.connectTimeoutMs, 'Server did not answer in time');
      version = String((rows as Array<{ v?: unknown }>)[0]?.v ?? '');
      conn.release();
    } catch (err) {
      conn.destroy(); // a stalled server must not keep the socket (or end()) hanging
      throw err;
    }
  } catch (err) {
    await end();
    throw err;
  }

  return {
    async query<T>(sql: string, params: unknown[], timeoutMs: number): Promise<T[]> {
      const [rows] = await pool.query({ sql, values: params, timeout: timeoutMs });
      return rows as T[];
    },
    serverVersion: () => version,
    close: end,
  };
}
