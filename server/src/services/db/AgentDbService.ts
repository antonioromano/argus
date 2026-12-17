import type {
  DataSource, DataSourceColor, DbAgentActivity, DbEngine, DbHistoryEntry, DbObjectInfo, DbPage, DbSchemaInfo,
  DbTableDetail, DbWriteApprovalRequest, DbWriteDecision,
} from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbPool, DbRunOutcome, DbSession } from './drivers/types.js';
import { DbConnectError, type ConnectionManager } from './ConnectionManager.js';
import type { DbHistoryService } from './DbHistoryService.js';
import * as realIntrospect from './introspect.js';
import { effectiveAgentAccess } from './agentAccess.js';
import { AgentResultCollector, type AgentRows } from './agentResult.js';
import { classifyStatement, MAX_IDENT_CHARS, type StatementKind } from './classify.js';
import { describeDbError } from './connectOptions.js';
import { withDeadline } from './deadline.js';
import { AGENT_MAX_CONCURRENT_PER_SOURCE, AGENT_MAX_SQL_CHARS, AGENT_TIMEOUT_MS, KILL_TIMEOUT_MS } from './limits.js';

/** The Argus session an MCP db tool call comes from. `signal` fires when the call is cancelled. */
export interface AgentCaller { sessionId: string; name: string; signal?: AbortSignal }

/** A data source as an agent sees it: never its host, user, password or SSH hop. */
export interface AgentDataSource {
  id: string; name: string; engine: DbEngine; color: DataSourceColor;
  access: 'read' | 'readwrite';
  writesNeedApproval: boolean;
}

export type AgentDescribe =
  | { level: 'schemas'; schemas: DbPage<DbSchemaInfo> }
  | { level: 'objects'; schema: string; tables: DbPage<DbObjectInfo>; views: DbPage<DbObjectInfo> }
  | { level: 'table'; schema: string; table: string; detail: DbTableDetail };

export type AgentRunResult =
  | ({ kind: 'rows'; elapsedMs: number } & AgentRows)
  | { kind: 'ok'; affectedRows: number; info: string; elapsedMs: number };

/** Message is safe to show the agent (no secret, no internals). */
export class AgentDbError extends Error {
  /** Why an approved write didn't run, short enough for the user's toast (`notRunReason`). */
  readonly reason?: string;
  constructor(message: string, reason?: string) {
    super(message);
    this.name = 'AgentDbError';
    this.reason = reason;
  }
}

/** The toast's short reasons for an approved write that didn't run (no statement, no secret). */
export const NOT_RUN_REASONS = {
  changed: 'the data source changed while it waited',
  busy: 'too many agent statements were running on it',
  cancelled: 'it was cancelled',
  secret: 'Argus couldn’t read its password from the Keychain',
  connect: 'Argus couldn’t connect to it',
  other: 'it couldn’t start',
} as const;

const notRunReason = (err: unknown): string => {
  if (!(err instanceof AgentDbError)) return NOT_RUN_REASONS.other;
  if (err.reason) return err.reason;
  if (err.message === AGENT_MESSAGES.cancelled) return NOT_RUN_REASONS.cancelled;
  // openSource: the source went, or agent access was turned off.
  if (err.message === AGENT_MESSAGES.notFound) return NOT_RUN_REASONS.changed;
  return NOT_RUN_REASONS.other;
};

