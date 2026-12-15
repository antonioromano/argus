import type { DataSource, DbChangesetRequest, DbChangesetResponse, DbTableDetail } from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbRowSink, DbRunOutcome, DbSession } from './drivers/types.js';
import { describeDbError } from './connectOptions.js';
import { displaySql, planChangeset, type PlannedChange } from './changeset.js';
import { CHANGESET_TIMEOUT_MS, CONSOLE_TIMEOUT_MS, KILL_TIMEOUT_MS, LOCK_WAIT_TIMEOUT_S } from './limits.js';
import { withDeadline } from './deadline.js';

export const CHANGESET_MESSAGES = {
  notFound: 'Data source not found.',
  readOnly: 'This data source is read-only, so its rows can’t be edited.',
  tableNotFound: 'Table not found.',
  secretUnavailable: "Couldn't read this data source's password from the Keychain.",
  changed: 'This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.',
  notInserted: 'The row wasn’t inserted, so nothing was saved.',
  timeout: `Stopped after ${Math.round(CHANGESET_TIMEOUT_MS / 1000)} s, so nothing was saved.`,
  dropped: 'The connection dropped while saving. Reload to see what was saved.',
  closed: 'The connection was closed, so nothing was saved.',
  busy: 'A save is already running for this table.',
  txRolledBack: 'The server rolled back the open transaction.',
  txNotOpen: 'The console’s transaction is no longer open, so nothing was saved.',
} as const;

type PlannedCounts = { updates: number; inserts: number; deletes: number };

/**
 * Runs the planned statements in order; each must affect exactly one row. Null when all did,
 * else the failing change and its message (an error redacted). A rejected statement is reported
 * like any failure: a caller with a stop path checks its stop after this returns.
 */
export async function applyPlanned(
  exec: (sql: string, params: unknown[]) => Promise<DbRunOutcome>, statements: PlannedChange[], redact: (err: unknown) => string,
): Promise<{ change: number; error: string } | null> {
  for (const st of statements) {
    let out: DbRunOutcome;
    try {
      out = await exec(st.sql, st.params);
    } catch (err) {
      return { change: st.change, error: redact(err) };
    }
    if (out.kind !== 'ok' || out.affectedRows !== 1) {
      return { change: st.change, error: st.op === 'insert' ? CHANGESET_MESSAGES.notInserted : CHANGESET_MESSAGES.changed };
    }
  }
  return null;
}

export type ChangesetOutcome = { status: 200; body: DbChangesetResponse } | { status: 400 | 404 | 409; error: string };

export interface ChangesetServiceDeps {
  /** The wiring's single driver (G1): Plan 5 wraps it with the tunnel. */
  driver: Pick<DbDriver, 'openSession'>;
  resolve: (dataSourceId: string) => DbConnectOptions | null;
  dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
  /** describeTable on the metadata pool (connections.use). A DbConnectError reaches the caller. */
  describe: (dataSourceId: string, schema: string, table: string) => Promise<DbTableDetail | null>;
  /** KILL QUERY on the side connection, only on a pool that is already open (useIfOpen): a stop never opens one. */
  kill?: (dataSourceId: string, threadId: number) => Promise<void>;
  timeoutMs?: number;
  /**
   * A Submit that names a console tab (`tabId`): when that tab has an open transaction on this
   * data source, the changes go into it (ConsoleService.applyInTransaction). Null: no open
   * transaction there (closed, or its session gone), so the Submit fails with `txNotOpen` and runs
   * nothing: the user sent it into a transaction, so it never falls back to committing on its own.
   */
  intoTransaction?: (tabId: string, dataSourceId: string, plan: { statements: PlannedChange[]; counts: PlannedCounts }) => Promise<DbChangesetResponse | null>;
}

/** Why a submit was stopped from outside: its deadline, or a close path (Disconnect, edit, delete, beta off, quit). */
type StopReason = 'timeout' | 'closed';

interface Run {
  dataSourceId: string;
  session: DbSession | null;
  stop: StopReason | null;
  /** COMMIT was sent: past this point a stop can't say whether anything was saved. */
  commitSent: boolean;
  /** Rejects once the run is stopped, so a statement that never settles can't hold the submit. */
  stopped: Promise<never>;
  abort: (err: Error) => void;
  /** The KILL (when the session can be killed by id) and then the destroy; settles, never rejects. */
  killing: Promise<void>;
}

class Stopped extends Error {}

/** DML never returns rows; a statement that did would count as "not one row" anyway. */
const NO_ROWS: DbRowSink = { columns: () => {}, row: () => true };
/** The sink never stops a statement, so the session never asks for a KILL. */
const rejectKill = (): Promise<void> => Promise.reject(new Error('No KILL for a changeset statement.'));
const isFatal = (err: unknown): boolean => (err as { fatal?: unknown } | null)?.fatal === true;

