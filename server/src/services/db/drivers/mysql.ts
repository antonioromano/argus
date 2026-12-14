import { createConnection } from 'mysql2/promise';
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
    // mysql2 exposes no public server-version accessor; ask the server once.
    let version = '';
    try {
      const [rows] = await conn.query('SELECT VERSION() AS v');
      version = String((rows as Array<{ v?: unknown }>)[0]?.v ?? '');
    } catch (err) {
      await conn.end().catch(() => conn.destroy());
      throw err;
    }
    return {
      async query(sql) {
        const [rows] = await conn.query(sql);
        return rows;
      },
      serverVersion: () => version,
      close: () => conn.end().catch(() => conn.destroy()),
    };
  },
};
