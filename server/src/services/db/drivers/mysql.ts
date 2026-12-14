import { createConnection } from 'mysql2/promise';
import { withDeadline } from '../deadline.js';
import type { DbConnectOptions, DbConnection, DbDriver } from './types.js';

export const mysqlDriver: DbDriver = {
  async connect(opts: DbConnectOptions): Promise<DbConnection> {
    const conn = await createConnection({
      host: opts.host,
      port: opts.port,
      user: opts.user,
      password: opts.password ?? undefined,
      database: opts.database,
      connectTimeout: opts.connectTimeoutMs,
      ssl: opts.tls ? {} : undefined,
    });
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
