import type { DbConnectionState } from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbPool } from './drivers/types.js';
import { describeDbError } from './connectOptions.js';

/** A pool nobody has used for this long is closed. */
export const DEFAULT_IDLE_MS = 600000;

const NOT_FOUND_MESSAGE = 'Data source not found.';
/** A saved secret couldn't be read (locked or unavailable Keychain). The test routes answer it too. */
export const SECRET_UNAVAILABLE_MESSAGE = "Couldn't read this data source's password from the Keychain.";
const CLOSED_MESSAGE = 'Connection closed.';

/** A connect or pool failure with the HTTP status a route should answer with. Message is user-safe. */
export class DbConnectError extends Error {
  constructor(readonly status: 404 | 502, message: string) {
    super(message);
    this.name = 'DbConnectError';
  }
}

export interface ConnectionManagerDeps {
  driver: Pick<DbDriver, 'openPool'>;
  /** null → unknown data source. Reads the Keychain only here, at connect time. May throw. */
  resolve: (id: string) => DbConnectOptions | null;
  idleMs?: number;
  /** The connected set changed (a pool opened or closed). */
  onChange?: () => void;
}

interface Entry {
  /** Identifies this connect attempt; a close replaces the entry, so a stale attempt can tell it lost. */
  gen: number;
  /** For redacting pool-path errors. Same secret the pool already holds. */
  password: string | null;
  pending: Promise<DbPool> | null;
  pool: DbPool | null;
  /** `use` callbacks still running; the idle timer waits for them. */
  busy: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * One pool per data source, opened on first use and closed after `idleMs`
 * without use. A `close` during a connect wins: the pending acquire rejects
 * and the pool that arrives late is ended, never cached.
 */
export class ConnectionManager {
  private readonly entries = new Map<string, Entry>();
  private nextGen = 1;
  private readonly idleMs: number;

  constructor(private readonly deps: ConnectionManagerDeps) {
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  }

  /** Connects if needed (concurrent callers share one attempt), resets the idle timer. Rejects with DbConnectError. */
  acquire(id: string): Promise<DbPool> {
    return this.open(id).pool;
  }

  /**
   * acquire, plus the password the pool was opened with: `use` redacts with it,
   * since by the time a callback fails the entry may be closed or replaced.
   */
  private open(id: string): { pool: Promise<DbPool>; password: string | null } {
    const existing = this.entries.get(id);
    if (existing?.pool) {
      this.arm(id, existing);
      return { pool: Promise.resolve(existing.pool), password: existing.password };
    }
    if (existing?.pending) return { pool: existing.pending, password: existing.password };

    let opts: DbConnectOptions | null;
    try {
      opts = this.deps.resolve(id);
    } catch {
      return { pool: Promise.reject(new DbConnectError(502, SECRET_UNAVAILABLE_MESSAGE)), password: null };
    }
    if (!opts) return { pool: Promise.reject(new DbConnectError(404, NOT_FOUND_MESSAGE)), password: null };

    const entry: Entry = { gen: this.nextGen++, password: opts.password, pending: null, pool: null, busy: 0, timer: null };
    this.entries.set(id, entry);
    const connectOpts = opts;
    entry.pending = (async () => {
      let pool: DbPool;
      try {
        pool = await this.deps.driver.openPool(connectOpts);
      } catch (err) {
        if (this.isCurrent(id, entry)) this.entries.delete(id);
        throw new DbConnectError(502, describeDbError(err, connectOpts.password));
      }
      if (!this.isCurrent(id, entry)) {
        void pool.close();
        throw new DbConnectError(502, CLOSED_MESSAGE);
      }
      entry.pool = pool;
      entry.pending = null;
      this.arm(id, entry);
      this.notify();
      return pool;
    })();
    return { pool: entry.pending, password: entry.password };
  }

  /** Wraps acquire + a callback; resets the idle timer again when the callback settles. */
  async use<T>(id: string, fn: (pool: DbPool) => Promise<T>): Promise<T> {
    const opened = this.open(id);
    const pool = await opened.pool;
    const entry = this.entries.get(id);
    const tracked = entry?.pool === pool ? entry : null;
    if (tracked) {
      tracked.busy++;
      this.disarm(tracked);
    }
    try {
      return await fn(pool);
    } catch (err) {
      if (err instanceof DbConnectError) throw err;
      throw new DbConnectError(502, describeDbError(err, opened.password));
    } finally {
      if (tracked) {
        tracked.busy--;
        if (this.isCurrent(id, tracked)) this.arm(id, tracked);
      }
    }
  }

  /**
   * `use`, but only on a pool that is already open: null (and no connect) when the data source
   * has none, or only a connect still pending. For work that must never reopen a pool, such as
   * a console KILL while that source is being disconnected.
   */
  async useIfOpen<T>(id: string, fn: (pool: DbPool) => Promise<T>): Promise<T | null> {
    if (!this.entries.get(id)?.pool) return null;
    return this.use(id, fn);
  }

  state(): DbConnectionState[] {
    const out: DbConnectionState[] = [];
    for (const [dataSourceId, entry] of this.entries) {
      if (entry.pool) out.push({ dataSourceId, serverVersion: entry.pool.serverVersion() });
    }
    return out;
  }

  /** Closes the pool (or abandons the pending connect). No-op for an id that isn't open. */
  async close(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.disarm(entry);
    if (!entry.pool) return; // pending: the connect closes its pool when it arrives
    this.notify();
    await entry.pool.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map(id => this.close(id)));
  }

  private isCurrent(id: string, entry: Entry): boolean {
    return this.entries.get(id)?.gen === entry.gen;
  }

  /** (Re)starts the idle timer, unless a `use` callback is still running. */
  private arm(id: string, entry: Entry): void {
    this.disarm(entry);
    if (entry.busy > 0) return;
    const timer = setTimeout(() => {
      if (this.isCurrent(id, entry)) void this.close(id);
    }, this.idleMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private disarm(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  private notify(): void {
    try {
      this.deps.onChange?.();
    } catch {
      // A listener failure must not break connect/close bookkeeping.
    }
  }
}
