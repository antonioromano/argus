import type { Socket } from 'socket.io';
import type {
  ClientToServerEvents, DbFetchMoreRequest, DbRunAck, DbRunRequest, DbSimpleAck, DbTableQuery, DbTxAck, DbTxEndRequest, DbTxModeRequest,
  ServerToClientEvents,
} from '@argus/shared';
import { MESSAGES, type ConsoleService, type DbResultSink } from '../services/db/ConsoleService.js';
import { FILTER_MAX_CHARS, MAX_STATEMENTS_PER_RUN, RUN_STATEMENTS_MAX_BYTES } from '../services/db/limits.js';
import { MAX_IDENT_CHARS } from '../services/db/classify.js';
import { RENDERER_ONLY, type DbRendererGate } from '../middleware/dbRendererGate.js';

type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

export interface DbSocketDeps {
  /** The per-launch renderer secret, checked once at handshake (`socket.data.dbRenderer`). */
  rendererGate: Pick<DbRendererGate, 'allows'>;
  /** The Databases beta flag, read live on every event. */
  isEnabled(): boolean;
  consoles: Pick<ConsoleService, 'run' | 'fetchMore' | 'cancel' | 'dropSink' | 'setTxMode' | 'endTx'>;
}

export const BETA_OFF = 'Databases are a beta feature that is switched off.';
const INVALID = 'Couldn’t read the request. Reload the window and try again.';
/** Same words as the renderer's runLimitError (client/src/app/database/sqlStatements.ts). */
const TOO_LONG = 'This script is too long to run in one go. Split it into smaller runs.';
const RUN_FAILED = 'Couldn’t run the statements. Try again.';
const MORE_FAILED = 'Couldn’t load more rows. Try again.';
const TX_FAILED = 'Couldn’t update the transaction. Try again.';

/** Same id rules as the /api/databases routes: tab and run ids are UUIDs, window ids may hold `_`. */
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const WINDOW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);
const isWindowId = (v: unknown): v is string => typeof v === 'string' && WINDOW_ID_RE.test(v);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A table tab's query: absent, or `{ filter?, orderBy? }` with a string filter of at most
 * FILTER_MAX_CHARS (whitespace only → none) and a 1–64 character column sorted `asc` / `desc`.
 * A fresh object; null when malformed.
 */
function parseTableQuery(t: unknown): DbTableQuery | null {
  if (!isRecord(t)) return null;
  const out: DbTableQuery = {};
  if (t.filter !== undefined) {
    if (typeof t.filter !== 'string' || t.filter.length > FILTER_MAX_CHARS) return null;
    if (t.filter.trim() !== '') out.filter = t.filter;
  }
  if (t.orderBy !== undefined) {
    const o = t.orderBy;
    if (!isRecord(o) || typeof o.column !== 'string' || (o.dir !== 'asc' && o.dir !== 'desc')) return null;
    const chars = [...o.column].length;
    if (chars < 1 || chars > MAX_IDENT_CHARS) return null;
    out.orderBy = { column: o.column, dir: o.dir };
  }
  return out;
}

function parseRun(p: unknown): Parsed<DbRunRequest> {
  if (!isRecord(p) || !isId(p.tabId) || !isWindowId(p.windowId) || !isId(p.runId)) return { ok: false, error: INVALID };
  if (p.confirmed !== undefined && typeof p.confirmed !== 'boolean') return { ok: false, error: INVALID };
  let statements: string[] | undefined;
  if (p.statements !== undefined) {
    if (!Array.isArray(p.statements)) return { ok: false, error: INVALID };
    if (p.statements.length > MAX_STATEMENTS_PER_RUN) return { ok: false, error: MESSAGES.tooMany };
    for (const s of p.statements) if (typeof s !== 'string') return { ok: false, error: INVALID };
    if (Buffer.byteLength(JSON.stringify(p.statements), 'utf8') > RUN_STATEMENTS_MAX_BYTES) return { ok: false, error: TOO_LONG };
    statements = [...(p.statements as string[])];
  }
  let table: DbTableQuery | undefined;
  if (p.table !== undefined) {
    const parsed = parseTableQuery(p.table);
    if (!parsed) return { ok: false, error: INVALID };
    table = parsed;
  }
  // A fresh object: nothing the client added beyond the protocol reaches the service. The prod
  // confirmation is stateless: only a literal `true` on this very request confirms.
  const value: DbRunRequest = { tabId: p.tabId, windowId: p.windowId, runId: p.runId, statements, confirmed: p.confirmed === true };
  if (table) value.table = table;
  return { ok: true, value };
}

