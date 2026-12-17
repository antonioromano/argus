import type { Duplex } from 'stream';
import type { DbResultColumn, TlsMode } from '@argus/shared';

export interface DbConnectOptions {
  /**
   * The real DB host name. TLS verifies against it and the loopback exception
   * reads it, so the SSH tunnel goes through `stream` (see withTunnel), never by
   * rewriting this field.
   */
  host: string;
  port: number;
  user: string;
  password: string | null;
  database?: string;
  /** The effective mode (see effectiveTlsMode); never undefined here. */
  tls: TlsMode;
  connectTimeoutMs: number;
  /** Reach the DB through this bastion (withTunnel turns it into `stream`). */
  ssh?: DbSshTarget;
  /** mysql2 `stream` factory: one Duplex per MySQL connection. Set only by withTunnel. */
  stream?: () => Duplex;
}

export interface DbSshTarget {
  dataSourceId: string;
  /** Tunnels are shared by key: dataSourceId + host, port, user, keySource, keyPath, hostKeyFingerprint. */
  shareKey: string;
  host: string;
  port: number;
  user: string;
  hostKeyFingerprint: string | null;
  /** Reads the private key when a tunnel opens (the file, or the Argus key from the Keychain). */
  loadKey: () => Promise<string | Buffer>;
  passphrase: string | null;
}

export interface DbConnection {
  query(sql: string): Promise<unknown>;
  serverVersion(): string;
  close(): Promise<void>;
  /** Hard-drop the socket without waiting for the server (used when it stalls). */
  destroy?(): void;
}

/** A small pool for one data source (tree metadata; see openMysqlPool). */
export interface DbPool {
  /** Parameterized query; `timeoutMs` bounds it client-side. Returns the rows. */
  query<T = Record<string, unknown>>(sql: string, params: unknown[], timeoutMs: number): Promise<T[]>;
  serverVersion(): string;
  /** Never rejects and never hangs (bounded end). */
  close(): Promise<void>;
}

/** Where one statement's rows go, in order: `columns` once (result sets only), then each row. */
export interface DbRowSink {
  columns(cols: DbResultColumn[]): void;
  /**
   * Return false to stop reading; the session then kills the rest of the statement. A Promise
   * (an export waiting for the disk) pauses the connection until it settles: true resumes,
   * false stops, a rejection stops and the run rejects with it. Rows already read meanwhile
   * wait their turn, in order.
   */
  row(values: unknown[]): boolean | Promise<boolean>;
}

/** MySQL's transaction status after a statement (SERVER_STATUS_IN_TRANS / SERVER_STATUS_AUTOCOMMIT). */
export interface DbTxFlags { inTransaction: boolean; autocommit: boolean }

/** `tx`: the flags the server reported at the statement's end; null for a stopped run (none arrived). */
export type DbRunOutcome =
  | { kind: 'rows'; stopped: boolean; tx: DbTxFlags | null }
  | { kind: 'ok'; affectedRows: number; info: string; tx: DbTxFlags };

/** How a console session is set up when it opens. */
export interface DbSessionInit {
  /** The session's `max_execution_time` (the console timeout). */
  maxExecutionMs: number;
  /** Adds `SET SESSION TRANSACTION READ ONLY` as a server-side backstop. */
  readOnly: boolean;
  /** Default true; false runs `SET autocommit = 0` during init (a manual-transaction console). */
  autocommit?: boolean;
  /** Called once when the connection ends or fails fatally, never after `close()` or `destroy()`. */
  onGone?: () => void;
}

/**
 * One dedicated connection for a console or table tab (never the metadata pool).
 * Every error it rejects with has passed `describeDbError` (password redacted);
 * `code` / `errno` / `sqlState` / `fatal` are kept.
 */
export interface DbSession {
  /** The handshake thread id. */
  readonly threadId: number;
  /**
   * True when `SELECT CONNECTION_ID()` equals `threadId`, so `KILL QUERY <threadId>` hits this
   * session's statement. False behind a proxy (RDS Proxy) whose backend id differs: callers
   * must stop a statement by destroying the session and reopen it for the next run.
   */
  readonly canKill: boolean;
  serverVersion(): string;
  /** False once closed, destroyed (a failed kill, a proxy stop) or lost: open a new session. */
  isOpen(): boolean;
  /** One statement. `kill(threadId)` runs KILL QUERY on another connection. Rejects with the server error. */
  run(sql: string, params: unknown[], sink: DbRowSink, kill: (threadId: number) => Promise<void>): Promise<DbRunOutcome>;
  /** Runs `DO 0` (no table touched, so no transaction opens) to refresh the flags, then reads them. Rejects when closed. */
  probeTx(): Promise<DbTxFlags>;
  close(): Promise<void>;
  destroy(): void;
}

export interface DbDriver {
  connect(opts: DbConnectOptions): Promise<DbConnection>;
  openPool(opts: DbConnectOptions): Promise<DbPool>;
  openSession(opts: DbConnectOptions, init: DbSessionInit): Promise<DbSession>;
}