export const AGENT_MESSAGES = {
  disabled: 'Databases are turned off in Argus.',
  notFound: 'No data source with that id is open to agents. Call db_list to see the ones you can use.',
  readOnlyAccess: (name: string) => `Agent access to "${name}" is read only.`,
  readOnlySource: (name: string) => `"${name}" is a read-only data source, so nothing can change it.`,
  notRead: 'db_query only runs statements that read data. Use db_execute to change data.',
  sqlRequired: 'sql is required.',
  sqlTooLong: `sql is longer than ${AGENT_MAX_SQL_CHARS} characters.`,
  badName: 'schema and table must be 1 to 64 characters.',
  tableNeedsSchema: 'table needs schema.',
  busy: 'Too many agent statements are running on this data source. Try again when one finishes.',
  busyAfterApproval: (name: string) =>
    `The write to "${name}" was approved, but ${AGENT_MAX_CONCURRENT_PER_SOURCE} agent statements are already running on it, so it didn’t run. Try again when one finishes.`,
  noApprovalUi: 'Argus can’t show an approval card right now, so this write to a prod data source can’t run.',
  changedWhileWaiting: (name: string) => `Agent access to "${name}" changed while the statement waited for approval. Nothing ran.`,
  timeout: 'Stopped after 60 s (agent statement timeout).',
  cancelled: 'Cancelled.',
  secretUnavailable: "Couldn't read this data source's password from the Keychain.",
} as const;

/** MySQL ER_QUERY_TIMEOUT: the session's max_execution_time fired (same cap as the client timer). */
const ER_QUERY_TIMEOUT = 3024;

type WriteGate = (req: DbWriteApprovalRequest, signal?: AbortSignal) => Promise<DbWriteDecision>;

export interface AgentDbDeps {
  isEnabled: () => boolean;
  dataSources: () => DataSource[];
  /** May throw (Keychain); carries `ssh` for an SSH source. */
  resolve: (id: string) => DbConnectOptions | null;
  /** The wiring's single tunnel-wrapped driver (G1), never mysqlDriver directly. */
  driver: Pick<DbDriver, 'openSession'>;
  connections: Pick<ConnectionManager, 'use'>;
  /** KILL QUERY on the side connection. `mayOpen` false (a close path): only on a pool that is still open (F2). */
  kill: (dataSourceId: string, threadId: number, mayOpen: boolean) => Promise<void>;
  history: Pick<DbHistoryService, 'append'>;
  /** Electron's DB write gate; undefined when no approval UI is attached. Read at call time. */
  requestWrite: () => WriteGate | undefined;
  /** An agent write that ran, or an approved one that didn't (the renderer toasts both). */
  onWrite: (a: DbAgentActivity) => void;
  introspect?: Pick<typeof realIntrospect, 'listSchemas' | 'listObjects' | 'describeTable'>;
  timeoutMs?: number;
  killTimeoutMs?: number;
}

type StopReason = 'cancel' | 'timeout';

/** One query / execute call, from its first await to its end. `closeAll` reaches it here. */
interface Call {
  dataSourceId: string;
  /** Fires on the caller's abort and on a close: withdraws an approval card, stops the statement. */
  abort: AbortController;
  /** Stopped by a close (beta off, quit, the source changed or went): the kill never opens a pool. */
  closing: boolean;
  stop: StopReason | null;
  /** The session while its statement runs. */
  running: DbSession | null;
  killing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Settles when the call has ended (session closed, history written). */
  done: Promise<void>;
  /** The statement was sent: from here an error is the statement's own, not a refusal. */
  started: boolean;
}

type Tool = 'query' | 'execute';

const isName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= MAX_IDENT_CHARS;
const fail = (message: string, reason?: string): never => { throw new AgentDbError(message, reason); };

/**
 * The MCP db tools' access to data sources. Every call checks the beta and the source's effective
 * agent access (the stricter of Agent access and Read only; an Off source answers like an unknown
 * id), and a prod write checks both again after its approval card. Each statement gets its own
 * session (READ ONLY unless it is a write that may run), at most AGENT_MAX_CONCURRENT_PER_SOURCE
 * at once per source, with the statement timeout starting when the statement starts. Results are
 * capped (AgentResultCollector), errors redacted, and each statement that reached the database is
 * recorded in the history (a failing history write never changes the answer).
 */
