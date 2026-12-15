import type {
  DbConnection, DbConnectOptions, DbDriver, DbPool, DbSession, DbSessionInit,
} from '../drivers/types.js';
import type { TunnelLease, TunnelManager } from './TunnelManager.js';

type Tunnels = Pick<TunnelManager, 'acquire'>;

/**
 * Open `call` through the SSH tunnel when `opts.ssh` is set: take a lease, hand the base the
 * same options plus a `stream` factory (one channel per MySQL connection, to the real DB host
 * and port as the bastion sees them), and give the lease back exactly once, when the base
 * rejects or when `wrap`'s close path runs. Without `ssh`, the base gets `opts` itself.
 */
async function through<T>(
  tunnels: Tunnels,
  opts: DbConnectOptions,
  call: (o: DbConnectOptions) => Promise<T>,
  wrap: (value: T, release: () => void) => T,
): Promise<T> {
  if (!opts.ssh) return call(opts);
  const lease: TunnelLease = await tunnels.acquire(opts.ssh, opts.connectTimeoutMs);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    lease.release();
  };
  let value: T;
  try {
    value = await call({ ...opts, stream: () => lease.stream(opts.host, opts.port) });
  } catch (err) {
    release();
    throw err;
  }
  return wrap(value, release);
}

/** Runs `close`, then releases whatever it did (close paths never leak a lease). */
const closeThen = (close: () => Promise<void>, release: () => void) => async (): Promise<void> => {
  try {
    await close();
  } finally {
    release();
  }
};

const wrapPool = (pool: DbPool, release: () => void): DbPool => ({
  query: <T>(sql: string, params: unknown[], timeoutMs: number) => pool.query<T>(sql, params, timeoutMs),
  serverVersion: () => pool.serverVersion(),
  close: closeThen(() => pool.close(), release),
});

const wrapSession = (s: DbSession, release: () => void): DbSession => ({
  get threadId() { return s.threadId; },
  get canKill() { return s.canKill; },
  serverVersion: () => s.serverVersion(),
  isOpen: () => s.isOpen(),
  run: (sql, params, sink, kill) => s.run(sql, params, sink, kill),
  probeTx: () => s.probeTx(),
  close: closeThen(() => s.close(), release),
  destroy: () => {
    try {
      s.destroy();
    } finally {
      release();
    }
  },
});

const wrapConnection = (c: DbConnection, release: () => void): DbConnection => ({
  query: (sql) => c.query(sql),
  serverVersion: () => c.serverVersion(),
  close: closeThen(() => c.close(), release),
  destroy: () => {
    try {
      c.destroy?.();
    } finally {
      release();
    }
  },
});

/**
 * The driver, with every connection of an SSH data source made through its shared tunnel
 * (ruling G12: wraps whichever of `connect`, `openPool`, `openSession` the base has, so the
 * wiring's `Pick<DbDriver, 'openPool' | 'openSession'>` stays a `Pick`). `host` is never
 * rewritten: TLS `servername` and the RDS CA choice read it.
 */
export function withTunnel<D extends Partial<DbDriver>>(base: D, tunnels: Tunnels): D {
  const out: Partial<DbDriver> = { ...base };
  if (base.connect) {
    out.connect = (opts: DbConnectOptions) => through(tunnels, opts, (o) => base.connect!(o), wrapConnection);
  }
  if (base.openPool) {
    out.openPool = (opts: DbConnectOptions) => through(tunnels, opts, (o) => base.openPool!(o), wrapPool);
  }
  if (base.openSession) {
    out.openSession = (opts: DbConnectOptions, init: DbSessionInit) =>
      through(tunnels, opts, (o) => base.openSession!(o, init), wrapSession);
  }
  return out as D;
}