/**
 * Applies a grid's changes (Plan 4): planned by `planChangeset`, run on a fresh writable session
 * (never the metadata pool or a console's) inside one transaction, each statement affecting exactly
 * one row, else everything rolls back. Only the planned `sql` with its `params` is executed; the
 * preview text (`displaySql`) never is. One save per table at a time. The exception: a Submit from
 * a console result whose tab has an open transaction runs inside it, on that console's session,
 * between a savepoint and its release (`intoTransaction`); it is committed only with the console's.
 *
 * Time zone: the values a grid sends were read in its reading session's `time_zone`; this session
 * uses the server's. They match unless a console ran `SET time_zone` (ruling G16). Then a TIMESTAMP
 * original fails safe (its `<=>` check matches 0 rows → rolled back). A TIMESTAMP primary key under
 * a shifted zone would name a different instant: a documented residual (the 0-row check still
 * refuses a key that names no row, but not one that happens to name another).
 *
 * A stop (the deadline, or a close path) sends KILL QUERY over an already-open metadata pool when
 * the session can be killed by id, then destroys the session: the server rolls the open
 * transaction back when the connection goes. KILL first so a statement waiting on a row lock
 * releases its locks now, not when the lock wait times out.
 */
export class ChangesetService {
  private readonly runs = new Set<Run>();
  /**
   * Tables with a submit in flight, by data source, schema and table: a double-click or a retry
   * must never run a second transaction (on an AUTO_INCREMENT table with no unique key, its
   * inserts would land twice).
   */
  private readonly saving = new Set<string>();
  private readonly timeoutMs: number;

  constructor(private readonly deps: ChangesetServiceDeps) {
    this.timeoutMs = deps.timeoutMs ?? CHANGESET_TIMEOUT_MS;
  }

  async submit(dataSourceId: string, req: DbChangesetRequest): Promise<ChangesetOutcome> {
    const ds = this.deps.dataSource(dataSourceId);
    if (!ds) return { status: 404, error: CHANGESET_MESSAGES.notFound };
    if (ds.readOnly) return { status: 409, error: CHANGESET_MESSAGES.readOnly };
    // Registered before the describe, so a close path during it stops the submit before any session opens.
    const run = this.newRun(dataSourceId);
    this.runs.add(run);
    let held: string | null = null;
    try {
      const detail = await this.deps.describe(dataSourceId, req.schema, req.table);
      if (!detail) return { status: 404, error: CHANGESET_MESSAGES.tableNotFound };
      const plan = planChangeset(req, detail);
      if (!plan.ok) return { status: plan.status, error: plan.error };
      if (req.dryRun) return { status: 200, body: { kind: 'preview', statements: plan.statements.map(displaySql) } };
      if (ds.color === 'prod' && req.confirmed !== true) {
        return { status: 200, body: { kind: 'confirm', target: ds.name, ...plan.counts } };
      }
      if (run.stop) return { status: 200, body: failed(null, CHANGESET_MESSAGES.closed) };
      const table = JSON.stringify([dataSourceId, req.schema, req.table]);
      if (this.saving.has(table)) return { status: 409, error: CHANGESET_MESSAGES.busy };
      this.saving.add(table);
      held = table;
      if (req.tabId !== undefined) {
        const answer = this.deps.intoTransaction
          ? await this.deps.intoTransaction(req.tabId, dataSourceId, { statements: plan.statements, counts: plan.counts })
          : null;
        if (answer) return { status: 200, body: answer };
        if (run.stop) return { status: 200, body: failed(null, CHANGESET_MESSAGES.closed) };
        return { status: 200, body: failed(null, CHANGESET_MESSAGES.txNotOpen) };
      }
      let opts: DbConnectOptions | null;
      try {
        opts = this.deps.resolve(dataSourceId);
      } catch {
        return { status: 200, body: failed(null, CHANGESET_MESSAGES.secretUnavailable) };
      }
      if (!opts) return { status: 404, error: CHANGESET_MESSAGES.notFound };
      const body = await this.execute(run, plan.statements, opts);
      return {
        status: 200,
        body: body ?? { kind: 'applied', updated: plan.counts.updates, inserted: plan.counts.inserts, deleted: plan.counts.deletes },
      };
    } finally {
      this.runs.delete(run);
      if (held) this.saving.delete(held);
    }
  }

  /** Delete / Disconnect / edit of a data source: its in-flight submits stop (rolled back). Never opens a pool. */
  async closeForDataSource(dataSourceId: string): Promise<void> {
    await Promise.all([...this.runs].filter((r) => r.dataSourceId === dataSourceId).map((r) => this.stop(r, 'closed')));
  }