function parseFetchMore(p: unknown): Parsed<DbFetchMoreRequest> {
  if (!isRecord(p) || !isId(p.tabId) || !isId(p.runId)) return { ok: false, error: INVALID };
  const { index } = p;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= MAX_STATEMENTS_PER_RUN) {
    return { ok: false, error: INVALID };
  }
  return { ok: true, value: { tabId: p.tabId, runId: p.runId, index } };
}

function parseTxMode(p: unknown): Parsed<DbTxModeRequest> {
  if (!isRecord(p) || !isId(p.tabId) || !isWindowId(p.windowId) || typeof p.manual !== 'boolean') return { ok: false, error: INVALID };
  return { ok: true, value: { tabId: p.tabId, windowId: p.windowId, manual: p.manual } };
}

/** `action` is exactly 'commit' or 'rollback': anything else is refused, never read as either. */
function parseTxEnd(p: unknown): Parsed<DbTxEndRequest> {
  if (!isRecord(p) || !isId(p.tabId) || !isWindowId(p.windowId)) return { ok: false, error: INVALID };
  if (p.action !== 'commit' && p.action !== 'rollback') return { ok: false, error: INVALID };
  // `since`, when present: the open transaction answered about, a finite number or null.
  const since = p.since;
  if (since !== undefined && since !== null && !(typeof since === 'number' && Number.isFinite(since))) return { ok: false, error: INVALID };
  // Stateless prod confirmation, as for db:run: only a literal `true` on this very request confirms.
  return {
    ok: true,
    value: { tabId: p.tabId, windowId: p.windowId, action: p.action, confirmed: p.confirmed === true, ...(since !== undefined ? { since } : {}) },
  };
}

/** An ack that is always callable, answers at most once, and never throws into the socket. */
function once<A>(ack: unknown): (a: A) => void {
  let done = false;
  return (a) => {
    if (done || typeof ack !== 'function') return;
    done = true;
    try { (ack as (a: A) => void)(a); } catch { /* a broken ack must not kill the socket */ }
  };
}

type DbSocketData = { exposedRequest?: boolean; dbRenderer?: boolean } | undefined;
/** Only a literal `true` recorded at handshake: the socket presented the renderer secret. */
const isRenderer = (socket: TypedSocket): boolean => (socket.data as DbSocketData)?.dbRenderer === true;

/**
 * Beta Databases console events, for one socket. Attached only to sockets known to be on this
 * Mac (`socket.data.exposedRequest === false`; missing counts as exposed). A local socket that
 * did not present the renderer secret at handshake (`socket.data.dbRenderer !== true`: any
 * process but the Argus window) gets handlers that only refuse, and the service is never
 * called for it. Every event also re-checks the flag and refuses while the beta is off.
 * Results go to this socket alone through its one sink: never a room, never `io.emit`. When
 * the socket goes away its runs are cancelled.
 */
