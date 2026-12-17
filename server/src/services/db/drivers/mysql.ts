import type { EventEmitter } from 'node:events';
import { createConnection, createPool, type ConnectionOptions, type Pool, type PoolOptions } from 'mysql2/promise';
import { createConnection as createCoreConnection, Types, type Connection as CoreConn, type FieldPacket } from 'mysql2';
import type { DbResultColumn } from '@argus/shared';
import { describeDbError } from '../connectOptions.js';
import { withDeadline } from '../deadline.js';
import { isLoopbackHost, mysqlSslOptions } from '../tls.js';
import type {
  DbConnectOptions, DbConnection, DbDriver, DbPool, DbRowSink, DbRunOutcome, DbSession, DbSessionInit, DbTxFlags,
} from './types.js';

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
 * Throws for an SSH source without its tunnel `stream` (G1).
 */
export function buildMysqlConfig(opts: DbConnectOptions): ConnectionOptions {
  // G1: an SSH source must never fall back to dialing the DB host directly.
  if (opts.ssh && !opts.stream) throw new Error('An SSH data source needs its tunnel.');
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
    // Through the tunnel: `host` stays the real DB host (TLS servername, RDS CA), only the socket changes.
    ...(opts.stream ? { stream: opts.stream } : {}),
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
  openSession: (o, init) => openMysqlSession(o, init),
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
  // utf8mb4 pinned: names and values round-trip whatever the server's default charset.
  const pool = create({ ...buildMysqlConfig(opts), charset: 'utf8mb4', connectionLimit: 2 });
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

// ---- Console sessions: one dedicated callback-API connection that streams rows. ----

const ER_UNKNOWN_SYSTEM_VARIABLE = 1193;
/** MySQL server status bits (OK and EOF packets). */
export const SERVER_STATUS_IN_TRANS = 0x0001;
export const SERVER_STATUS_AUTOCOMMIT = 0x0002;

export function txFlags(serverStatus: number): DbTxFlags {
  return {
    inTransaction: (serverStatus & SERVER_STATUS_IN_TRANS) !== 0,
    autocommit: (serverStatus & SERVER_STATUS_AUTOCOMMIT) !== 0,
  };
}

/**
 * The status of the connection's last OK or EOF packet (mysql2 keeps it, untyped). A failed or
 * stopped statement sends neither, so it is stale until the next one (`probeTx` runs `DO 0`).
 */
const serverStatusOf = (conn: CoreConn): number => (conn as unknown as { serverStatus?: number }).serverStatus ?? 0;
/** mysql2 `Types` maps names to codes and codes to names; keep the names. */
const TYPE_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(Types as unknown as Record<string, unknown>)
    .filter((e): e is [string, number] => typeof e[1] === 'number')
    .map(([name, code]) => [code, name]),
);
const NUMERIC_TYPES: ReadonlySet<string> = new Set([
  'TINY', 'SHORT', 'LONG', 'INT24', 'LONGLONG', 'FLOAT', 'DOUBLE', 'DECIMAL', 'NEWDECIMAL', 'YEAR',
]);
const PRI_KEY_FLAG = 2;

/** A result-set column as the grid sees it: origin table (not the alias), primary-key flag, numeric. */
export function toResultColumn(field: FieldPacket): DbResultColumn {
  const code = field.columnType ?? field.type;
  const type = (code === undefined ? undefined : TYPE_NAMES.get(code)) ?? 'UNKNOWN';
  return {
    name: field.name,
    type,
    schema: field.db ?? '',
    table: field.orgTable ?? '',
    tableAlias: field.table ?? '',
    orgName: field.orgName ?? '',
    primaryKey: typeof field.flags === 'number' && (field.flags & PRI_KEY_FLAG) !== 0,
    numeric: NUMERIC_TYPES.has(type),
  };
}

interface DriverError { message?: string; code?: unknown; errno?: unknown; sqlState?: unknown; fatal?: unknown }