  /** Beta off and quit: every in-flight submit's session is destroyed (the server rolls it back). Never opens a pool. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.runs].map((r) => this.stop(r, 'closed')));
  }

  // ---- internals ----

  private newRun(dataSourceId: string): Run {
    let abort!: (err: Error) => void;
    const stopped = new Promise<never>((_res, rej) => { abort = rej; });
    stopped.catch(() => {}); // raced by every step; never unhandled
    return { dataSourceId, session: null, stop: null, commitSent: false, stopped, abort, killing: Promise.resolve() };
  }

  /** Runs the transaction; null when it committed, else the `failed` body. */
  private async execute(run: Run, statements: PlannedChange[], opts: DbConnectOptions): Promise<DbChangesetResponse | null> {
    const timer = setTimeout(() => { void this.stop(run, 'timeout'); }, this.timeoutMs);
    timer.unref?.();
    const step = <T>(p: Promise<T>): Promise<T> => Promise.race([p, run.stopped]);
    const redact = (err: unknown) => describeDbError(err, opts.password);
    let session: DbSession | null = null;
    try {
      const opening = this.deps.driver.openSession(opts, { maxExecutionMs: CONSOLE_TIMEOUT_MS, readOnly: false });
      // A session that arrives after a stop is dropped at once.
      opening.then((s) => { if (run.stop) s.destroy(); }, () => {});
      try {
        session = await step(opening);
      } catch (err) {
        if (run.stop) return failed(null, this.stopMessage(run));
        return failed(null, redact(err));
      }
      run.session = session;
      const s = session;
      const exec = (sql: string, params: unknown[] = []): Promise<DbRunOutcome> => step(s.run(sql, params, NO_ROWS, rejectKill));
      /** After a failed statement; when ROLLBACK itself fails the session is destroyed (the server rolls back). */
      const rollback = async (): Promise<void> => {
        if (!s.isOpen()) return;
        try { await exec('ROLLBACK'); } catch { s.destroy(); }
      };
      try {
        // max_execution_time only bounds SELECTs; lock waits are bounded here (an old server may refuse it).
        // Row locks (InnoDB) and metadata locks (a console's ALTER on the table) are each bounded.
        for (const v of ['innodb_lock_wait_timeout', 'lock_wait_timeout']) {
          await exec(`SET SESSION ${v} = ${LOCK_WAIT_TIMEOUT_S}`).catch((err) => { if (run.stop) throw err; });
        }
        await exec('START TRANSACTION');
        const bad = await applyPlanned(exec, statements, redact);
        // A stopped statement rejects too: the stop's message, and the session is already destroyed.
        if (run.stop) return failed(null, this.stopMessage(run));
        if (bad) {
          await rollback();
          return failed(bad.change, bad.error);
        }
        run.commitSent = true;
        await exec('COMMIT');
        return null;
      } catch (err) {
        if (run.stop) return failed(null, this.stopMessage(run));
        if (run.commitSent) {
          // A lost connection under COMMIT: it may or may not have committed.
          if (isFatal(err) || !s.isOpen()) return failed(null, CHANGESET_MESSAGES.dropped);
          await rollback();
          return failed(null, redact(err));
        }
        await rollback();
        return failed(null, redact(err));
      }
    } finally {
      clearTimeout(timer);
      await run.killing;
      // A stop has already destroyed it (run.killing).
      if (session && !run.stop) {
        if (session.isOpen()) await session.close();
        else session.destroy();
      }
    }
  }

  private stopMessage(run: Run): string {
    if (run.commitSent) return CHANGESET_MESSAGES.dropped;
    return run.stop === 'timeout' ? CHANGESET_MESSAGES.timeout : CHANGESET_MESSAGES.closed;
  }

  /**
   * Stops a run: KILL QUERY over an already-open pool when the session can be killed by id (bounded),
   * then the session is destroyed either way, and the submit settles at once. Resolves once the
   * session is gone, so a close path can close the pools after it.
   */
  private stop(run: Run, reason: StopReason): Promise<void> {
    if (run.stop) return run.killing;
    run.stop = reason;
    const session = run.session;
    if (session) {
      const kill = session.canKill && session.isOpen() && this.deps.kill
        ? withDeadline(Promise.resolve().then(() => this.deps.kill!(run.dataSourceId, session.threadId)), KILL_TIMEOUT_MS, 'KILL QUERY timed out')
        : Promise.resolve();
      run.killing = kill.catch(() => {}).finally(() => session.destroy());
    }
    run.abort(new Stopped(reason));
    return run.killing;
  }
}

function failed(change: number | null, error: string): DbChangesetResponse {
  return { kind: 'failed', change, error };
}
