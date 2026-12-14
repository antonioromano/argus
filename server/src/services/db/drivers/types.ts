import type { TlsMode } from '@argus/shared';

export interface DbConnectOptions {
  /**
   * The real DB host name. TLS verifies against it and the loopback exception
   * reads it, so a future SSH tunnel must reach 127.0.0.1:<forward> some other
   * way (e.g. mysql2's `stream` option), never by rewriting this field.
   */
  host: string;
  port: number;
  user: string;
  password: string | null;
  database?: string;
  /** The effective mode (see effectiveTlsMode); never undefined here. */
  tls: TlsMode;
  connectTimeoutMs: number;
}

export interface DbConnection {
  query(sql: string): Promise<unknown>;
  serverVersion(): string;
  close(): Promise<void>;
  /** Hard-drop the socket without waiting for the server (used when it stalls). */
  destroy?(): void;
}

export interface DbDriver {
  connect(opts: DbConnectOptions): Promise<DbConnection>;
}