/**
 * The error that leaves this layer: message through describeDbError (password redacted),
 * with the fields callers branch on (`code`, `errno`, `sqlState`, `fatal`) and nothing else
 * (mysql2's `sql` / `sqlMessage` may echo statement text).
 */
function redacted(err: unknown, password: string | null): Error {
  const out = new Error(describeDbError(err, password)) as Error & DriverError;
  const e = (err ?? {}) as DriverError;
  for (const k of ['code', 'errno', 'sqlState', 'fatal'] as const) if (e[k] !== undefined) out[k] = e[k];
  return out;
}

/** A fatal error for a run whose connection went away (closed, destroyed or lost). */
function connectionGone(message: string): Error {
  return Object.assign(new Error(message), { fatal: true });
}

/**
 * A console session. Rows arrive as arrays (duplicate column names keep both values) with
 * dates, big numbers and JSON as the server's literal text, so the cell encoder never sees a
 * JS Date (zone shift, 'Invalid Date' for zero dates) or a rounded number. utf8mb4 is pinned
 * (the statement classifier assumes it). Init: the console's `max_execution_time` (MariaDB's
 * unknown-variable error is ignored), `SET autocommit = 0` for a manual-transaction console,
 * READ ONLY when asked, then `SELECT VERSION(), CONNECTION_ID()` to learn whether
 * `KILL QUERY <threadId>` reaches this connection (RDS Proxy: it may not). Init is bounded by
 * twice the connect timeout; any failure destroys the connection and rejects. `create` is
 * injectable for tests.
 */
export async function openMysqlSession(
  opts: DbConnectOptions,
  init: DbSessionInit,
  create: (cfg: ConnectionOptions) => CoreConn = createCoreConnection,
): Promise<DbSession> {
  if (!Number.isFinite(init.maxExecutionMs) || init.maxExecutionMs <= 0) {
    throw new Error(`maxExecutionMs must be a positive number of milliseconds (got ${init.maxExecutionMs}).`);
  }
  const conn = create({
    ...buildMysqlConfig(opts),
    charset: 'utf8mb4',
    rowsAsArray: true,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    multipleStatements: false,
    // Pinned rather than left to mysql2's defaults: affectedRows counts matched rows, so a grid
    // edit that sets a cell to its stored value is 1 row, not 0 (which would roll the Submit back).
    // LOCAL_FILES off (defense in depth): `LOAD DATA LOCAL` can never make a session read a file here.
    flags: ['FOUND_ROWS', '-LOCAL_FILES'],
  });
  let open = true;
  /** Settles the run in flight when the session is closed or destroyed under it. */
  let abortRun: ((err: Error) => void) | null = null;
  /** Set once init succeeds: a connection lost during init only rejects the open. */
  let started = false;
  /** The connection went away on its own: report it once (close and destroy clear `open` first, so never after them). */
  const lost = () => {
    if (!open) return;
    open = false;
    if (started) init.onGone?.();
  };
  // Never an uncaught 'error' event (this runs in Electron main); never log options.
  // A run in flight adds its own listeners: mysql2 reports a fatal error under a streamed query
  // only here, never on the query.
  conn.on('error', (err: DriverError) => { if (err?.fatal) lost(); });
  conn.on('end', lost);
  const destroy = () => {
    open = false;
    conn.destroy();
    // mysql2's destroy() only ends the stream (a half-close): it keeps reading, so the server
    // would stream the statement to its end. Drop the socket so the server sees it gone.
    (conn as unknown as { stream?: { destroy?: () => void } }).stream?.destroy?.();
    abortRun?.(connectionGone('The session was closed.'));
  };

  const exec = (sql: string) => new Promise<unknown>((resolve, reject) => {
    conn.query(sql, (err: unknown, rows: unknown) => (err ? reject(err) : resolve(rows)));
  });
  let version = '';
  let canKill = false;
  try {
    await withDeadline((async () => {
      await exec(`SET SESSION max_execution_time = ${Math.floor(init.maxExecutionMs)}`).catch((err: DriverError) => {
        if (err?.errno !== ER_UNKNOWN_SYSTEM_VARIABLE) throw err;
      });
      if (init.autocommit === false) await exec('SET autocommit = 0');
      if (init.readOnly) await exec('SET SESSION TRANSACTION READ ONLY');
      const rows = (await exec('SELECT VERSION(), CONNECTION_ID()')) as unknown[][];
      version = String(rows[0]?.[0] ?? '');
      canKill = Number(rows[0]?.[1]) === conn.threadId;
    })(), opts.connectTimeoutMs * 2, 'Server did not answer in time');
    started = true;
  } catch (err) {
    destroy();
    throw redacted(err, opts.password);
  }

  return {
    threadId: conn.threadId,
    canKill,
    serverVersion: () => version,
    isOpen: () => open,
    run: (sql, params, sink, kill) => {
      if (!open) return Promise.reject(connectionGone('The session is closed.'));
      return runStatement(conn, {
        sql, params, sink, kill, canKill, destroy,
        killTimeoutMs: opts.connectTimeoutMs,
        password: opts.password,
        onFatal: lost,
        setAbort: (fn) => { abortRun = fn; },
      });
    },
    probeTx: async () => {
      if (!open) throw connectionGone('The session is closed.');
      try {
        await withDeadline(exec('DO 0'), opts.connectTimeoutMs, 'Server did not answer in time');
      } catch (err) {
        throw redacted(err, opts.password);
      }
      return txFlags(serverStatusOf(conn));
    },
    close: async () => {
      open = false;
      abortRun?.(connectionGone('The session was closed.'));
      // The session's own destroy: mysql2's conn.destroy() only half-closes the socket.
      await withDeadline(new Promise<void>((resolve, reject) => conn.end((err) => (err ? reject(err) : resolve()))), 1000, 'close timed out')
        .catch(() => destroy());
    },
    destroy,
  };
}

