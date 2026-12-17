import { randomUUID } from 'crypto';
import type {
  DataSource, DbChangesetResponse, DbFetchMoreRequest, DbResultEvent, DbRunAck, DbRunRequest, DbSimpleAck, DbTab, DbTableDetail, DbTableQuery,
  DbTxAck, DbTxEndRequest, DbTxModeRequest, DbTxState,
} from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbRowSink, DbRunOutcome, DbSession, DbTxFlags } from './drivers/types.js';
import { classifyStatement, commitsImplicitly, hasSetOperation, isCommit, isTransactionControl, quoteIdent, startsTransaction } from './classify.js';
import { describeDbError } from './connectOptions.js';
import { applyPlanned, CHANGESET_MESSAGES } from './ChangesetService.js';
import type { PlannedChange } from './changeset.js';
import { withDeadline } from './deadline.js';
import { ChunkBuffer, encodeCell } from './resultEncoding.js';
import {
  CHANGESET_TIMEOUT_MS, CONSOLE_TIMEOUT_MS, EMIT_CAP_BYTES, KILL_TIMEOUT_MS, MAX_STATEMENTS_PER_RUN, RESULT_PAGE, SESSION_IDLE_MS,
} from './limits.js';

/** Where a run's `db:result` events go (the issuing socket). */
export interface DbResultSink { emit(e: DbResultEvent): void }

export const MESSAGES = {
  tabNotFound: 'Tab not found.',
  otherWindow: 'This console is open in another window.',
  busy: 'A statement is already running in this console.',
  nothingToRun: 'There is no statement to run.',
  tooMany: `A run can hold at most ${MAX_STATEMENTS_PER_RUN} statements.`,
  readOnly: 'This data source is read-only, so only statements that read data can run.',
  outOfDate: 'This result is out of date. Run it again.',
  dataSourceNotFound: 'Data source not found.',
  secretUnavailable: "Couldn't read this data source's password from the Keychain.",
  closed: 'Connection closed.',
  cancelled: 'Cancelled.',
  filterWrite: 'The filter can only read data.',
  tableNotFound: 'Table not found.',
  txReadOnly: 'This data source is read-only, so it has no transactions to manage.',
  txOpen: 'Commit or roll back the open transaction first.',
  txChanged: 'The transaction changed, so nothing was done.',
} as const;

/** A table tab's sort column that the table doesn't have. */
export const notAColumn = (name: string): string => `Can’t sort by ${name}: it isn’t a column of this table.`;

/** The savepoint a grid Submit into an open transaction runs between (plan ruling). */
export const GRID_SAVEPOINT = 'argus_grid_submit';
/** MySQL ER_SP_DOES_NOT_EXIST: the savepoint is gone, so the transaction it was in is too. */
const ER_SP_DOES_NOT_EXIST = 1305;

/** MySQL ER_QUERY_TIMEOUT: the session's max_execution_time fired (same cap as the client timer). */
const ER_QUERY_TIMEOUT = 3024;
/** Rows JSON per emit, leaving room for the event envelope under the 1 MB cap. */
const CHUNK_CAP_BYTES = EMIT_CAP_BYTES - 1024;

/**
 * One table-tab page: LIMIT and OFFSET inlined as checked integers, never `?` parameters.
 * mysql2 substitutes `?` on the client, and `base` holds quoted identifiers that may contain
 * a `?` of their own (G4).
 */
export function tablePage(base: string, offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid page offset.');
  return `${base} LIMIT ${RESULT_PAGE + 1} OFFSET ${offset}`;
}

/**
 * A table tab's base query (G4): `SELECT * FROM s.t`, the filter as `WHERE (\n<filter>\n)` (the
 * newlines end a trailing `-- x` comment, so it can't swallow the ORDER BY or LIMIT), then the
 * ORDER BY. Without `orderBy`, the PK order; with one, that column, then the other PK columns as
 * tiebreak. Every name is quoted; the filter is the user's SQL, classified by the caller.
 */
export function tableBase(schema: string, table: string, filter: string | undefined, orderBy: DbTableQuery['orderBy'], pk: readonly string[]): string {
  let base = `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)}`;
  if (filter !== undefined) base += ` WHERE (\n${filter}\n)`;
  const order = orderBy
    ? [`${quoteIdent(orderBy.column)} ${orderBy.dir === 'desc' ? 'DESC' : 'ASC'}`, ...pk.filter((c) => c !== orderBy.column).map(quoteIdent)]
    : pk.map(quoteIdent);
  if (order.length > 0) base += ` ORDER BY ${order.join(', ')}`;
  return base;
}

/** The filter that counts: whitespace-only is none. */
const filterOf = (q: DbTableQuery | undefined): string | undefined =>
  typeof q?.filter === 'string' && q.filter.trim() !== '' ? q.filter : undefined;