export class AgentDbService {
  private readonly deps: AgentDbDeps;
  private readonly timeoutMs: number;
  private readonly killTimeoutMs: number;
  private readonly introspect: Pick<typeof realIntrospect, 'listSchemas' | 'listObjects' | 'describeTable'>;
  private readonly calls = new Set<Call>();
  /** Statements and describes in flight per source (AGENT_MAX_CONCURRENT_PER_SOURCE). */
  private readonly runningPerSource = new Map<string, number>();
  /** closeAll calls in progress: every new call is refused meanwhile. */
  private closingAll = 0;
  /** closeForDataSource calls in progress, per source: new calls on it are refused meanwhile. */
  private readonly closingSources = new Map<string, number>();
  /** closeAll ran while the beta was on (quit): nothing starts again. A beta-off close needs no flag. */
  private shutDown = false;

  constructor(deps: AgentDbDeps) {
    this.deps = deps;
    this.timeoutMs = deps.timeoutMs ?? AGENT_TIMEOUT_MS;
    this.killTimeoutMs = deps.killTimeoutMs ?? KILL_TIMEOUT_MS;
    this.introspect = deps.introspect ?? realIntrospect;
  }

  list(): AgentDataSource[] {
    if (!this.deps.isEnabled()) fail(AGENT_MESSAGES.disabled);
    const out: AgentDataSource[] = [];
    for (const ds of this.deps.dataSources()) {
      const access = effectiveAgentAccess(ds);
      if (access === 'off') continue;
      out.push({
        id: ds.id, name: ds.name, engine: ds.engine, color: ds.color, access,
        writesNeedApproval: ds.color === 'prod' && access === 'readwrite',
      });
    }
    return out;
  }

  async describe(caller: AgentCaller, dataSourceId: string, schema?: string, table?: string): Promise<AgentDescribe> {
    this.admit(dataSourceId);
    if (table !== undefined && schema === undefined) fail(AGENT_MESSAGES.tableNeedsSchema);
    if (schema !== undefined && !isName(schema)) fail(AGENT_MESSAGES.badName);
    if (table !== undefined && !isName(table)) fail(AGENT_MESSAGES.badName);
    if (caller.signal?.aborted) fail(AGENT_MESSAGES.cancelled);
    // A describe takes a slot like a statement, so an agent can't hammer the shared metadata pool.
    this.takeSlot(dataSourceId, AGENT_MESSAGES.busy);
    const { call, end } = this.register(caller, dataSourceId);
    try {
      return await this.describeOn(call, dataSourceId, schema, table);
    } finally {
      end();
    }
  }

  private async describeOn(call: Call, dataSourceId: string, schema?: string, table?: string): Promise<AgentDescribe> {
    const intro = this.introspect;
    // The slot is given back when the pool work settles, even when the caller stopped waiting.
    const work = this.deps.connections.use(dataSourceId, async (pool: DbPool): Promise<AgentDescribe | null> => {
      if (schema === undefined) return { level: 'schemas', schemas: await intro.listSchemas(pool, 0) };
      if (table === undefined) {
        const tables = await intro.listObjects(pool, schema, 'table', 0);
        const views = await intro.listObjects(pool, schema, 'view', 0);
        return { level: 'objects', schema, tables, views };
      }
      const detail = await intro.describeTable(pool, schema, table);
      return detail ? { level: 'table', schema, table, detail } : null;
    });
    void work.finally(() => this.releaseSlot(dataSourceId)).catch(() => {});
    let result: AgentDescribe | null;
    try {
      const got = await abortable(work, call.abort.signal);
      if (got === null && call.abort.signal.aborted) fail(AGENT_MESSAGES.cancelled);
      result = got;
    } catch (err) {
      if (err instanceof AgentDbError) throw err;
      // ConnectionManager's errors are already user-safe (password redacted) (F4).
      if (err instanceof DbConnectError) throw new AgentDbError(err.status === 404 ? AGENT_MESSAGES.notFound : err.message);
      throw new AgentDbError(describeDbError(err, null));
    }
    if (!result) fail(`No table "${schema}"."${table}".`);
    return result!;
  }

  query(caller: AgentCaller, dataSourceId: string, sql: string): Promise<AgentRunResult> {
    return this.run(caller, dataSourceId, sql, 'query');
  }

