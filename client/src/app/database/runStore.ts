import type { Socket } from 'socket.io-client';
import type {
  ClientToServerEvents, DbCell, DbNotEditable, DbResultColumn, DbResultEvent, DbRunAck, DbRunRequest, DbSimpleAck, DbTableQuery, ServerToClientEvents,
} from '@argus/shared';
import { EditStore } from './editStore.js';
import { pendingCount } from './editModel.js';
import { runLimitError } from './sqlStatements.js';

/*
 * Databases beta: the results of a tab's runs, as plain stores (no React; the console and table
 * tabs read them through useSyncExternalStore).
 *
 * One DbRunRegistry per window owns the single `db:result` listener and one RunStore per tab,
 * kept across tab switches. Each run gets a fresh UUID runId; events of any other run are
 * ignored, so a dropped store or a superseded run never changes what is shown.
 *
 * Cells arrive encoded by the server (NULL, plain values, or a DbCellLong for text over 64 KB
 * and any binary value, BIT included, as hex). They are kept exactly as sent.
 *
 * Grid edits (Plan 4): the registry also keeps one EditStore per result of a tab's current run
 * (`editsFor`). A store holds only the edits of that run's rows, so a new runId for the tab
 * disposes the old run's stores; `pendingTabs` lists the tabs with any pending change (the tab
 * strip and the sidebar show a dot).
 *
 * The prod confirmation: when the server answers a run with `confirm`, the store keeps the
 * exact statements it sent and the console text they came from. Only that script can be resent
 * with `confirmed: true`, and any edit to the text (`setText`) discards it first, so a confirmed
 * run never carries a statement the user did not see in the confirmation.
 *
 * A table tab runs with `runTable(query)` (its filter and server sort); the store keeps the last
 * query the server accepted (`lastTable`) so Refresh and the reload after a Submit run the same one.
 */

/** A table tab's filter text, in characters (pinned to the server's by scripts/check-dep-sync.mjs). */
export const FILTER_MAX_CHARS = 4096;

export interface StatementResult {
  index: number;
  sql: string;
  status: 'running' | 'rows' | 'ok' | 'error';
  columns: DbResultColumn[];
  /** The server says the rows can't be edited (a set operation), whatever the columns say. */
  notEditable?: DbNotEditable;
  rows: DbCell[][];
  hasMore: boolean;
  loadingMore: boolean;
  affectedRows?: number;
  info?: string;
  /** The error of the statement; for a `rows` result, the error of its last Load more. */
  message?: string;
  elapsedMs?: number;
}

/** A prod run the server asked to confirm, pinned to what was on screen. */
export interface PendingConfirm {
  /** The data source name, for the sheet. */
  target: string;
  /** The writes the server listed. */
  writes: string[];
  /** The whole script that was sent; a confirmed resend carries exactly this. */
  statements: string[];
  /** The console text the script was split from (null when the store was never given one). */
  text: string | null;
  /** A statement of the run commits the console's open transaction (I4). */
  commitsOpenTx?: boolean;
}

export interface RunState {
  runId: string | null;
  running: boolean;
  cancelled: boolean;
  results: StatementResult[];
  pendingConfirm: PendingConfirm | null;
}

export const EMPTY_RUN: RunState = Object.freeze({
  runId: null, running: false, cancelled: false, results: [], pendingConfirm: null,
}) as RunState;

export const RUN_MESSAGES = {
  busy: 'A statement is already running in this console.',
  disconnected: 'Not connected to Argus. Try again.',
  connectionLost: 'Connection lost.',
  connectionLostMidStatement: 'Connection lost. The statement may have run, so check before you run it again.',
  closed: 'This tab is closed.',
  confirmStale: 'The statements changed after you were asked. Run them again.',
  nothingMore: 'There are no more rows to load.',
} as const;

function blank(index: number, sql = ''): StatementResult {
  return { index, sql, status: 'running', columns: [], rows: [], hasMore: false, loadingMore: false };
}

/** Results with `index` replaced by `fn(current)`, kept ordered by index. */
function update(results: StatementResult[], index: number, fn: (r: StatementResult | undefined) => StatementResult): StatementResult[] {
  const at = results.findIndex((r) => r.index === index);
  if (at >= 0) {
    const next = results.slice();
    next[at] = fn(results[at]);
    return next;
  }
  const next = results.slice();
  let pos = next.findIndex((r) => r.index > index);
  if (pos < 0) pos = next.length;
  next.splice(pos, 0, fn(undefined));
  return next;
}

