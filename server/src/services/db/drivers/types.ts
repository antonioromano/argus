export interface DbConnectOptions {
  host: string;
  port: number;
  user: string;
  password: string | null;
  database?: string;
  tls?: boolean;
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
