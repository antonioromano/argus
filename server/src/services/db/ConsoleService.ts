import type {
  DataSource, DbFetchMoreRequest, DbResultEvent, DbRunAck, DbRunRequest, DbSimpleAck, DbTab, DbTableDetail, DbTableQuery,
} from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbRowSink, DbRunOutcome, DbSession } from './drivers/types.js';
import { classifyStatement, hasSetOperation, isTransactionControl, quoteIdent } from './classify.js';
import { describeDbError } from './connectOptions.js';
import { withDeadline } from './deadline.js';
import { ChunkBuffer, encodeCell } from './resultEncoding.js';
import {
  CONSOLE_TIMEOUT_MS, EMIT_CAP_BYTES, KILL_TIMEOUT_MS, MAX_STATEMENTS_PER_RUN, RESULT_PAGE, SESSION_IDLE_MS,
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
} as const;

/** A table tab's sort column that the table doesn't have. */
export const notAColumn = (name: string): string => `Can’t sort by ${name}: it isn’t a column of this table.`;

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
}

/** A user-safe message as an Error (session open failures). */
class OpenError extends Error {}

/**
 * Runs console and table-tab statements on one dedicated session per tab (never the metadata
 * pool), streaming results to the issuing sink. Enforces read-only and the prod confirmation
 * with the conservative classifier, stops a result at 501 rows, cancels and times out with
 * KILL QUERY on the side connection (or by destroying a session that can't be killed by id),
 * and pages with Load more (reads only, F6).
 */
export class ConsoleService {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly active = new Map<string, Active>();
  private readonly last = new Map<string, LastRun>();
  private nextGen = 1;
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  private readonly killTimeoutMs: number;

  constructor(private readonly deps: ConsoleServiceDeps) {
    this.timeoutMs = deps.timeoutMs ?? CONSOLE_TIMEOUT_MS;
    this.idleMs = deps.idleMs ?? SESSION_IDLE_MS;
    this.killTimeoutMs = deps.killTimeoutMs ?? KILL_TIMEOUT_MS;
  }

  /** Resolves once the run is accepted or refused; streaming continues through `sink`. */
  async run(req: DbRunRequest, sink: DbResultSink): Promise<DbRunAck> {
    const tab = this.deps.tab(req.tabId);
    if (!tab) return { ok: false, error: MESSAGES.tabNotFound };
    if (tab.kind === 'console') {
      const owner = this.deps.ownerOf(tab.id);
      if (owner !== undefined && owner !== req.windowId) return { ok: false, error: MESSAGES.otherWindow };
    }
    if (this.active.has(tab.id)) return { ok: false, error: MESSAGES.busy };
    const ds = this.deps.dataSource(tab.dataSourceId);
    if (!ds) return { ok: false, error: MESSAGES.dataSourceNotFound };

    let planned: Planned[] | null = null;
    let tableRef: { schema: string; table: string; filter: string | undefined } | null = null;
    if (tab.kind === 'console') {
      const list = req.statements;
      if (!Array.isArray(list) || list.length === 0 || list.some((s) => typeof s !== 'string' || s.trim() === '')) {
        return { ok: false, error: MESSAGES.nothingToRun };
      }
      if (list.length > MAX_STATEMENTS_PER_RUN) return { ok: false, error: MESSAGES.tooMany };
      const writes = list.filter((s) => classifyStatement(s) === 'write');
      if (writes.length > 0 && ds.readOnly) return { ok: false, error: MESSAGES.readOnly };
      // BEGIN, ROLLBACK and savepoints change no data: prod asks only about the rest.
      const asks = writes.filter((s) => !isTransactionControl(s));
      if (asks.length > 0 && ds.color === 'prod' && req.confirmed !== true) {
        return { ok: false, confirm: { target: ds.name, statements: asks } };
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

  async closeTab(tabId: string): Promise<void> {
    this.last.delete(tabId);
    await this.closeSession(tabId);
  }

  async closeForDataSource(dataSourceId: string): Promise<void> {
    const tabs = new Set<string>();
    for (const [tabId, e] of this.sessions) if (e.dataSourceId === dataSourceId) tabs.add(tabId);
    for (const [tabId, a] of this.active) if (a.dataSourceId === dataSourceId) tabs.add(tabId);
    await Promise.all([...tabs].map((t) => this.closeSession(t)));
  }

  async closeAll(): Promise<void> {
    const tabs = new Set([...this.sessions.keys(), ...this.active.keys()]);
    this.last.clear();
    await Promise.all([...tabs].map((t) => this.closeSession(t)));
  }

  // ---- internals ----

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
      tabId: tab.id, runId, dataSourceId: tab.dataSourceId, sink, sinkGone: false,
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
      ({ session, password } = await this.sessionFor(active.tabId, ds, ds.readOnly || !!p.table));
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
          // destroys a session behind RDS Proxy). A console statement is stopped here.
          return !!p.table;
        }
        chunks.push(values.map(encodeCell));
        sent++;
        return true;
      },
    };