/** Leading whitespace and comments (not executable `/*!` ones), then `USE`. */
const USE_RE = /^(?:\s+|\/\*(?![!+]|M!)[\s\S]*?\*\/|(?:#|--(?=\s))[^\n]*(?:\n|$))*use\b/i;

/**
 * May this statement change what a later statement in the same session sees (schema,
 * variables, character set, data)? USE, and every write (SET included): conservative.
 */
/** May this statement switch the session's schema (a USE, or an executable comment that may hold one)? */
const switchesSchema = (sql: string): boolean => USE_RE.test(sql) || /\/\*(?:!|M!)/.test(sql);

export function changesSession(sql: string): boolean {
  return USE_RE.test(sql) || /\/\*(?:!|M!)/.test(sql) || classifyStatement(sql) === 'write';
}

export function timeoutMessage(timeoutMs: number): string {
  const s = timeoutMs / 1000;
  return `Stopped after ${Number.isInteger(s) ? s : Number(s.toFixed(3))} s (console timeout).`;
}

export interface ConsoleServiceDeps {
  driver: Pick<DbDriver, 'openSession'>;
  /** Same fn ConnectionManager gets: null → unknown data source. May throw (Keychain). */
  resolve: (dataSourceId: string) => DbConnectOptions | null;
  dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
  tab: (tabId: string) => DbTab | undefined;
  /** Id of the window that owns a console tab, if any. */
  ownerOf: (tabId: string) => string | undefined;
  /**
   * A table tab's columns and primary key (null: no such table), on the metadata pool. The wiring
   * passes the same describe ChangesetService gets (G1).
   */
  describe: (dataSourceId: string, schema: string, table: string) => Promise<DbTableDetail | null>;
  /**
   * KILL QUERY <threadId> on the data source's side connection (the metadata pool). With
   * `mayOpen` false (a close path) it must not open that pool: it rejects when none is open,
   * and the session is destroyed instead.
   */
  kill: (dataSourceId: string, threadId: number, mayOpen: boolean) => Promise<void>;
  timeoutMs?: number;
  idleMs?: number;
  /** Bounds a whole kill, pool acquire included (F10). Defaults to KILL_TIMEOUT_MS; tests shorten it. */
  killTimeoutMs?: number;
  /** Bounds a grid Submit into an open transaction. Defaults to CHANGESET_TIMEOUT_MS; tests shorten it. */
  changesetTimeoutMs?: number;
  /** A console tab's transaction state changed (its `seq` bumped). */
  onTxState?: (tabId: string, state: DbTxState) => void;
  /**
   * A console session with an open transaction went away (MySQL rolled it back). Not on a quiet
   * close. `duringCommit`: a COMMIT was in flight, so it may have applied (Minor 2).
   */
  onTxLost?: (tabId: string, dataSourceId: string, opts?: { duringCommit?: boolean }) => void;
}

type DataSourceLike = Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'>;

/** One statement as the session runs it. */
interface Planned {
  sql: string;
  params: unknown[];
  /** Table tab: `sql` is a page of `base` (tablePage); `base` is the unpaged form. */
  table?: { base: string };
}

/** Which session, in which state, ran a result: Load more must find the same one (console only). */
interface SessionMark {
  gen: number;
  epoch: number;
  /** The session's schema then (`DATABASE()` after a USE); null: the connection default; undefined: unknown. */
  schema: string | null | undefined;
}

/** A finished row result of the tab's last run: what Load more and export can serve. */
interface Paged extends Planned {
  rowCount: number;
  hasMore: boolean;
  /** The session it ran on, for a console result; a table tab's SELECT names its schema. */
  ranOn: SessionMark | null;
}

interface LastRun {
  runId: string;
  dataSourceId: string;
  results: Map<number, Paged>;
}

type StopReason = 'cancel' | 'timeout';

/** A run or a Load more in progress on a tab (at most one per tab). */
interface Active {
  tabId: string;
  /** A console tab: its transaction state is tracked. */
  console: boolean;
  runId: string;
  dataSourceId: string;
  sink: DbResultSink;
  /** The sink's socket went away: emit nothing more. */
  sinkGone: boolean;
  stop: StopReason | null;
  /** Stopped by a close (tab, Disconnect, beta off, quit): its kill never opens the metadata pool. */
  closing: boolean;
  /** The session running the current statement, if one is. */
  running: DbSession | null;
  /** The kill in flight; the run waits for it so a late KILL never reaches the next statement. */
  killing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
}

interface SessionEntry {
  /** Identifies this open; a close replaces or removes the entry, so a late session can tell it lost (F8). */
  gen: number;
  dataSourceId: string;
  /** The READ ONLY backstop the session was opened with. */
  readOnly: boolean;
  /** Bumped by every statement that may change the session's state (USE, SET, writes). */
  epoch: number;
  /** The current schema as last read after a USE; null: the connection default; undefined: unknown. */
  schema: string | null | undefined;
  password: string | null;
  session: DbSession | null;
  idle: ReturnType<typeof setTimeout> | null;
  /** The session reported an open transaction (console tabs only); never idle-closed meanwhile. */
  txOpen: boolean;
  /** When the statement that opened it started; null while none is open. */
  txSince: number | null;
  /** A COMMIT (button or typed) is in flight: a loss now may have committed. */
  committing: boolean;
}

/** A run's results go nowhere: Commit, Roll back and mode switches answer through their ack. */
const NO_SINK: DbResultSink = { emit: () => {} };
const NO_ROWS: DbRowSink = { columns: () => {}, row: () => true };

/** A user-safe message as an Error (session open failures). */
class OpenError extends Error {}

/**
 * Runs console and table-tab statements on one dedicated session per tab (never the metadata
 * pool), streaming results to the issuing sink. Enforces read-only and the prod confirmation
 * with the conservative classifier, stops a result at 501 rows (or drains the rest when a stop
 * would cost the session or its open transaction), cancels and times out with
 * KILL QUERY on the side connection (or by destroying a session that can't be killed by id),
 * and pages with Load more (reads only, F6).
 */
export class ConsoleService {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly active = new Map<string, Active>();
  private readonly last = new Map<string, LastRun>();
  /** Console tabs in Manual mode (autocommit off). Outlives the session: a reopen re-applies it. */
  private readonly manual = new Set<string>();
  /** Per console tab, the `seq` of its last transaction state change. */
  private readonly txSeq = new Map<string, number>();
  /**
   * The `seq` of a tab with no change yet, and the floor of every later one: the clock when this
   * service started, so a restarted server's states always outrank what a long-lived renderer kept
   * from the previous one (highest `seq` wins there).
   */
  private readonly seqBase = Date.now();
  private lastSeq = this.seqBase;
  private nextGen = 1;
  private readonly timeoutMs: number;
  private readonly changesetTimeoutMs: number;
  private readonly idleMs: number;
  private readonly killTimeoutMs: number;

  constructor(private readonly deps: ConsoleServiceDeps) {
    this.timeoutMs = deps.timeoutMs ?? CONSOLE_TIMEOUT_MS;
    this.idleMs = deps.idleMs ?? SESSION_IDLE_MS;
    this.killTimeoutMs = deps.killTimeoutMs ?? KILL_TIMEOUT_MS;
    this.changesetTimeoutMs = deps.changesetTimeoutMs ?? CHANGESET_TIMEOUT_MS;
  }

  /** Resolves once the run is accepted or refused; streaming continues through `sink`. */
  async run(req: DbRunRequest, sink: DbResultSink): Promise<DbRunAck> {
    const target = this.target(req.tabId, req.windowId, false);
    if ('error' in target) return { ok: false, error: target.error };
    const { tab, ds } = target;

    let planned: Planned[] | null = null;
    let tableRef: { schema: string; table: string; filter: string | undefined } | null = null;
    if (tab.kind === 'console') {
      const list = req.statements;
      if (!Array.isArray(list) || list.length === 0 || list.some((s) => typeof s !== 'string' || s.trim() === '')) {
        return { ok: false, error: MESSAGES.nothingToRun };
      }
      if (list.length > MAX_STATEMENTS_PER_RUN) return { ok: false, error: MESSAGES.tooMany };
      const writes = list.map((s) => classifyStatement(s) === 'write');
      if (writes.some(Boolean) && ds.readOnly) return { ok: false, error: MESSAGES.readOnly };
      // BEGIN, ROLLBACK and savepoints change no data: prod asks only about the rest. But BEGIN /
      // START TRANSACTION commit an open transaction first, so they ask like COMMIT when one is
      // open, or when an earlier write of this run may have opened one.
      const open = this.sessions.get(tab.id)?.txOpen === true;
      const asks = list.filter((s, i) => writes[i] && (
        !isTransactionControl(s) || (startsTransaction(s) && (open || writes.slice(0, i).some(Boolean)))
      ));
      if (asks.length > 0 && ds.color === 'prod' && req.confirmed !== true) {
        // I4: the question says so when a statement commits the transaction open now, or one an
        // earlier statement of the run opens (a BEGIN; in Manual mode, any write).
        const manual = this.manual.has(tab.id);
        let mayBeOpen = open;
        let commitsOpenTx = false;
        list.forEach((s, i) => {
          if (mayBeOpen && writes[i] && commitsImplicitly(s)) commitsOpenTx = true;
          if (writes[i] && (manual || (isTransactionControl(s) && startsTransaction(s)))) mayBeOpen = true;
        });
        return { ok: false, confirm: { target: ds.name, statements: asks, ...(commitsOpenTx ? { commitsOpenTx: true as const } : {}) } };
      }
      planned = list.map((sql) => ({ sql, params: [] }));
    } else {
      if (!tab.schema || !tab.table) return { ok: false, error: MESSAGES.tabNotFound };
      const filter = filterOf(req.table);
      try {
        // The filter is the user's SQL: a write (INTO OUTFILE, FOR UPDATE, a second statement…)
        // is refused before anything is described or opened.
        if (classifyStatement(tableBase(tab.schema, tab.table, filter, undefined, [])) === 'write') {
          return { ok: false, error: MESSAGES.filterWrite };
        }
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
      tableRef = { schema: tab.schema, table: tab.table, filter };
    }

    const active = this.begin(tab, req.runId, sink);
    this.last.set(tab.id, { runId: req.runId, dataSourceId: ds.id, results: new Map() });
    if (tableRef) {
      // The tab is held (busy) while its table is described, so a second run can't slip in.
      const plan = await this.planTable(ds, tableRef, req.table?.orderBy);
      if ('error' in plan) {
        this.finish(active);
        // Stopped while describing (cancel, close): say so, not what the describe ran into.
        return { ok: false, error: active.stop ? this.stopMessage(active.stop) : plan.error };
      }
      planned = [plan];
    }
    const script = planned!;
    // Start after the ack is on its way: events never overtake it.
    setImmediate(() => { void this.execute(active, ds, script); });
    return { ok: true };
  }

  /** A table tab's first page, or why it is refused. */
  private async planTable(
    ds: DataSourceLike, ref: { schema: string; table: string; filter: string | undefined }, orderBy: DbTableQuery['orderBy'],
  ): Promise<Planned | { error: string }> {
    let detail: DbTableDetail | null;
    try {
      detail = await this.deps.describe(ds.id, ref.schema, ref.table);
    } catch (err) {
      return { error: this.redact(err, ds.id) };
    }
    if (!detail) return { error: MESSAGES.tableNotFound };
    if (orderBy && !detail.columns.some((c) => c.name === orderBy.column)) return { error: notAColumn(orderBy.column) };
    const pk = detail.columns.filter((c) => c.primaryKey).map((c) => c.name);
    let base: string;
    try {
      base = tableBase(ref.schema, ref.table, ref.filter, orderBy, pk);
    } catch (err) {
      return { error: (err as Error).message };
    }
    // Classified again as a whole, with the order in place.
    if (classifyStatement(base) === 'write') return { error: MESSAGES.filterWrite };
    return { sql: tablePage(base, 0), params: [], table: { base } };
  }

  /** Re-runs a finished read of the tab's last run for its next page (F6, F7). */
  async fetchMore(req: DbFetchMoreRequest, sink: DbResultSink): Promise<DbSimpleAck> {
    const tab = this.deps.tab(req.tabId);
    if (!tab) return { ok: false, error: MESSAGES.tabNotFound };
    if (this.active.has(tab.id)) return { ok: false, error: MESSAGES.busy };
    const last = this.last.get(tab.id);
    const paged = last?.runId === req.runId ? last.results.get(req.index) : undefined;
    if (!last || !paged || !paged.hasMore || last.dataSourceId !== tab.dataSourceId) return { ok: false, error: MESSAGES.outOfDate };
    const ds = this.deps.dataSource(tab.dataSourceId);
    if (!ds) return { ok: false, error: MESSAGES.dataSourceNotFound };
    if (!this.servable(paged) || !this.sameSession(tab.id, paged)) return { ok: false, error: MESSAGES.outOfDate };

    const active = this.begin(tab, req.runId, sink);
    setImmediate(() => { void this.executeMore(active, ds, req.index, paged, last); });
    return { ok: true };
  }

  async cancel(tabId: string, runId: string): Promise<void> {
    const active = this.active.get(tabId);
    if (!active || active.runId !== runId) return;
    await this.stop(active, 'cancel');
  }

  /** The sink's socket went away: cancel its runs. */
  dropSink(sink: DbResultSink): void {
    for (const active of this.active.values()) {
      if (active.sink !== sink) continue;
      active.sinkGone = true;
      void this.stop(active, 'cancel');
    }
  }

  /**
   * For export (Plan 3b): the SQL of a finished read of the tab's last run. Table tabs: unpaged
   * (F15). A console result only while its session is the one it ran on, unchanged since, the
   * same rule as Load more.
   */
  statementOf(tabId: string, runId: string, index: number): { dataSourceId: string; sql: string; params: unknown[]; schema?: string | null } | null {
    const last = this.last.get(tabId);
    const paged = last?.runId === runId ? last.results.get(index) : undefined;
    if (!last || !paged) return null;
    const ds = this.deps.dataSource(last.dataSourceId);
    if (!ds || !this.servable(paged) || !this.sameSession(tabId, paged)) return null;
    if (paged.table) return { dataSourceId: last.dataSourceId, sql: paged.table.base, params: [] };
    // A console result: the schema it ran in (a USE before it); unknown → out of date, never the wrong schema.
    const schema = paged.ranOn ? paged.ranOn.schema : null;
    if (schema === undefined) return null;
    return { dataSourceId: last.dataSourceId, sql: paged.sql, params: [...paged.params], schema };
  }

  /**
   * A console tab's transaction state; with no session, closed in the tab's mode. A read-only
   * source always reports Auto: its session opens with autocommit on. The recorded Manual comes
   * back only if the source is writable again before anything runs there: a statement on the
   * read-only session resets it, since the mode follows the session's flags (F7).
   */
  txState(tabId: string): DbTxState {
    const entry = this.sessions.get(tabId);
    const open = entry?.txOpen === true;
    return { open, since: open ? entry!.txSince : null, manual: this.manual.has(tabId) && !this.readOnlySource(tabId), seq: this.txSeq.get(tabId) ?? this.seqBase };
  }

  private readOnlySource(tabId: string): boolean {
    const tab = this.deps.tab(tabId);
    return !!tab && this.deps.dataSource(tab.dataSourceId)?.readOnly === true;
  }

  /**
   * Every console tab with a session, in Manual mode, or whose state ever changed: a renderer
   * that missed the closing `db:tx` (its socket was down) gets the closed state on its next load.
   */
  transactions(): Record<string, DbTxState> {
    const out: Record<string, DbTxState> = {};
    for (const tabId of new Set([...this.sessions.keys(), ...this.manual, ...this.txSeq.keys()])) {
      if (this.deps.tab(tabId)?.kind === 'console') out[tabId] = this.txState(tabId);
    }
    return out;
  }

  openTransactions(): { tabId: string; dataSourceId: string; since: number }[] {
    const out: { tabId: string; dataSourceId: string; since: number }[] = [];
    for (const [tabId, e] of this.sessions) if (e.txOpen && e.txSince !== null) out.push({ tabId, dataSourceId: e.dataSourceId, since: e.txSince });
    return out;
  }

  /**
   * Auto / Manual for a console tab. With an open session it runs `SET autocommit = 0|1` there
   * (held busy like a run); without one it only records the mode for the next open.
   */
  async setTxMode(req: DbTxModeRequest): Promise<DbTxAck> {
    const target = this.target(req.tabId, req.windowId, true);
    if ('error' in target) return { ok: false, error: target.error };
    const { tab, ds } = target;
    if (ds.readOnly) return { ok: false, error: MESSAGES.txReadOnly };
    const manual = req.manual === true;
    if (manual === this.manual.has(tab.id)) return { ok: true, state: this.txState(tab.id) };
    const entry = this.sessions.get(tab.id);
    if (entry?.txOpen) return { ok: false, error: MESSAGES.txOpen };
    if (entry?.session?.isOpen()) {
      // The flags SET returns move the mode (one authority: the session's AUTOCOMMIT).
      const done = await this.control(tab, ds, entry, entry.session, `SET autocommit = ${manual ? 0 : 1}`);
      if (!done.ok) return done;
    } else {
      this.setManual(tab.id, manual);
      this.txChanged(tab.id);
    }
    return { ok: true, state: this.txState(tab.id) };
  }

  /**
   * Commit or Roll back the console tab's open transaction. Commit on a prod source asks first.
   * With `since`, only the open transaction that started then is ended; otherwise nothing runs.
   */
  async endTx(req: DbTxEndRequest): Promise<DbTxAck> {
    const target = this.target(req.tabId, req.windowId, true);
    if ('error' in target) return { ok: false, error: target.error };
    const { tab, ds } = target;
    const entry = this.sessions.get(tab.id);
    // An answer about one transaction never ends another (or answers for none).
    if (req.since !== undefined && !(entry?.txOpen && entry.txSince === req.since)) return { ok: false, error: MESSAGES.txChanged };
    if (!entry?.txOpen || !entry.session) return { ok: true, state: this.txState(tab.id) };
    const rollback = req.action === 'rollback';
    if (!rollback && ds.color === 'prod' && req.confirmed !== true) return { ok: false, confirm: { target: ds.name } };
    const done = await this.control(tab, ds, entry, entry.session, rollback ? 'ROLLBACK' : 'COMMIT');
    if (!done.ok) return done;
    return { ok: true, state: this.txState(tab.id) };
  }

  /**
   * A grid Submit into the console tab's open transaction (plan ruling): `SAVEPOINT`, the planned
   * statements (each exactly one row), `RELEASE SAVEPOINT` on the tab's own session, held busy like
   * a run; any failure runs `ROLLBACK TO SAVEPOINT`, so the Submit is all-or-nothing without
   * touching the user's own work. Null when the tab is not a console of that data source with an
   * open transaction, or its session is gone (the Submit then fails and runs nothing). Bounded by
   * the changeset timeout through the console stop path: after a KILL the savepoint is rolled back
   * and the answer is the timeout; when that can't be done or the session went, the answer is
   * `closed` and the loss is reported.
   */
  async applyInTransaction(
    tabId: string, dataSourceId: string, plan: { statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } },
  ): Promise<DbChangesetResponse | null> {
    const tab = this.deps.tab(tabId);
    const entry = this.sessions.get(tabId);
    if (tab?.kind !== 'console' || tab.dataSourceId !== dataSourceId || entry?.dataSourceId !== dataSourceId || !entry.txOpen) return null;
    if (this.active.has(tabId)) return gridFailed(null, MESSAGES.busy);
    const session = entry.session;
    if (!session?.isOpen()) return null;

    let active = this.begin(tab, randomUUID(), NO_SINK);
    active.sinkGone = true;
    const deadline = setTimeout(() => { void this.stop(active, 'timeout'); }, this.changesetTimeoutMs);
    deadline.unref?.();
    const redact = (err: unknown) => describeDbError(err, entry.password);
    /** The session is still the tab's, open: the transaction (if the flags say so) is still there. */
    const alive = () => this.sessions.get(tabId) === entry && entry.session === session && session.isOpen();
    /** The transaction ended under a statement that succeeded: nothing more may run (it could autocommit). */
    let ended = false;
    /**
     * One statement of the Submit. Once stopped (the deadline, a close) nothing more runs: the
     * stop's KILL may have missed (the statement finished first), and a stopped run has no bound
     * left. With `inTx`, a statement after which the transaction is no longer open fails, so the
     * Submit never commits anything.
     */
    const exec = async (sql: string, params: unknown[] = [], inTx = true): Promise<DbRunOutcome> => {
      if (active.stop) throw new Error(MESSAGES.cancelled);
      const t0 = Date.now();
      const { outcome, failure } = await this.runOn(active, dataSourceId, session, sql, params, NO_ROWS);
      // The state follows the flags like any statement's; a lost session is dropped (and reported).
      await this.afterRun(active, entry, session, sql, outcome, t0);
      if (failure !== undefined || !outcome) throw failure ?? new Error(MESSAGES.closed);
      if (inTx && !entry.txOpen && alive()) {
        ended = true;
        throw new Error(CHANGESET_MESSAGES.txRolledBack);
      }
      return outcome;
    };
    /** Undoes the Submit's part of the transaction; false when that couldn't be done (the session is then dropped). */
    const rollBackToSavepoint = async (): Promise<{ ok: boolean; txGone: boolean }> => {
      try {
        await exec(`ROLLBACK TO SAVEPOINT ${GRID_SAVEPOINT}`, [], false);
        return { ok: true, txGone: !entry.txOpen };
      } catch (err) {
        if (alive() && !active.stop && (err as { errno?: unknown } | null)?.errno === ER_SP_DOES_NOT_EXIST) return { ok: true, txGone: true };
        // The Submit's rows may still sit in the transaction: never leave them there. Dropping the
        // session rolls the whole transaction back, and the loss is reported.
        this.dropSession(tabId, session);
        return { ok: false, txGone: true };
      }
    };
    try {
      try {
        await exec(`SAVEPOINT ${GRID_SAVEPOINT}`);
      } catch (err) {
        if (!alive() || (active.stop && active.stop !== 'timeout')) return gridFailed(null, CHANGESET_MESSAGES.closed);
        // Nothing of the Submit ran: no savepoint to roll back to.
        if (active.stop) return gridFailed(null, withTxGone(CHANGESET_MESSAGES.timeout, !entry.txOpen));
        if (ended) return gridFailed(null, CHANGESET_MESSAGES.txRolledBack);
        return gridFailed(null, withTxGone(redact(err), !entry.txOpen));
      }
      let bad: { change: number | null; error: string } | null = await applyPlanned(exec, plan.statements, redact);
      if (!bad) {
        try {
          await exec(`RELEASE SAVEPOINT ${GRID_SAVEPOINT}`);
        } catch (err) {
          bad = { change: null, error: redact(err) };
        }
      }
      if (!bad) {
        // It all ran (a stop that came too late does not undo it), unless the session went meanwhile.
        if (!alive()) return gridFailed(null, CHANGESET_MESSAGES.closed);
        const { updates, inserts, deletes } = plan.counts;
        // exec checked after each statement that the transaction is still open.
        return { kind: 'applied', updated: updates, inserted: inserts, deleted: deletes, inTransaction: true };
      }
      if (active.stop) {
        // A close path, or the kill fallback destroyed the session: MySQL rolled it all back (reported as lost).
        if (!alive()) return gridFailed(null, CHANGESET_MESSAGES.closed);
        if (active.stop !== 'timeout') {
          this.dropSession(tabId, session);
          return gridFailed(null, CHANGESET_MESSAGES.closed);
        }
        if (!entry.txOpen) return gridFailed(null, withTxGone(CHANGESET_MESSAGES.timeout, true));
        // The KILL landed: the transaction is still open with the Submit's rows in it (F12).
        // The deadline has fired, so the rollback runs as a fresh step with its own bound.
        clearTimeout(deadline);
        const stopped = active;
        active = this.begin(tab, randomUUID(), NO_SINK);
        active.sinkGone = true;
        this.finish(stopped);
        const undone = await rollBackToSavepoint();
        return gridFailed(null, undone.ok && !active.stop ? withTxGone(CHANGESET_MESSAGES.timeout, undone.txGone) : CHANGESET_MESSAGES.closed);
      }
      if (!alive()) return gridFailed(null, CHANGESET_MESSAGES.closed);
      const undone = await rollBackToSavepoint();
      if (!undone.ok) return gridFailed(null, CHANGESET_MESSAGES.closed);
      return gridFailed(bad.change, ended ? CHANGESET_MESSAGES.txRolledBack : withTxGone(bad.error, undone.txGone));
    } finally {
      clearTimeout(deadline);
      this.finish(active);
    }
  }

  async closeTab(tabId: string): Promise<void> {
    this.last.delete(tabId);
    await this.closeSession(tabId);
    this.manual.delete(tabId);
    this.txSeq.delete(tabId);
  }

  async closeForDataSource(dataSourceId: string): Promise<void> {
    const tabs = new Set<string>();
    for (const [tabId, e] of this.sessions) if (e.dataSourceId === dataSourceId) tabs.add(tabId);
    for (const [tabId, a] of this.active) if (a.dataSourceId === dataSourceId) tabs.add(tabId);
    await Promise.all([...tabs].map((t) => this.closeSession(t)));
  }

  /** `quiet` (quit): a transaction lost here is not reported (the quit dialog asked already). */
  async closeAll(opts: { quiet?: boolean } = {}): Promise<void> {
    const tabs = new Set([...this.sessions.keys(), ...this.active.keys()]);
    this.last.clear();
    await Promise.all([...tabs].map((t) => this.closeSession(t, opts.quiet === true)));
  }

  // ---- internals ----

  /**
   * The checks every tab action shares (run, mode, Commit / Roll back): the tab exists (a
   * console when `consoleOnly`), a console's owner is the caller's window, nothing runs on it,
   * and its data source exists.
   */
  private target(tabId: string, windowId: string, consoleOnly: boolean): { tab: DbTab; ds: DataSourceLike } | { error: string } {
    const tab = this.deps.tab(tabId);
    if (!tab || (consoleOnly && tab.kind !== 'console')) return { error: MESSAGES.tabNotFound };
    if (tab.kind === 'console') {
      const owner = this.deps.ownerOf(tab.id);
      if (owner !== undefined && owner !== windowId) return { error: MESSAGES.otherWindow };
    }
    if (this.active.has(tab.id)) return { error: MESSAGES.busy };
    const ds = this.deps.dataSource(tab.dataSourceId);
    if (!ds) return { error: MESSAGES.dataSourceNotFound };
    return { tab, ds };
  }

  /**
   * One transaction statement (SET autocommit, COMMIT, ROLLBACK) on the tab's open session,
   * held busy like a run, under the console timeout and stop path; never classified.
   */
  private async control(tab: DbTab, ds: DataSourceLike, entry: SessionEntry, session: DbSession, sql: string): Promise<{ ok: true } | { ok: false; error: string }> {
    // A fresh run id: a cancel for some run never matches it; a close still stops it.
    const active = this.begin(tab, randomUUID(), NO_SINK);
    active.sinkGone = true;
    const t0 = Date.now();
    entry.committing = sql === 'COMMIT';
    try {
      const { outcome, failure } = await this.runOn(active, ds.id, session, sql, [], NO_ROWS);
      const rolledBack = await this.afterRun(active, entry, session, sql, outcome, t0);
      if (failure !== undefined || !outcome) return { ok: false, error: withTxGone(this.failureMessage(active, failure, entry.password), rolledBack) };
      return { ok: true };
    } finally {
      entry.committing = false;
      this.finish(active);
    }
  }

  private setManual(tabId: string, manual: boolean): void {
    if (manual) this.manual.add(tabId);
    else this.manual.delete(tabId);
  }

  private txChanged(tabId: string): void {
    // Grows by at least one, and never falls behind the clock (seqBase).
    this.lastSeq = Math.max(this.lastSeq + 1, Date.now());
    this.txSeq.set(tabId, this.lastSeq);
    this.deps.onTxState?.(tabId, this.txState(tabId));
  }

  /**
   * After a console statement: the flags it reported, else (failed, stopped) a probe. A probe
   * that fails or stalls destroys the session (its queued `DO 0` would block the next run);
   * the caller then drops it, which reports an open transaction as lost. A statement that ran
   * and starts a new transaction while one was open (BEGIN, … AND CHAIN) restarts `since`.
   * True when the server closed a transaction that was open (the session stays).
   */
  private async readTx(
    tabId: string, entry: SessionEntry, session: DbSession, reported: DbTxFlags | null, t0: number, sql: string, ran: boolean,
  ): Promise<boolean> {
    if (this.sessions.get(tabId) !== entry || entry.session !== session) return false;
    let flags = reported;
    if (!flags && session.isOpen()) {
      try {
        flags = await session.probeTx();
      } catch {
        session.destroy();
        return false;
      }
    }
    if (!flags || this.sessions.get(tabId) !== entry || !session.isOpen()) return false;
    const wasOpen = entry.txOpen;
    const manual = !flags.autocommit;
    const restarted = ran && wasOpen && flags.inTransaction && restartsTransaction(sql);
    const changed = manual !== this.manual.has(tabId) || flags.inTransaction !== entry.txOpen || restarted;
    // The mode follows the session's AUTOCOMMIT: a typed SET autocommit moves it (and survives a reopen).
    this.setManual(tabId, manual);
    if (flags.inTransaction !== entry.txOpen || restarted) {
      entry.txOpen = flags.inTransaction;
      entry.txSince = flags.inTransaction ? t0 : null;
    }
    if (changed) this.txChanged(tabId);
    return wasOpen && !flags.inTransaction;
  }

  /**
   * The one place a tab forgets a session (drop, close, replace, idle, gone). With a transaction
   * open MySQL rolls it back: the state closes and, unless quiet, the loss is reported.
   */
  private retire(tabId: string, entry: SessionEntry, quiet = false): void {
    if (this.sessions.get(tabId) === entry) this.sessions.delete(tabId);
    this.disarm(entry);
    if (!entry.txOpen) return;
    entry.txOpen = false;
    entry.txSince = null;
    this.txChanged(tabId);
    if (!quiet) this.deps.onTxLost?.(tabId, entry.dataSourceId, ...(entry.committing ? [{ duringCommit: true }] : []));
  }

  /**
   * Only reads are re-run or exported: a write (even a confirmed prod one that returned rows)
   * never runs again without its own confirmation, and so neither read-only nor the prod
   * confirmation can be bypassed here (F6).
   */
  private servable(paged: Paged): boolean {
    // A table tab's base holds the user's filter: classified again too.
    if (paged.table) return classifyStatement(paged.table.base) === 'read';
    // Classified again at serve time. A read is the one kind that a read-only source and a prod
    // source (as they are now, after any edit since the run) both allow without asking.
    return classifyStatement(paged.sql) === 'read';
  }

  /**
   * A console statement re-runs in the session's current schema and settings: only the session
   * it ran on, unchanged since (no reopen, no USE / SET), gives the same rows. A table tab's
   * SELECT names its schema, so any session serves it.
   */
  /** `SELECT DATABASE()` on the session; undefined when it can't be read (export then says out of date). */
  private async currentSchema(session: DbSession, dataSourceId: string, active: Active): Promise<string | null | undefined> {
    if (!session.isOpen()) return undefined;
    let value: unknown;
    let got = false;
    try {
      await session.run('SELECT DATABASE()', [], {
        columns: () => {},
        row: (values) => {
          if (!got) { value = values[0]; got = true; }
          return true;
        },
      }, (threadId) => this.killQuery(dataSourceId, threadId, !active.closing));
    } catch {
      return undefined;
    }
    if (!got) return undefined;
    if (value === null) return null;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    return typeof value === 'string' ? value : undefined;
  }

  private sameSession(tabId: string, paged: Paged): boolean {
    if (!paged.ranOn) return true;
    const entry = this.sessions.get(tabId);
    return !!entry?.session?.isOpen() && entry.gen === paged.ranOn.gen && entry.epoch === paged.ranOn.epoch;
  }

  private begin(tab: DbTab, runId: string, sink: DbResultSink): Active {
    const active: Active = {
      tabId: tab.id, console: tab.kind === 'console', runId, dataSourceId: tab.dataSourceId, sink, sinkGone: false,
      stop: null, closing: false, running: null, killing: Promise.resolve(), timer: null,
    };
    this.active.set(tab.id, active);
    const entry = this.sessions.get(tab.id);
    if (entry) this.disarm(entry);
    return active;
  }

  private finish(active: Active): void {
    if (active.timer) clearTimeout(active.timer);
    if (this.active.get(active.tabId) === active) this.active.delete(active.tabId);
    const entry = this.sessions.get(active.tabId);
    if (entry) this.arm(active.tabId, entry);
  }

  private emit(active: Active, e: DbResultEvent): void {
    if (active.sinkGone) return;
    try {
      active.sink.emit(e);
    } catch {
      // A broken sink must not break the run's bookkeeping.
    }
  }

  private async execute(active: Active, ds: DataSourceLike, planned: Planned[]): Promise<void> {
    let index = 0;
    try {
      for (index = 0; index < planned.length; index++) {
        const p = planned[index];
        const outcome = await this.statement(active, ds, index, p, 0);
        if (!outcome) return;
        if (outcome.kind === 'rows') this.record(active, index, { ...p, rowCount: outcome.rowCount, hasMore: outcome.hasMore, ranOn: p.table ? null : outcome.ranOn });
        if (active.stop) {
          // The last statement finished before the stop took effect: nothing left to cancel.
          if (index + 1 < planned.length) this.emit(active, { runId: active.runId, index: index + 1, type: 'error', message: this.stopMessage(active.stop) });
          return;
        }
      }
    } catch (err) {
      this.emit(active, { runId: active.runId, index, type: 'error', message: this.redact(err, ds.id) });
    } finally {
      this.emit(active, { runId: active.runId, type: 'end', cancelled: active.stop === 'cancel' });
      this.finish(active);
    }
  }

  private async executeMore(active: Active, ds: DataSourceLike, index: number, paged: Paged, last: LastRun): Promise<void> {
    try {
      const p: Planned = paged.table ? { sql: tablePage(paged.table.base, paged.rowCount), params: [], table: paged.table } : paged;
      const outcome = await this.statement(active, ds, index, p, paged.rowCount);
      if (outcome?.kind === 'rows' && this.last.get(active.tabId) === last) {
        last.results.set(index, { ...paged, rowCount: outcome.rowCount, hasMore: outcome.hasMore });
      }
    } catch (err) {
      this.emit(active, { runId: active.runId, index, type: 'error', message: this.redact(err, ds.id) });
    } finally {
      this.finish(active);
    }
  }

  /**
   * An error that did not come through a session (primary-key lookup, catch-alls), password
   * redacted. The password is read through `resolve`; when that throws there is none to leak.
   */
  private redact(err: unknown, dataSourceId: string): string {
    let password: string | null = null;
    try {
      password = this.deps.resolve(dataSourceId)?.password ?? null;
    } catch {
      // Keychain unreadable: nothing to redact with.
    }
    return describeDbError(err, password);
  }

  private record(active: Active, index: number, paged: Paged): void {
    const last = this.last.get(active.tabId);
    if (last?.runId === active.runId) last.results.set(index, paged);
  }

  private stopMessage(reason: StopReason): string {
    return reason === 'cancel' ? MESSAGES.cancelled : timeoutMessage(this.timeoutMs);
  }

  /**
   * One statement: columns (not on Load more), rows in ≤ 1 MB chunks, then done / ok, or one
   * error. `loaded` rows were sent already: a console re-run skips them, a table page starts
   * at that OFFSET. Returns null when the script must stop (error, cancel, timeout).
   */
  private async statement(
    active: Active, ds: DataSourceLike, index: number, p: Planned, loaded: number,
  ): Promise<{ kind: 'rows'; rowCount: number; hasMore: boolean; ranOn: SessionMark } | { kind: 'ok' } | null> {
    const { runId } = active;
    const paging = loaded > 0;
    if (active.stop) {
      this.emit(active, { runId, index, type: 'error', message: this.stopMessage(active.stop) });
      return null;
    }
    let session: DbSession;
    let password: string | null;
    try {
      // A table tab runs the user's filter: always on a READ ONLY session.
      ({ session, password } = await this.sessionFor(active.tabId, ds, ds.readOnly || !!p.table, active.console));
    } catch (err) {
      this.emit(active, { runId, index, type: 'error', message: active.stop ? this.stopMessage(active.stop) : (err as Error).message });
      return null;
    }
    if (active.stop) {
      this.emit(active, { runId, index, type: 'error', message: this.stopMessage(active.stop) });
      return null;
    }
    const entry = this.sessions.get(active.tabId);
    const ranOn: SessionMark = { gen: entry?.gen ?? -1, epoch: entry?.epoch ?? -1, schema: entry ? entry.schema : undefined };

    const t0 = Date.now();
    const skip = p.table ? 0 : loaded;
    let seen = 0;
    let sent = 0;
    let hasMore = false;
    const chunks = new ChunkBuffer((rows, offset) => this.emit(active, { runId, index, type: 'rows', offset, rows }), loaded, CHUNK_CAP_BYTES);
    const sink: DbRowSink = {
      columns: (columns) => {
        if (paging) return;
        // A table tab shows its unpaged SELECT, the same text export gets (statementOf).
        const sql = p.table ? p.table.base : p.sql;
        // A top-level set operation may mix in rows of other tables (a filter can close its own
        // parenthesis), whatever table the column metadata names: never editable.
        this.emit(active, { runId, index, type: 'columns', sql, columns, ...(hasSetOperation(sql) ? { notEditable: 'set-operation' as const } : {}) });
      },
      row: (values) => {
        if (seen < skip) {
          seen++;
          return true;
        }
        if (sent >= RESULT_PAGE) {
          hasMore = true;
          // A table page is bounded by LIMIT 501: drop the extra row rather than KILL (which
          // destroys a session behind RDS Proxy). A console statement is stopped here, unless
          // stopping would cost the session (no KILL by id: it is destroyed) or the transaction
          // open on it (a failed KILL destroys it too): then the rest is drained and dropped,
          // bounded by the console timeout (I1).
          if (p.table || !session.canKill || entry?.txOpen === true) return true;
          return false;
        }
        chunks.push(values.map(encodeCell));
        sent++;
        return true;
      },
    };

    // A COMMIT in flight: a connection lost under it may have committed (Minor 2).
    const committing = active.console && !!entry && isCommit(p.sql);
    if (committing) entry!.committing = true;
    let rolledBack: boolean;
    let ran: { outcome: DbRunOutcome | null; failure: unknown };
    try {
      ran = await this.runOn(active, ds.id, session, p.sql, p.params, sink);
      rolledBack = await this.afterRun(active, entry, session, p.sql, ran.outcome, t0);
    } finally {
      if (committing) entry!.committing = false;
    }
    const { outcome, failure } = ran;

    if (failure !== undefined || !outcome) {
      // A statement the server answered by rolling the open transaction back (a deadlock) says so (I2).
      this.emit(active, { runId, index, type: 'error', message: withTxGone(this.failureMessage(active, failure, password), rolledBack) });
      return null;
    }
    if (outcome.kind === 'ok') {
      // It ran (a stop that came too late does not undo a write): report it.
      this.emit(active, { runId, index, type: 'ok', affectedRows: outcome.affectedRows, info: outcome.info, elapsedMs: Date.now() - t0 });
      return { kind: 'ok' };
    }
    if (active.stop) {
      // A stopped statement's rows are partial (an interrupted SLEEP even returns normally).
      this.emit(active, { runId, index, type: 'error', message: this.stopMessage(active.stop) });
      return null;
    }
    chunks.end();
    const rowCount = loaded + sent;
    this.emit(active, { runId, index, type: 'done', rowCount, hasMore, elapsedMs: Date.now() - t0 });
    return { kind: 'rows', rowCount, hasMore, ranOn };
  }

  /** Runs one statement on `session` under the console timeout; a stop (cancel, timeout, close) kills it. */
  private async runOn(
    active: Active, dataSourceId: string, session: DbSession, sql: string, params: unknown[], sink: DbRowSink,
  ): Promise<{ outcome: DbRunOutcome | null; failure: unknown }> {
    active.running = session;
    active.timer = setTimeout(() => { void this.stop(active, 'timeout'); }, this.timeoutMs);
    active.timer.unref?.();
    let outcome: DbRunOutcome | null = null;
    let failure: unknown;
    try {
      outcome = await session.run(sql, params, sink, (threadId) => this.killQuery(dataSourceId, threadId, !active.closing));
    } catch (err) {
      failure = err;
    }
    clearTimeout(active.timer);
    active.timer = null;
    active.running = null;
    await active.killing;
    return { outcome, failure };
  }

  /**
   * The session's bookkeeping after a statement: epoch and schema, transaction state, a lost
   * session dropped. True when the server closed the console's open transaction under it.
   */
  private async afterRun(
    active: Active, entry: SessionEntry | undefined, session: DbSession, sql: string, outcome: DbRunOutcome | null, t0: number,
  ): Promise<boolean> {
    // Even a failed one: it may have switched the schema before failing (conservative).
    if (entry && entry.session === session && changesSession(sql)) {
      entry.epoch++;
      // Whole export re-runs a later read in the schema it ran in: ask the session which one that is.
      if (switchesSchema(sql)) entry.schema = active.stop ? undefined : await this.currentSchema(session, active.dataSourceId, active);
    }
    const rolledBack = active.console && entry ? await this.readTx(active.tabId, entry, session, outcome?.tx ?? null, t0, sql, outcome !== null) : false;
    // A driver-internal destroy (the kill fallback) fires no onGone: a lost transaction is caught here.
    if (!session.isOpen()) this.dropSession(active.tabId, session);
    return rolledBack;
  }

  private failureMessage(active: Active, failure: unknown, password: string | null): string {
    if (active.stop) return this.stopMessage(active.stop);
    const errno = (failure as { errno?: unknown } | null)?.errno;
    return errno === ER_QUERY_TIMEOUT ? timeoutMessage(this.timeoutMs) : describeDbError(failure, password);
  }

  /** KILL QUERY on the side connection, bounded as a whole (pool acquire included, F10). */
  private killQuery(dataSourceId: string, threadId: number, mayOpen: boolean): Promise<void> {
    return withDeadline(Promise.resolve().then(() => this.deps.kill(dataSourceId, threadId, mayOpen)), this.killTimeoutMs, 'KILL QUERY timed out');
  }

  /**
   * Stops the active statement: KILL QUERY when the session can be killed by id, else (RDS
   * Proxy) or when the kill fails or stalls, destroy the session; the next run opens a new one.
   * A stop before a statement starts is seen by the run loop.
   */
  private stop(active: Active, reason: StopReason): Promise<void> {
    if (active.stop) return active.killing;
    active.stop = reason;
    if (active.timer) clearTimeout(active.timer);
    active.timer = null;
    const session = active.running;
    if (!session) return active.killing;
    if (!session.canKill || !session.isOpen()) {
      this.dropSession(active.tabId, session);
      return active.killing;
    }
    active.killing = this.killQuery(active.dataSourceId, session.threadId, !active.closing).catch(() => {
      this.dropSession(active.tabId, session);
    });
    return active.killing;
  }

  /** The tab's open session, or a new one. Throws OpenError with a user-safe message. */
  private async sessionFor(
    tabId: string, ds: DataSourceLike, readOnly: boolean, isConsole: boolean,
  ): Promise<{ session: DbSession; password: string | null }> {
    const existing = this.sessions.get(tabId);
    if (existing?.session) {
      if (existing.session.isOpen() && existing.dataSourceId === ds.id && existing.readOnly === readOnly) {
        return { session: existing.session, password: existing.password };
      }
      this.retire(tabId, existing);
      void existing.session.close();
    }

    let opts: DbConnectOptions | null;
    try {
      opts = this.deps.resolve(ds.id);
    } catch {
      throw new OpenError(MESSAGES.secretUnavailable);
    }
    if (!opts) throw new OpenError(MESSAGES.dataSourceNotFound);
    const entry: SessionEntry = {
      gen: this.nextGen++, dataSourceId: ds.id, readOnly, epoch: 0, schema: null, password: opts.password, session: null, idle: null,
      txOpen: false, txSince: null, committing: false,
    };
    this.sessions.set(tabId, entry);
    let session: DbSession;
    try {
      session = await this.deps.driver.openSession(opts, {
        maxExecutionMs: this.timeoutMs,
        readOnly,
        // A console reopens in the tab's mode; a table tab, and a read-only source (no switch
        // there), always autocommit.
        ...(isConsole ? { autocommit: readOnly || !this.manual.has(tabId) } : {}),
        onGone: () => { if (this.sessions.get(tabId) === entry) this.retire(tabId, entry); },
      });
    } catch (err) {
      if (this.sessions.get(tabId) === entry) this.sessions.delete(tabId);
      throw new OpenError(describeDbError(err, opts.password));
    }
    if (this.sessions.get(tabId)?.gen !== entry.gen) {
      // Closed while opening (closeTab / closeForDataSource / closeAll): never cached (F8).
      void session.close();
      throw new OpenError(MESSAGES.closed);
    }
    entry.session = session;
    return { session, password: entry.password };
  }

  /** Forgets and destroys a session that is gone or can no longer be trusted. */
  private dropSession(tabId: string, session: DbSession): void {
    const entry = this.sessions.get(tabId);
    if (entry?.session === session) this.retire(tabId, entry);
    session.destroy();
  }

  /** Stops what runs on the tab, then closes its session (or abandons its pending open). */
  private async closeSession(tabId: string, quiet = false): Promise<void> {
    const entry = this.sessions.get(tabId);
    if (entry) this.retire(tabId, entry, quiet);
    const active = this.active.get(tabId);
    if (active) {
      active.closing = true;
      await this.stop(active, 'cancel');
    }
    if (entry?.session) await entry.session.close();
  }

  private arm(tabId: string, entry: SessionEntry): void {
    this.disarm(entry);
    // Never while its transaction is open: closing would roll it back.
    if (!entry.session || this.active.has(tabId) || entry.txOpen) return;
    const timer = setTimeout(() => {
      if (this.sessions.get(tabId) !== entry || this.active.has(tabId) || entry.txOpen) return;
      this.retire(tabId, entry);
      void entry.session?.close();
    }, this.idleMs);
    timer.unref?.();
    entry.idle = timer;
  }

  private disarm(entry: SessionEntry): void {
    if (entry.idle) clearTimeout(entry.idle);
    entry.idle = null;
  }
}

/** COMMIT / ROLLBACK … AND CHAIN: ends the transaction and starts the next at once. */
const AND_CHAIN_RE = /^\s*(?:COMMIT|ROLLBACK)\b(?:\s+WORK)?\s+AND\s+CHAIN\b/i;

/** Does `sql` start a new transaction in place of an open one (BEGIN, START TRANSACTION, … AND CHAIN)? */
function restartsTransaction(sql: string): boolean {
  return AND_CHAIN_RE.test(sql) || (isTransactionControl(sql) && startsTransaction(sql));
}

function gridFailed(change: number | null, error: string): DbChangesetResponse {
  return { kind: 'failed', change, error };
}

/** A grid failure whose transaction the server rolled back says so. */
function withTxGone(error: string, txGone: boolean): string {
  return txGone ? `${error} ${CHANGESET_MESSAGES.txRolledBack}` : error;
}