  execute(caller: AgentCaller, dataSourceId: string, sql: string): Promise<AgentRunResult> {
    return this.run(caller, dataSourceId, sql, 'execute');
  }

  /**
   * Beta off and shutdown (G5): destroys every in-flight agent session (the server rolls back),
   * withdraws waiting approvals through their abort, and resolves when all are closed. Calls keep
   * refusing with `disabled` while the beta is off.
   */
  async closeAll(): Promise<void> {
    if (this.deps.isEnabled()) this.shutDown = true;
    this.closingAll++;
    try {
      await this.closeWhere(() => true);
    } finally {
      this.closingAll--;
    }
  }

  /** The source changed (read only, target, password), went, or lost its tunnel: stop its statements. */
  async closeForDataSource(dataSourceId: string): Promise<void> {
    this.closingSources.set(dataSourceId, (this.closingSources.get(dataSourceId) ?? 0) + 1);
    try {
      await this.closeWhere((c) => c.dataSourceId === dataSourceId);
    } finally {
      const n = (this.closingSources.get(dataSourceId) ?? 1) - 1;
      if (n > 0) this.closingSources.set(dataSourceId, n);
      else this.closingSources.delete(dataSourceId);
    }
  }

  // ---- internals ----

  private async closeWhere(pred: (c: Call) => boolean): Promise<void> {
    const hit = [...this.calls].filter(pred);
    for (const c of hit) {
      c.closing = true;
      c.abort.abort();
    }
    await Promise.all(hit.map((c) => c.done));
  }

  /** The beta is on and the source is open to agents, else the refusal (Off reads as unknown). */
  private openSource(id: string): DataSource {
    if (!this.deps.isEnabled()) fail(AGENT_MESSAGES.disabled);
    const ds = this.deps.dataSources().find((d) => d.id === id);
    if (!ds || effectiveAgentAccess(ds) === 'off') fail(AGENT_MESSAGES.notFound);
    return ds!;
  }

  /** `openSource`, and no close (of this source or all) is in progress or has shut the service. */
  private admit(id: string): DataSource {
    const ds = this.openSource(id);
    if (this.shutDown || this.closingAll > 0 || this.closingSources.has(id)) fail(AGENT_MESSAGES.cancelled);
    return ds;
  }

  /** One slot of the source's AGENT_MAX_CONCURRENT_PER_SOURCE, or `busyMessage`. */
  private takeSlot(id: string, busyMessage: string): void {
    const busy = this.runningPerSource.get(id) ?? 0;
    if (busy >= AGENT_MAX_CONCURRENT_PER_SOURCE) fail(busyMessage);
    this.runningPerSource.set(id, busy + 1);
  }

  private releaseSlot(id: string): void {
    const n = (this.runningPerSource.get(id) ?? 1) - 1;
    if (n > 0) this.runningPerSource.set(id, n);
    else this.runningPerSource.delete(id);
  }

  /** Tracks a call so a close reaches it: its abort follows the caller's. `end` in a finally. */
  private register(caller: AgentCaller, dataSourceId: string): { call: Call; end: () => void } {
    let finish!: () => void;
    const call: Call = {
      dataSourceId, abort: new AbortController(), closing: false, stop: null, running: null,
      killing: Promise.resolve(), timer: null, started: false, done: new Promise<void>((r) => { finish = r; }),
    };
    const onCallerAbort = () => call.abort.abort();
    caller.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const onAbort = () => { void this.stop(call, 'cancel'); };
    call.abort.signal.addEventListener('abort', onAbort, { once: true });
    this.calls.add(call);
    const end = () => {
      caller.signal?.removeEventListener('abort', onCallerAbort);
      call.abort.signal.removeEventListener('abort', onAbort);
      if (call.timer) clearTimeout(call.timer);
      this.calls.delete(call);
      finish();
    };
    return { call, end };
  }