    active.running = session;
    active.timer = setTimeout(() => { void this.stop(active, 'timeout'); }, this.timeoutMs);
    active.timer.unref?.();
    let outcome: DbRunOutcome | null = null;
    let failure: unknown;
    try {
      outcome = await session.run(p.sql, p.params, sink, (threadId) => this.killQuery(ds.id, threadId, !active.closing));
    } catch (err) {
      failure = err;
    }
    clearTimeout(active.timer);
    active.timer = null;
    active.running = null;
    await active.killing;
    // Even a failed one: it may have switched the schema before failing (conservative).
    if (entry && entry.session === session && changesSession(p.sql)) {
      entry.epoch++;
      // Whole export re-runs a later read in the schema it ran in: ask the session which one that is.
      if (switchesSchema(p.sql)) entry.schema = active.stop ? undefined : await this.currentSchema(session, ds.id, active);
    }
    if (!session.isOpen()) this.dropSession(active.tabId, session);

    if (failure !== undefined || !outcome) {
      const errno = (failure as { errno?: unknown } | null)?.errno;
      const message = active.stop
        ? this.stopMessage(active.stop)
        : errno === ER_QUERY_TIMEOUT
          ? timeoutMessage(this.timeoutMs)
          : describeDbError(failure, password);
      this.emit(active, { runId, index, type: 'error', message });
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
  private async sessionFor(tabId: string, ds: DataSourceLike, readOnly: boolean): Promise<{ session: DbSession; password: string | null }> {
    const existing = this.sessions.get(tabId);
    if (existing?.session) {
      if (existing.session.isOpen() && existing.dataSourceId === ds.id && existing.readOnly === readOnly) {
        return { session: existing.session, password: existing.password };
      }
      this.sessions.delete(tabId);
      this.disarm(existing);
      void existing.session.close();
    }

    let opts: DbConnectOptions | null;
    try {
      opts = this.deps.resolve(ds.id);
    } catch {
      throw new OpenError(MESSAGES.secretUnavailable);
    }
    if (!opts) throw new OpenError(MESSAGES.dataSourceNotFound);
    const entry: SessionEntry = { gen: this.nextGen++, dataSourceId: ds.id, readOnly, epoch: 0, schema: null, password: opts.password, session: null, idle: null };
    this.sessions.set(tabId, entry);
    let session: DbSession;
    try {
      session = await this.deps.driver.openSession(opts, { maxExecutionMs: this.timeoutMs, readOnly });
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
    if (entry?.session === session) {
      this.sessions.delete(tabId);
      this.disarm(entry);
    }
    session.destroy();
  }

  /** Stops what runs on the tab, then closes its session (or abandons its pending open). */
  private async closeSession(tabId: string): Promise<void> {
    const entry = this.sessions.get(tabId);
    if (entry) {
      this.sessions.delete(tabId);
      this.disarm(entry);
    }
    const active = this.active.get(tabId);
    if (active) {
      active.closing = true;
      await this.stop(active, 'cancel');
    }
    if (entry?.session) await entry.session.close();
  }

  private arm(tabId: string, entry: SessionEntry): void {
    this.disarm(entry);
    if (!entry.session || this.active.has(tabId)) return;
    const timer = setTimeout(() => {
      if (this.sessions.get(tabId) !== entry || this.active.has(tabId)) return;
      this.sessions.delete(tabId);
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