export function attachDbSocketHandlers(socket: TypedSocket, deps: DbSocketDeps): void {
  if ((socket.data as DbSocketData)?.exposedRequest !== false) return;
  if (!isRenderer(socket)) {
    socket.on('db:run', (_payload: unknown, rawAck?: unknown) => { once<DbRunAck>(rawAck)({ ok: false, error: RENDERER_ONLY }); });
    socket.on('db:fetch-more', (_payload: unknown, rawAck?: unknown) => { once<DbSimpleAck>(rawAck)({ ok: false, error: RENDERER_ONLY }); });
    socket.on('db:cancel', () => { /* refused: not the app window */ });
    socket.on('db:tx-mode', (_payload: unknown, rawAck?: unknown) => { once<DbTxAck>(rawAck)({ ok: false, error: RENDERER_ONLY }); });
    socket.on('db:tx-end', (_payload: unknown, rawAck?: unknown) => { once<DbTxAck>(rawAck)({ ok: false, error: RENDERER_ONLY }); });
    return;
  }
  const sink: DbResultSink = { emit: (e) => { socket.emit('db:result', e); } };

  socket.on('db:run', async (payload: unknown, rawAck?: unknown) => {
    const ack = once<DbRunAck>(rawAck);
    if (!isRenderer(socket)) { ack({ ok: false, error: RENDERER_ONLY }); return; }
    if (!deps.isEnabled()) { ack({ ok: false, error: BETA_OFF }); return; }
    const req = parseRun(payload);
    if (!req.ok) { ack({ ok: false, error: req.error }); return; }
    try {
      ack(await deps.consoles.run(req.value, sink));
    } catch (err) {
      console.error('[db] run failed:', (err as Error)?.name ?? 'Error');
      ack({ ok: false, error: RUN_FAILED });
    }
  });

  socket.on('db:fetch-more', async (payload: unknown, rawAck?: unknown) => {
    const ack = once<DbSimpleAck>(rawAck);
    if (!isRenderer(socket)) { ack({ ok: false, error: RENDERER_ONLY }); return; }
    if (!deps.isEnabled()) { ack({ ok: false, error: BETA_OFF }); return; }
    const req = parseFetchMore(payload);
    if (!req.ok) { ack({ ok: false, error: req.error }); return; }
    try {
      ack(await deps.consoles.fetchMore(req.value, sink));
    } catch (err) {
      console.error('[db] load more failed:', (err as Error)?.name ?? 'Error');
      ack({ ok: false, error: MORE_FAILED });
    }
  });

  socket.on('db:cancel', async (payload: unknown) => {
    if (!isRenderer(socket)) return;
    if (!deps.isEnabled()) return;
    if (!isRecord(payload) || !isId(payload.tabId) || !isId(payload.runId)) return;
    try {
      await deps.consoles.cancel(payload.tabId, payload.runId);
    } catch (err) {
      console.error('[db] cancel failed:', (err as Error)?.name ?? 'Error');
    }
  });

  /** Auto / Manual, Commit / Roll back: acked with the tab's new state (never broadcast from here). */
  const txEvent = <T>(parse: (p: unknown) => Parsed<T>, call: (req: T) => Promise<DbTxAck>, what: string) =>
    async (payload: unknown, rawAck?: unknown): Promise<void> => {
      const ack = once<DbTxAck>(rawAck);
      if (!isRenderer(socket)) { ack({ ok: false, error: RENDERER_ONLY }); return; }
      if (!deps.isEnabled()) { ack({ ok: false, error: BETA_OFF }); return; }
      const req = parse(payload);
      if (!req.ok) { ack({ ok: false, error: req.error }); return; }
      try {
        ack(await call(req.value));
      } catch (err) {
        console.error(`[db] ${what} failed:`, (err as Error)?.name ?? 'Error');
        ack({ ok: false, error: TX_FAILED });
      }
    };
  socket.on('db:tx-mode', txEvent(parseTxMode, (req) => deps.consoles.setTxMode(req), 'transaction mode'));
  socket.on('db:tx-end', txEvent(parseTxEnd, (req) => deps.consoles.endTx(req), 'ending the transaction'));

  // Not gated by the beta: a socket leaving must always stop its statements and free their sessions.
  socket.on('disconnect', () => {
    try { deps.consoles.dropSink(sink); } catch (err) { console.error('[db] dropping runs failed:', (err as Error)?.name ?? 'Error'); }
  });
}