  private async run(caller: AgentCaller, dataSourceId: string, sql: string, tool: Tool): Promise<AgentRunResult> {
    const ds = this.admit(dataSourceId);
    if (typeof sql !== 'string' || sql.trim() === '') fail(AGENT_MESSAGES.sqlRequired);
    if (sql.length > AGENT_MAX_SQL_CHARS) fail(AGENT_MESSAGES.sqlTooLong);
    const kind = classifyStatement(sql);
    if (tool === 'query' && kind !== 'read') fail(AGENT_MESSAGES.notRead);
    // db_execute on read access refuses only writes; its reads run READ ONLY (F11).
    const writes = tool === 'execute' && kind === 'write';
    if (writes && effectiveAgentAccess(ds) !== 'readwrite') {
      fail(ds.readOnly ? AGENT_MESSAGES.readOnlySource(ds.name) : AGENT_MESSAGES.readOnlyAccess(ds.name));
    }
    if (caller.signal?.aborted) fail(AGENT_MESSAGES.cancelled);

    const { call, end } = this.register(caller, dataSourceId);
    try {
      if (!(writes && ds.color === 'prod')) return await this.runApproved(caller, call, ds, sql, kind, !writes, false);
      await this.approve(caller, call, ds, sql);
      try {
        const target = this.recheck(ds);
        return await this.runApproved(caller, call, target, sql, kind, false, true);
      } catch (err) {
        // The card vanished as if it ran: tell the user it didn't, not only the agent.
        if (!call.started) this.emitActivity({ dataSourceName: ds.name, sessionName: caller.name, notRun: notRunReason(err) });
        throw err;
      }
    } finally {
      end();
    }
  }

  /**
   * Waits for the user's approval card; returns only once it is approved. The caller then reads
   * the source again (`recheck`).
   */
  private async approve(caller: AgentCaller, call: Call, ds: DataSource, sql: string): Promise<void> {
    const gate = this.deps.requestWrite();
    if (!gate) fail(AGENT_MESSAGES.noApprovalUi);
    const req: DbWriteApprovalRequest = {
      dataSourceId: ds.id, dataSourceName: ds.name, target: targetOf(ds), statement: sql,
      requester: { sessionId: caller.sessionId, name: caller.name },
    };
    let decision: DbWriteDecision | null;
    try {
      decision = await abortable(Promise.resolve().then(() => gate!(req, call.abort.signal)), call.abort.signal);
    } catch {
      // A gate that fails is no approval.
      decision = call.abort.signal.aborted ? null : { ok: false, error: AGENT_MESSAGES.noApprovalUi };
    }
    if (!decision) {
      // Withdrawn by a close (the source changed or went, beta off): say why when it is the source.
      if (call.closing) this.recheck(ds);
      fail(AGENT_MESSAGES.cancelled);
    }
    if (!decision!.ok) {
      const error = decision!.error;
      await this.record(caller, ds.id, sql, 'write', { outcome: 'denied', error });
      fail(error);
    }
  }

  /**
   * After the approval wait: the source as it is now, still writable at the same target. Anything
   * that changed what may run (access, read only, the target, the source itself, the beta) means
   * nothing runs.
   */
  private recheck(before: DataSource): DataSource {
    const now = this.openSource(before.id);
    if (effectiveAgentAccess(now) !== 'readwrite' || !sameTarget(before, now)) {
      fail(AGENT_MESSAGES.changedWhileWaiting(before.name), NOT_RUN_REASONS.changed);
    }
    return now;
  }

  /** `approved`: a prod write the user approved (a slot is taken only now, after the card). */
  private async runApproved(
    caller: AgentCaller, call: Call, ds: DataSource, sql: string, kind: StatementKind, readOnly: boolean, approved: boolean,
  ): Promise<AgentRunResult> {
    if (call.abort.signal.aborted) fail(AGENT_MESSAGES.cancelled);
    if (approved && (this.runningPerSource.get(ds.id) ?? 0) >= AGENT_MAX_CONCURRENT_PER_SOURCE) {
      // The user approved it: say so, and record it (the card was real, nothing ran).
      const error = AGENT_MESSAGES.busyAfterApproval(ds.name);
      await this.record(caller, ds.id, sql, kind, { outcome: 'error', error });
      fail(error, NOT_RUN_REASONS.busy);
    }
    this.takeSlot(ds.id, AGENT_MESSAGES.busy);
    try {
      return await this.openAndRun(caller, call, ds, sql, kind, readOnly, approved);
    } finally {
      this.releaseSlot(ds.id);
    }
  }