interface RunArgs {
  sql: string;
  params: unknown[];
  sink: DbRowSink;
  kill: (threadId: number) => Promise<void>;
  canKill: boolean;
  destroy: () => void;
  /** A kill that has not landed by then counts as failed. */
  killTimeoutMs: number;
  password: string | null;
  /** The connection died under the statement: the session is no longer usable. */
  onFatal: () => void;
  /** Registers (and, with null, clears) the session's handle on this run. */
  setAbort: (fn: ((err: Error) => void) | null) => void;
}

/**
 * Streams one statement. Only the first result set reaches the sink (a CALL may return more).
 * When the sink returns false: pause the socket, KILL QUERY on the side connection (bounded by
 * `killTimeoutMs`), resume to drain what is left (dropped), and resolve `stopped` only once the
 * kill has landed, whether the statement then ends with ER_QUERY_INTERRUPTED or normally, so a
 * late KILL never reaches the next statement. A failed or stalled kill, or a session that cannot
 * be killed by id, destroys the connection and resolves `stopped` at once.
 *
 * The run always settles: a lost connection ('error' / 'end' on the connection, where mysql2
 * reports it for a streamed query) or the session closing under it rejects with a fatal error,
 * or resolves `stopped` when a stop was already under way.
 */
function runStatement(conn: CoreConn, a: RunArgs): Promise<DbRunOutcome> {
  return new Promise<DbRunOutcome>((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let killing: Promise<void> = Promise.resolve();
    let sinkError: unknown;

    const onConnError = (err: unknown) => {
      a.onFatal();
      fail(Object.assign(redacted(err, a.password), { fatal: true }));
    };
    const onConnEnd = () => {
      a.onFatal();
      fail(connectionGone('The connection to the server was lost.'));
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      conn.removeListener('error', onConnError);
      conn.removeListener('end', onConnEnd);
      a.setAbort(null);
      fn();
    };
    const stoppedOutcome = () => settle(() => (sinkError === undefined ? resolve({ kind: 'rows', stopped: true, tx: null }) : reject(sinkError)));
    /** The connection is gone: nothing more will arrive, so do not wait for the kill either. */
    function fail(err: Error) {
      if (stopped) stoppedOutcome();
      else settle(() => reject(err));
    }
    conn.on('error', onConnError);
    conn.on('end', onConnEnd);
    a.setAbort(fail);

    // A throwing sink must not become an uncaught exception in an event handler: stop, then reject.
    const toSink = (fn: () => boolean | void): boolean => {
      try {
        return fn() !== false;
      } catch (err) {
        sinkError ??= err;
        return false;
      }
    };

    /*
     * Rows go to the sink one at a time. A sink that answers with a Promise pauses the socket
     * until it settles; rows mysql2 had already parsed keep arriving meanwhile and wait in
     * `queue`, and the statement's end waits for them (`afterRows`).
     */
    const queue: unknown[][] = [];
    let waiting = false;
    let afterRows: (() => void) | null = null;
    const pump = () => {
      while (!waiting && !stopped && !settled && queue.length > 0) {
        const row = queue.shift()!;
        let answer: boolean | Promise<boolean>;
        try {
          answer = a.sink.row(row);
        } catch (err) {
          sinkError ??= err;
          stop();
          break;
        }
        if (answer instanceof Promise) {
          waiting = true;
          conn.pause();
          answer.then(
            (ok) => { waiting = false; if (ok === false) stop(); else if (!stopped && !settled) conn.resume(); pump(); },
            (err: unknown) => { waiting = false; sinkError ??= err; stop(); pump(); },
          );
          return;
        }
        if (answer === false) stop();
      }
      if (stopped || settled) queue.length = 0;
      if (!waiting && queue.length === 0 && afterRows) {
        const then = afterRows;
        afterRows = null;
        then();
      }
    };

    let fieldsSeen = 0;
    let rowSet = -1; // index of the result set that reaches the sink
    let header: { affectedRows?: number; info?: string } | null = null;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (!a.canKill) {
        a.destroy(); // settles this run as stopped through the abort handle
        stoppedOutcome();
        return;
      }
      conn.pause();
      killing = Promise.resolve()
        .then(() => withDeadline(a.kill(conn.threadId), a.killTimeoutMs, 'KILL QUERY timed out'))
        .then(() => conn.resume(), () => { a.destroy(); stoppedOutcome(); });
    };

    const q = conn.query(a.params.length > 0 ? { sql: a.sql, values: a.params } : { sql: a.sql });
    q.on('fields', (fields?: FieldPacket[]) => {
      fieldsSeen++;
      if (fields && rowSet < 0) {
        rowSet = fieldsSeen - 1;
        if (!toSink(() => a.sink.columns(fields.map(toResultColumn)))) stop();
      }
    });
    q.on('result', (row: unknown, index?: number) => {
      if (!Array.isArray(row)) {
        header ??= row as { affectedRows?: number; info?: string };
        return;
      }
      if (stopped || (index ?? 0) !== rowSet) return;
      queue.push(row);
      pump();
    });
    q.on('error', (err: DriverError) => {
      if (err?.fatal) a.onFatal();
      if (stopped) void killing.then(stoppedOutcome);
      else settle(() => reject(redacted(err, a.password)));
    });
    q.on('end', () => {
      // Read now: rows still queued for a paused sink must not see a later statement's status.
      const tx = txFlags(serverStatusOf(conn));
      afterRows = () => {
        if (stopped) void killing.then(stoppedOutcome);
        else if (rowSet >= 0) settle(() => resolve({ kind: 'rows', stopped: false, tx }));
        else settle(() => resolve({ kind: 'ok', affectedRows: header?.affectedRows ?? 0, info: header?.info ?? '', tx }));
      };
      pump();
    });
  });
}