/**
 * Applies one `db:result` event (pure). A run streams per statement `columns` → `rows`… →
 * `done`, or `ok`, or `error`, then one `end`. A Load more (F7) streams `rows` at the offset
 * already loaded and then `done` with the cumulative count, or `error`; never `columns` or
 * `end`, and it never resets the loaded rows.
 */
export function applyResultEvent(s: RunState, e: DbResultEvent): RunState {
  if (s.runId === null || e.runId !== s.runId) return s;
  if (e.type === 'end') return { ...s, running: false, cancelled: e.cancelled };
  const { index } = e;
  switch (e.type) {
    case 'columns':
      return {
        ...s,
        results: update(s.results, index, (r) => (r && (r.loadingMore || r.rows.length > 0) ? r : {
          ...blank(index, e.sql), columns: e.columns, ...(e.notEditable ? { notEditable: e.notEditable } : {}),
        })),
      };
    case 'rows':
      return {
        ...s,
        results: update(s.results, index, (r) => {
          const cur = r ?? blank(index);
          // One copy of the earlier rows per event; an offset behind what is loaded replaces the tail.
          const keep = Math.min(Math.max(e.offset, 0), cur.rows.length);
          const rows = cur.rows.slice(0, keep);
          for (const row of e.rows) rows.push(row);
          return { ...cur, rows };
        }),
      };
    case 'done':
      return {
        ...s,
        results: update(s.results, index, (r) => ({
          ...(r ?? blank(index)), status: 'rows', hasMore: e.hasMore, loadingMore: false, elapsedMs: e.elapsedMs, message: undefined,
        })),
      };
    case 'ok':
      return {
        ...s,
        results: update(s.results, index, (r) => ({
          ...(r ?? blank(index)), status: 'ok', affectedRows: e.affectedRows, info: e.info, elapsedMs: e.elapsedMs,
        })),
      };
    case 'error':
      return {
        ...s,
        results: update(s.results, index, (r) => {
          // A failed Load more keeps the rows already loaded.
          if (r?.loadingMore) return { ...r, loadingMore: false, message: e.message };
          return { ...(r ?? blank(index)), status: 'error', loadingMore: false, message: e.message };
        }),
      };
    default:
      return s;
  }
}

type DbSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export class RunStore {
  private state: RunState = EMPTY_RUN;
  private readonly listeners = new Set<() => void>();
  /** The console text as last reported by the editor. */
  private text: string | null = null;
  /** Acks still awaited; settled once, by the ack, a lost connection or drop. */
  private readonly pendingAcks = new Set<(a: { ok: false; error: string }) => void>();
  private disposed = false;
  /** The last table query sent (table tabs). */
  private table: DbTableQuery = {};

  private readonly socket: DbSocket;
  /** The tab this store runs for: a whole export names it so the server finds the statement again. */
  readonly tabId: string;
  private readonly windowId: string;
  /** A statement of this store's run answered `ok` (a write or DDL, not a row set). */
  private readonly onWrite: (() => void) | undefined;
  /** A new run starts (its runId is set): the old run's results, and their edits, are gone. */
  private readonly onRunStart: (() => void) | undefined;

  constructor(socket: DbSocket, tabId: string, windowId: string, onWrite?: () => void, onRunStart?: () => void) {
    this.socket = socket;
    this.tabId = tabId;
    this.windowId = windowId;
    this.onWrite = onWrite;
    this.onRunStart = onRunStart;
  }

  getSnapshot = (): RunState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** The editor's text changed: a pending confirmation for other text is discarded. */
  setText(text: string): void {
    this.text = text;
    const p = this.state.pendingConfirm;
    if (p && p.text !== text) this.set({ ...this.state, pendingConfirm: null });
  }

  /**
   * Runs `statements` (a console) or the tab's page query (a table tab, no statements).
   * `confirmed` is honoured only for the exact script of the pending confirmation.
   */
  run(statements?: string[], confirmed = false): Promise<DbRunAck> {
    return this.start(statements, confirmed, undefined);
  }

  /**
   * A table tab's page query with its filter and server sort. Same busy / closed rules as `run`,
   * and the same start (the old run's results and edits go). Remembered once sent.
   */
  runTable(query: DbTableQuery): Promise<DbRunAck> {
    if (query.filter !== undefined && query.filter.length > FILTER_MAX_CHARS) {
      return Promise.resolve({ ok: false, error: `The filter is longer than ${FILTER_MAX_CHARS} characters.` });
    }
    const copy: DbTableQuery = {};
    if (query.filter !== undefined) copy.filter = query.filter;
    if (query.orderBy) copy.orderBy = { column: query.orderBy.column, dir: query.orderBy.dir };
    return this.start(undefined, false, copy);
  }

  /** The table query last accepted: Refresh and the reload after a Submit reuse it. */
  lastTable(): DbTableQuery {
    const q = this.table;
    return { ...(q.filter !== undefined ? { filter: q.filter } : {}), ...(q.orderBy ? { orderBy: { ...q.orderBy } } : {}) };
  }

  private start(statements: string[] | undefined, confirmed: boolean, table: DbTableQuery | undefined): Promise<DbRunAck> {
    if (this.disposed) return Promise.resolve({ ok: false, error: RUN_MESSAGES.closed });
    if (this.busy()) return Promise.resolve({ ok: false, error: RUN_MESSAGES.busy });
    if (confirmed) {
      const p = this.state.pendingConfirm;
      if (!p || !statements || !sameList(p.statements, statements) || p.text !== this.text) {
        if (p) this.set({ ...this.state, pendingConfirm: null });
        return Promise.resolve({ ok: false, error: RUN_MESSAGES.confirmStale });
      }
    }
    if (statements) {
      const tooBig = runLimitError(statements);
      if (tooBig) return Promise.resolve({ ok: false, error: tooBig });
    }
    if (!this.socket.connected) return Promise.resolve({ ok: false, error: RUN_MESSAGES.disconnected });

    const runId = crypto.randomUUID();
    const sent = statements ? [...statements] : undefined;
    const textAtRun = this.text;
    this.onRunStart?.();
    this.set({ runId, running: true, cancelled: false, results: [], pendingConfirm: null });
    const req: DbRunRequest = { tabId: this.tabId, windowId: this.windowId, runId, statements: sent, confirmed };
    if (table) req.table = table;
    return this.request<DbRunAck>((done) => {
      this.socket.emit('db:run', req, done);
    }, (ack) => {
      if (this.state.runId !== runId) return;
      if (ack.ok) {
        // Only an accepted query is kept: Refresh never repeats a refused filter or sort.
        if (table) {
          this.table = table;
          // A new snapshot: what reads lastTable (the filter field, the sort arrows) renders again.
          this.set({ ...this.state });
        }
        return;
      }
      const pendingConfirm = 'confirm' in ack && sent && this.text === textAtRun
        ? {
          target: ack.confirm.target, writes: [...ack.confirm.statements], statements: sent, text: textAtRun,
          ...(ack.confirm.commitsOpenTx ? { commitsOpenTx: true } : {}),
        }
        : null;
      this.set({ ...this.state, runId: null, running: false, pendingConfirm });
    });
  }

  /** Resends the script of the pending confirmation with `confirmed: true`. */
  runConfirmed(): Promise<DbRunAck> {
    const p = this.state.pendingConfirm;
    if (!p) return Promise.resolve({ ok: false, error: RUN_MESSAGES.confirmStale });
    return this.run(p.statements, true);
  }

  dismissConfirm(): void {
    if (this.state.pendingConfirm) this.set({ ...this.state, pendingConfirm: null });
  }

  /** Loads the next page of result `index` of the current run. */
  fetchMore(index: number): Promise<DbSimpleAck> {
    if (this.disposed) return Promise.resolve({ ok: false, error: RUN_MESSAGES.closed });
    const { runId } = this.state;
    const r = this.state.results.find((x) => x.index === index);
    if (this.state.running || r?.loadingMore) return Promise.resolve({ ok: false, error: RUN_MESSAGES.busy });
    if (!runId || !r || r.status !== 'rows' || !r.hasMore) return Promise.resolve({ ok: false, error: RUN_MESSAGES.nothingMore });
    if (!this.socket.connected) return Promise.resolve({ ok: false, error: RUN_MESSAGES.disconnected });

    this.setLoading(index, true);
    return this.request<DbSimpleAck>((done) => {
      this.socket.emit('db:fetch-more', { tabId: this.tabId, runId, index }, done);
    }, (ack) => {
      if (!ack.ok && this.state.runId === runId) this.setLoading(index, false);
    });
  }

  /** Stops the run or Load more in progress, if any. */
  cancel(): void {
    const { runId } = this.state;
    if (!runId || !this.busy()) return;
    this.socket.emit('db:cancel', { tabId: this.tabId, runId });
  }

  /** Registry: one `db:result` event. */
  apply(e: DbResultEvent): void {
    if (this.disposed) return;
    const next = applyResultEvent(this.state, e);
    if (next === this.state) return;
    this.set(next);
    if (e.type === 'ok') this.onWrite?.();
  }

  /** Registry: the socket disconnected. Nothing in flight will answer; settle it all. */
  connectionLost(): void {
    if (this.disposed) return;
    this.settleAcks(RUN_MESSAGES.connectionLost);
    const busy = this.state.running || this.state.results.some((r) => r.loadingMore || r.status === 'running');
    if (!busy) return;
    this.set({
      ...this.state,
      running: false,
      results: this.state.results.map((r) => {
        // A write may have committed before the connection went: say so.
        if (r.status === 'running') return { ...r, status: 'error', loadingMore: false, message: RUN_MESSAGES.connectionLostMidStatement };
        if (r.loadingMore) return { ...r, loadingMore: false, message: RUN_MESSAGES.connectionLost };
        return r;
      }),
    });
  }

  /** Registry: the tab is gone. Stops its run, frees its results, ignores everything after. */
  dispose(): void {
    if (this.disposed) return;
    this.cancel();
    this.disposed = true;
    this.settleAcks(RUN_MESSAGES.closed);
    this.text = null;
    this.state = EMPTY_RUN;
    for (const fn of [...this.listeners]) fn();
    this.listeners.clear();
  }

  private request<A>(send: (done: (a: A) => void) => void, onAck: (a: A) => void): Promise<A> {
    return new Promise<A>((resolve) => {
      let settled = false;
      const fail = (a: { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        this.pendingAcks.delete(fail);
        resolve(a as A);
      };
      this.pendingAcks.add(fail);
      send((a) => {
        if (settled) return;
        settled = true;
        this.pendingAcks.delete(fail);
        if (!this.disposed) onAck(a);
        resolve(a);
      });
    });
  }

  /** A run or a Load more is in flight: a new run would wipe the rows and orphan its events. */
  private busy(): boolean {
    return this.state.running || this.state.results.some((r) => r.loadingMore);
  }

  private settleAcks(error: string): void {
    for (const fail of [...this.pendingAcks]) fail({ ok: false, error });
  }

  private setLoading(index: number, loadingMore: boolean): void {
    this.set({
      ...this.state,
      results: this.state.results.map((r) => (r.index === index ? { ...r, loadingMore, ...(loadingMore ? { message: undefined } : {}) } : r)),
    });
  }

  private set(next: RunState): void {
    this.state = next;
    for (const fn of [...this.listeners]) fn();
  }
}

/** One tab's edit stores: those of its current run, by result index. */
interface TabEdits { runId: string; stores: Map<number, { store: EditStore; off: () => void }> }

const NO_TABS: ReadonlySet<string> = Object.freeze(new Set<string>());

/** One per window: the `db:result` listener, the tabs' run stores and their results' edit stores. */
export class DbRunRegistry {
  private readonly stores = new Map<string, RunStore>();
  private readonly edits = new Map<string, TabEdits>();
  private pending: ReadonlySet<string> = NO_TABS;
  private readonly pendingListeners = new Set<() => void>();
  private readonly onResult = (e: DbResultEvent) => {
    for (const store of this.stores.values()) store.apply(e);
  };
  private readonly onDisconnect = () => {
    for (const store of this.stores.values()) store.connectionLost();
  };

  private readonly socket: DbSocket;
  private readonly windowId: string;
  private readonly onWrite: ((tabId: string, dataSourceId?: string) => void) | undefined;

  /**
   * `onWrite(tabId, dataSourceId?)`: a statement of that tab's run answered `ok` (a write or DDL),
   * or a Submit of one of its results was applied (`EditStore.saved`, with the data source the
   * store was made for: the tab may be closed by then).
   */
  constructor(socket: DbSocket, windowId: string, onWrite?: (tabId: string, dataSourceId?: string) => void) {
    this.socket = socket;
    this.windowId = windowId;
    this.onWrite = onWrite;
    socket.on('db:result', this.onResult);
    socket.on('disconnect', this.onDisconnect);
  }

  /** The tab's store, created on first use and kept until `drop`. */
  storeFor(tabId: string): RunStore {
    let store = this.stores.get(tabId);
    if (!store) {
      // A new run drops the old run's edit stores here, in the action, never in a render.
      store = new RunStore(this.socket, tabId, this.windowId, () => this.onWrite?.(tabId), () => this.disposeEdits(tabId));
      this.stores.set(tabId, store);
    }
    return store;
  }

  /**
   * The pending edits of result `index` of the tab's run `runId`, created on first use. Called in
   * render, so it only looks up or creates: the old run's stores are disposed when the new run
   * starts (RunStore's onRunStart). A runId it hasn't seen without that (no run store) replaces
   * the old stores, which are disposed after the render.
   * `dataSourceId` is bound to the store, so a Submit applied after the tab closed still
   * reaches `onWrite` with it.
   */
  editsFor(tabId: string, runId: string, index: number, dataSourceId?: string): EditStore {
    let tab = this.edits.get(tabId);
    if (tab && tab.runId !== runId) {
      const stale = tab;
      this.edits.delete(tabId);
      tab = undefined;
      queueMicrotask(() => {
        for (const { store, off } of stale.stores.values()) { off(); store.dispose(); }
        this.syncPending();
      });
    }
    if (!tab) {
      tab = { runId, stores: new Map() };
      this.edits.set(tabId, tab);
    }
    const found = tab.stores.get(index);
    if (found) return found.store;
    const store = new EditStore(() => this.onWrite?.(tabId, dataSourceId));
    const off = store.subscribe(() => this.syncPending());
    tab.stores.set(index, { store, off });
    return store;
  }

  /** The pending changes of the given tabs' current runs (every tab when none are given). */
  pendingCount(tabIds?: readonly string[]): number {
    let n = 0;
    for (const [tabId, tab] of this.edits) {
      if (tabIds && !tabIds.includes(tabId)) continue;
      for (const { store } of tab.stores.values()) n += pendingCount(store.getSnapshot().pending);
    }
    return n;
  }

  /** A Submit of one of the given tabs' results is in flight (any tab when none are given). */
  submitting(tabIds?: readonly string[]): boolean {
    for (const [tabId, tab] of this.edits) {
      if (tabIds && !tabIds.includes(tabId)) continue;
      for (const { store } of tab.stores.values()) if (store.getSnapshot().submitting) return true;
    }
    return false;
  }

  /** The tabs with at least one pending change; the same set object until that changes. */
  pendingTabs = (): ReadonlySet<string> => this.pending;

  subscribePending = (fn: () => void): (() => void) => {
    this.pendingListeners.add(fn);
    return () => { this.pendingListeners.delete(fn); };
  };

  drop(tabId: string): void {
    this.disposeEdits(tabId);
    const store = this.stores.get(tabId);
    if (!store) return;
    this.stores.delete(tabId);
    store.dispose();
  }

  dispose(): void {
    this.socket.off('db:result', this.onResult);
    this.socket.off('disconnect', this.onDisconnect);
    for (const tabId of [...this.edits.keys()]) this.disposeEdits(tabId);
    for (const store of this.stores.values()) store.dispose();
    this.stores.clear();
  }

  private disposeEdits(tabId: string): void {
    const tab = this.edits.get(tabId);
    if (!tab) return;
    this.edits.delete(tabId);
    for (const { store, off } of tab.stores.values()) {
      off();
      store.dispose();
    }
    this.syncPending();
  }

  /** Recomputes `pendingTabs`; notifies only when the set of tabs changed. */
  private syncPending(): void {
    const next = new Set<string>();
    for (const [tabId, tab] of this.edits) {
      for (const { store } of tab.stores.values()) {
        if (pendingCount(store.getSnapshot().pending) > 0) { next.add(tabId); break; }
      }
    }
    const cur = this.pending;
    if (next.size === cur.size && [...next].every((id) => cur.has(id))) return;
    this.pending = next.size === 0 ? NO_TABS : next;
    for (const fn of [...this.pendingListeners]) fn();
  }
}