  /**
   * After the session opened (which can take seconds): the source is read again, with no await
   * before the statement starts. An agent-access-only edit closes nothing (G13), so this is where
   * a lowered access, a recolor to prod, read only or a delete during the open is caught.
   */
  private afterOpen(before: DataSource, readOnly: boolean, approved: boolean): DataSource {
    const now = this.openSource(before.id);
    const changed = () => fail(AGENT_MESSAGES.changedWhileWaiting(before.name), NOT_RUN_REASONS.changed);
    if (!sameTarget(before, now)) changed();
    if (!readOnly) {
      if (effectiveAgentAccess(now) !== 'readwrite') changed();
      if (now.color === 'prod' && !approved) changed();
    }
    return now;
  }

  private async openAndRun(
    caller: AgentCaller, call: Call, ds: DataSource, sql: string, kind: StatementKind, readOnly: boolean, approved: boolean,
  ): Promise<AgentRunResult> {
    let opts: DbConnectOptions | null;
    try {
      opts = this.deps.resolve(ds.id);
    } catch {
      return fail(AGENT_MESSAGES.secretUnavailable, NOT_RUN_REASONS.secret);
    }
    if (!opts) fail(AGENT_MESSAGES.notFound);
    const password = opts!.password;

    let session: DbSession;
    try {
      session = await this.deps.driver.openSession(opts!, { maxExecutionMs: this.timeoutMs, readOnly });
    } catch (err) {
      const aborted = call.abort.signal.aborted;
      const error = aborted ? AGENT_MESSAGES.cancelled : describeDbError(err, password);
      await this.record(caller, ds.id, sql, kind, { outcome: 'error', error });
      return fail(error, aborted ? NOT_RUN_REASONS.cancelled : NOT_RUN_REASONS.connect);
    }
    try {
      if (call.abort.signal.aborted) {
        await this.record(caller, ds.id, sql, kind, { outcome: 'error', error: AGENT_MESSAGES.cancelled });
        return fail(AGENT_MESSAGES.cancelled);
      }
      // Synchronous from here to session.run: nothing can change the source in between.
      const now = this.afterOpen(ds, readOnly, approved);
      return await this.runOn(caller, call, now, session, password, sql, kind);
    } finally {
      if (session.isOpen()) await session.close();
    }
  }

  private async runOn(
    caller: AgentCaller, call: Call, ds: DataSource, session: DbSession, password: string | null, sql: string, kind: StatementKind,
  ): Promise<AgentRunResult> {
    const collector = new AgentResultCollector();
    const t0 = Date.now();
    call.running = session;
    call.started = true;
    // The timeout starts with the statement, never during the approval wait.
    call.timer = setTimeout(() => { void this.stop(call, 'timeout'); }, this.timeoutMs);
    call.timer.unref?.();
    let outcome: DbRunOutcome | null = null;
    let failure: unknown;
    try {
      // The SQL goes as it is, with no parameters (G4): a `?` in it is text.
      outcome = await session.run(sql, [], collector, (threadId) => this.killQuery(call, threadId));
    } catch (err) {
      failure = err;
    }
    clearTimeout(call.timer);
    call.timer = null;
    call.running = null;
    await call.killing;
    const elapsedMs = Date.now() - t0;

    if (failure !== undefined || !outcome) {
      const errno = (failure as { errno?: unknown } | null)?.errno;
      const error = call.stop
        ? stopMessage(call.stop)
        : errno === ER_QUERY_TIMEOUT ? AGENT_MESSAGES.timeout : describeDbError(failure, password);
      await this.record(caller, ds.id, sql, kind, { outcome: 'error', error });
      return fail(error);
    }
    if (outcome.kind === 'ok') {
      // It ran (a stop that came too late does not undo a write): report it.
      await this.record(caller, ds.id, sql, kind, { outcome: 'ok', affectedRows: outcome.affectedRows });
      if (kind === 'write') this.emitActivity({ dataSourceName: ds.name, sessionName: caller.name, affectedRows: outcome.affectedRows });
      return { kind: 'ok', affectedRows: outcome.affectedRows, info: outcome.info, elapsedMs };
    }
    if (call.stop) {
      // A stopped statement's rows are partial (an interrupted SLEEP even returns normally).
      const error = stopMessage(call.stop);
      await this.record(caller, ds.id, sql, kind, { outcome: 'error', error });
      return fail(error);
    }
    const rows = collector.result();
    await this.record(caller, ds.id, sql, kind, { outcome: 'ok', rowCount: rows.rowCount });
    return { kind: 'rows', elapsedMs, ...rows };
  }

  /** The renderer's toast; a failing listener never fails the call. */
  private emitActivity(a: DbAgentActivity): void {
    try {
      this.deps.onWrite(a);
    } catch (err) {
      console.warn('[db] agent activity event failed:', (err as Error).message);
    }
  }

  /** KILL QUERY on the side connection, bounded as a whole; a close path never opens a pool (F2). */
  private killQuery(call: Call, threadId: number): Promise<void> {
    return withDeadline(
      Promise.resolve().then(() => this.deps.kill(call.dataSourceId, threadId, !call.closing)),
      this.killTimeoutMs, 'KILL QUERY timed out',
    );
  }

  /**
   * ConsoleService.stop's rule: KILL QUERY when the session can be killed by id, else (RDS Proxy)
   * or when the kill fails or stalls, destroy the session (the server rolls back). A stop before
   * the statement starts is seen by the run.
   */
  private stop(call: Call, reason: StopReason): Promise<void> {
    if (call.stop) return call.killing;
    call.stop = reason;
    if (call.timer) clearTimeout(call.timer);
    call.timer = null;
    const session = call.running;
    if (!session) return call.killing;
    if (!session.canKill || !session.isOpen()) {
      session.destroy();
      return call.killing;
    }
    call.killing = this.killQuery(call, session.threadId).catch(() => { session.destroy(); });
    return call.killing;
  }

  /**
   * One history entry. Never fails the call (only the error's message is logged), and skipped
   * once the source is gone, so a late append can't bring back entries its delete removed.
   */
  private async record(
    caller: AgentCaller, dataSourceId: string, sql: string, kind: StatementKind,
    r: Pick<DbHistoryEntry, 'outcome'> & Partial<Pick<DbHistoryEntry, 'rowCount' | 'affectedRows' | 'error'>>,
  ): Promise<void> {
    if (!this.deps.dataSources().some((d) => d.id === dataSourceId)) return;
    try {
      await this.deps.history.append({
        dataSourceId, source: 'agent', sessionId: caller.sessionId, sessionName: caller.name, sql, kind, ...r,
      });
    } catch (err) {
      console.warn('[db] agent history write failed:', err instanceof Error ? err.message : String(err));
    }
  }
}

const stopMessage = (reason: StopReason): string => (reason === 'timeout' ? AGENT_MESSAGES.timeout : AGENT_MESSAGES.cancelled);

/** `name (host[/database])`, as the approval card shows it. */
function targetOf(ds: DataSource): string {
  return `${ds.name} (${ds.host}${ds.database ? `/${ds.database}` : ''})`;
}

/** The statement runs where the card said it would. */
function sameTarget(a: DataSource, b: DataSource): boolean {
  return a.host === b.host && a.port === b.port && (a.database ?? '') === (b.database ?? '') && a.user === b.user
    && JSON.stringify(a.ssh ?? null) === JSON.stringify(b.ssh ?? null);
}

/** `p`, or null as soon as `signal` fires. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
