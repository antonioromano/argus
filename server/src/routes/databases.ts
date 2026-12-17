import express, { Router, type Response } from 'express';
import type {
  DataSource, DataSourceInput, DataSourceListResponse, DataSourceUpdateResponse, DbCellRequest, DbConnectionState, DbObjectKind, DbOpenTabRequest,
  DbHistoryResponse, DbWorkspace, TestConnectionResult,
} from '@argus/shared';
import { asyncHandler } from '../middleware/errorHandler.js';
import { isExposedRequest } from '../middleware/exposure.js';
import { DB_SECRET_HEADER, RENDERER_ONLY, type DbRendererGate } from '../middleware/dbRendererGate.js';
import { stripDataSource, validateDataSource } from '../persistence/DataSourceStore.js';
import { effectiveTlsMode } from '../services/db/tls.js';
import type { DataSourceService } from '../services/db/DataSourceService.js';
import { DbConnectError, SECRET_UNAVAILABLE_MESSAGE, type ConnectionManager } from '../services/db/ConnectionManager.js';
import type { DbTabService } from '../services/db/DbTabService.js';
import type { DbHistoryService } from '../services/db/DbHistoryService.js';
import * as realIntrospect from '../services/db/introspect.js';
import type { ConsoleTextService } from '../services/db/ConsoleTextService.js';
import type { ConsoleService } from '../services/db/ConsoleService.js';
import { fetchCellValue, type CellLookup } from '../services/db/cellValue.js';
import { ExportError, type ExportService } from '../services/db/export/ExportService.js';
import { CHANGESET_BODY_LIMIT, EXPORT_BODY_MAX_BYTES } from '../services/db/limits.js';
import { PARSE_ERROR as CHANGESET_PARSE_ERROR, parseChangeset } from '../services/db/changeset.js';
import type { ChangesetService } from '../services/db/ChangesetService.js';
import type { AgentDbService } from '../services/db/AgentDbService.js';
import type { TestSecrets } from '../services/db/testConnection.js';
import type { TunnelManager } from '../services/db/ssh/TunnelManager.js';

/** Beta Databases wiring. `isEnabled` false → every route 404s. */
export interface DatabaseRouteDeps {
  isEnabled: () => boolean;
  /** The per-launch renderer secret: only the Argus window gets past it (checked after exposure, before the flag). */
  rendererGate: Pick<DbRendererGate, 'allows'>;
  service: Pick<DataSourceService, 'ready' | 'list' | 'get' | 'create' | 'update' | 'remove' | 'resolveSecrets' | 'readArgusKey'>;
  /** Opens its own short-lived tunnel for an SSH source (never the shared ones). */
  testConnection: (ds: DataSource, secrets: TestSecrets) => Promise<TestConnectionResult>;
  connections: Pick<ConnectionManager, 'acquire' | 'use' | 'state' | 'close'>;
  tabs: Pick<DbTabService, 'ready' | 'list' | 'open' | 'close' | 'removeForDataSource'>;
  consoleText: Pick<ConsoleTextService, 'ready' | 'get' | 'save' | 'claim' | 'owners' | 'remove' | 'sweep'>;
  /** Console / table-tab sessions: closed with their tab, and when their data source changes or goes; their transaction state. */
  consoles: Pick<ConsoleService, 'transactions' | 'closeTab' | 'closeForDataSource'>;
  /** Exports to a file: stopped (file removed) when their data source changes or goes. */
  exports: Pick<ExportService, 'start' | 'status' | 'cancel' | 'reveal' | 'closeForDataSource'>;
  /** Grid edits: submitted in one transaction; in-flight ones are stopped (rolled back) when their data source changes or goes. */
  changes: Pick<ChangesetService, 'submit' | 'closeForDataSource'>;
  /** Agent (MCP) statements: stopped when their data source changes, is disconnected or goes (F3). */
  agent: Pick<AgentDbService, 'closeForDataSource'>;
  /**
   * The wiring's SSH tunnels: a data source's close (edit, delete, disconnect) detaches its tunnels
   * first, so a use() during the close dials a fresh one, and ends the detached ones last.
   */
  tunnels: Pick<TunnelManager, 'detach'>;
  /** Agent statement history: read per source, removed with its source, pruned of sources that are gone. */
  history: Pick<DbHistoryService, 'ready' | 'list' | 'removeForDataSource' | 'prune'>;
  /** Data source names of the transactions a crash lost (the wiring's): handed out once, then empty. */
  takeLostAtStartup: () => string[];
  /** Defaults to `services/db/introspect`; tests pass fakes. */
  introspect?: Pick<typeof realIntrospect, 'listSchemas' | 'listObjects' | 'describeTable'>;
  /** After a successful create / update / delete; production wires the gated `db:changed`. */
  onDataSourcesChanged?: () => void;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NOT_FOUND = 'Data source not found.';
/** Schema / table names: decoded by Express, then only ever bound as SQL parameters. */
const isName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 64;
const WINDOW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isWindowId = (v: unknown): v is string => typeof v === 'string' && WINDOW_ID_RE.test(v);
/** Most key columns a cell lookup accepts (MySQL allows 16 per index; this only bounds the body). */
const MAX_KEY_COLUMNS = 64;
const CONSOLE_NOT_FOUND = 'Console not found.';
const CELL_ERRORS: Record<Exclude<CellLookup, object>, [number, string]> = {
  'not-found': [404, 'Row not found.'],
  'no-key': [409, 'This value can’t be looked up: the table has no primary key in this result.'],
  'too-large': [413, 'This value is larger than 16 MB. Export it instead.'],
};

/** A `DbCellRequest` body, or null. Key values are what the grid holds: strings, numbers, NULL. */
function parseCellRequest(body: unknown): DbCellRequest | null {
  const b = body as Partial<DbCellRequest> | null;
  if (!b || typeof b !== 'object' || !isName(b.schema) || !isName(b.table) || !isName(b.column)) return null;
  const key = b.key as unknown;
  if (!key || typeof key !== 'object' || Array.isArray(key)) return null;
  const entries = Object.entries(key as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_KEY_COLUMNS) return null;
  for (const [k, v] of entries) {
    if (!isName(k)) return null;
    if (v !== null && typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) return null;
  }
  // fromEntries defines own properties: a '__proto__' key stays a (missing) column name.
  const out = Object.fromEntries(entries) as DbCellRequest['key'];
  return { schema: b.schema, table: b.table, column: b.column, key: out };
}

/** `?offset=`: absent → 0; anything but one non-negative safe integer → null. */
function parseOffset(raw: unknown): number | null {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** `POST /:id/exports` carries the rows it writes; the app-wide parser skips it (bodyParsers SELF_PARSED). */
export const EXPORT_BODY_LIMIT = EXPORT_BODY_MAX_BYTES;
const EXPORT_NOT_FOUND = 'Export not found.';

/** Canonical JSON: keys sorted, undefined dropped, so two equal objects compare equal as text. */
function canonical(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x as Record<string, unknown>)
        .filter(([, val]) => val !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, sort(val)]));
    }
    return x;
  };
  return JSON.stringify(sort(v) ?? null);
}

/**
 * Does an update change what the open pool, console sessions and exports were made for (ruling
 * G13)? The target and its options, the SSH hop (a new Argus key included), read-only, or a
 * password / passphrase in the body (any value, '' included). Name and color never close anything.
 *
 * The renderer keeps a copy (client/src/app/database/dataSourceForm.ts, pinned with `canonical` by
 * check-dep-sync) to ask before a save that would drop pending grid changes; this one decides.
 */
export function needsReconnect(before: DataSource, after: DataSource, body: DataSourceInput): boolean {
  const carries = (k: 'password' | 'sshPassphrase') => !!body && typeof body === 'object' && Object.hasOwn(body, k);
  // A new Argus key changes `ssh.publicKey`, which the server sets after the body is sent: the
  // renderer's copy can only see the request for one.
  const newArgusKey = after.ssh?.keySource === 'argus' && !!body && typeof body === 'object' && body.regenerateSshKey === true;
  return before.engine !== after.engine || before.host !== after.host || before.port !== after.port
    || before.user !== after.user || (before.database ?? null) !== (after.database ?? null)
    || canonical(before.options) !== canonical(after.options) || canonical(before.ssh) !== canonical(after.ssh)
    || before.readOnly !== after.readOnly || carries('password') || carries('sshPassphrase') || newArgusKey;
}

/** A `DbConnectError` → its status and safe message; anything else is rethrown (generic 500). */
function sendDbError(res: Response, err: unknown): void {
  if (!(err instanceof DbConnectError)) throw err;
  res.status(err.status).json({ error: err.message });
}
const PLACEHOLDER_ID = 'unsaved';

/**
 * The saved secrets a test needs, or null with a 502 already sent: a locked or unavailable Keychain
 * answers the secret-unavailable copy, never the raw error (its text is only logged).
 */
function readSecrets(res: Response, read: () => TestSecrets): TestSecrets | null {
  try {
    return read();
  } catch (err) {
    console.warn('[databases] Keychain read for a test failed:', err instanceof Error ? err.message : String(err));
    res.status(502).json({ error: SECRET_UNAVAILABLE_MESSAGE });
    return null;
  }
}
const TARGET_FIELDS = ['name', 'engine', 'host', 'port', 'user', 'database', 'color', 'readOnly', 'ssh', 'options'] as const;

/**
 * The SSH key and passphrase pair on the hop alone (ruling G3): host, port, user and which key.
 * Public-key auth signs the session id, so a new host key can't relay them; the fingerprint is ignored.
 */
export function sameSshKeyTarget(a: DataSource, b: DataSource): boolean {
  const ssh = (d: DataSource) => (d.ssh ? [d.ssh.host, d.ssh.port, d.ssh.user, d.ssh.keySource ?? 'file', d.ssh.keyPath ?? null] : null);
  return JSON.stringify(ssh(a)) === JSON.stringify(ssh(b));
}

/**
 * True when everything a password could be sent to is unchanged: the DB target, its TLS mode, the
 * SSH hop, and the hop's host key, unless TLS verifies the server (then a new host key can't read it).
 */
export function sameTarget(a: DataSource, b: DataSource): boolean {
  return a.host === b.host && a.port === b.port && a.user === b.user
    && (a.database ?? null) === (b.database ?? null)
    && effectiveTlsMode(a) === effectiveTlsMode(b)
    && sameSshKeyTarget(a, b)
    && ((a.ssh?.hostKeyFingerprint ?? null) === (b.ssh?.hostKeyFingerprint ?? null) || effectiveTlsMode(b) === 'verify');
}

/**
 * `/api/databases` — saved connections, connection tests, live pools, the
 * schema explorer and open tabs. Local-only: the
 * exposure gate runs first and applies whether or not auth is enabled, so a
 * phone over the tunnel can never reach a database. Then the renderer gate:
 * only the Argus window (which holds the per-launch secret) is answered, so an
 * agent in a session can't drive these routes. Responses never carry
 * passwords.
 */
export function createDatabaseRoutes(deps: DatabaseRouteDeps): Router {
  const router = Router();
  const { service, connections, tabs, consoleText, consoles, exports, changes, agent, tunnels, history, takeLostAtStartup } = deps;
  // Consoles, exports, changesets and agent statements stop first, so their KILL QUERY still finds the pool open (it never
  // reopens one on a close path); then the pool closes, and its SSH tunnels last (G5). A dropped socket
  // is the backstop. An edit that changes `connectTimeoutMs` lands here too (needsReconnect compares
  // `options`), so a live tunnel never keeps the old timeout. The tunnels are detached before the
  // first await: a use() that lands meanwhile dials a fresh tunnel instead of opening a pool on one
  // that is about to close (that pool would stay broken).
  const closeDataSource = async (id: string): Promise<void> => {
    const detached = tunnels.detach(id);
    const stopped = await Promise.allSettled([
      consoles.closeForDataSource(id), exports.closeForDataSource(id), changes.closeForDataSource(id), agent.closeForDataSource(id),
    ]);
    try {
      await connections.close(id);
    } finally {
      await detached.close();
    }
    for (const r of stopped) if (r.status === 'rejected') throw r.reason;
  };
  const introspect = deps.introspect ?? realIntrospect;
  const dataSourcesChanged = () => deps.onDataSourcesChanged?.();
  /** The saved data source for a route id, or a 404 already sent. */
  const known = (res: Response, id: string): boolean => {
    if (ID_RE.test(id) && service.get(id)) return true;
    res.status(404).json({ error: NOT_FOUND });
    return false;
  };
  /** A listed console tab (of a data source that still exists), or a 404 already sent. */
  const consoleTab = (res: Response, tabId: string): boolean => {
    const tab = ID_RE.test(tabId) ? tabs.list().find((t) => t.id === tabId) : undefined;
    if (tab?.kind === 'console' && service.get(tab.dataSourceId)) return true;
    res.status(404).json({ error: CONSOLE_NOT_FOUND });
    return false;
  };
  /**
   * A closed tab's session and console text. Best effort: the tab is already gone,
   * so a failure here (a disk write) is logged, never turned into an error response.
   */
  const forgetTab = async (tabId: string): Promise<void> => {
    const results = await Promise.allSettled([consoles.closeTab(tabId), consoleText.remove(tabId)]);
    for (const r of results) if (r.status === 'rejected') console.warn('[databases] tab cleanup failed:', r.reason);
  };
  /**
   * Remove a data source's tabs, then close each one's session and drop its text.
   * `removeForDataSource` returns nothing, so the ids are collected first.
   */
  const removeTabsOf = async (dataSourceId: string): Promise<void> => {
    const ids = tabs.list().filter((t) => t.dataSourceId === dataSourceId).map((t) => t.id);
    await tabs.removeForDataSource(dataSourceId);
    await Promise.all(ids.map(forgetTab));
  };

  router.use(asyncHandler(async (req, res, next) => {
    if (isExposedRequest(req.headers, req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Databases are only available on this Mac.' });
      return;
    }
    // Any local process (a session's agent included) can reach this port: only the app window holds the secret.
    if (!deps.rendererGate.allows(req.headers[DB_SECRET_HEADER])) {
      res.status(403).json({ error: RENDERER_ONLY });
      return;
    }
    if (!deps.isEnabled()) {
      res.status(404).json({ error: 'Databases are a beta feature that is switched off.' });
      return;
    }
    await Promise.all([service.ready(), tabs.ready(), consoleText.ready()]);
    next();
  }));

  router.get('/', (_req, res) => {
    const body: DataSourceListResponse = { dataSources: service.list() };
    res.json(body);
  });

  // Static paths ('workspace', 'tabs', 'test') are registered before '/:id…'.
  router.get('/workspace', asyncHandler(async (_req, res) => {
    // A delete whose tab cleanup threw left tabs of a source that no longer
    // exists: drop them here. A failure again only skips the write; the
    // response is filtered either way and the next read tries again.
    const orphans = new Set(tabs.list().filter((t) => !service.get(t.dataSourceId)).map((t) => t.dataSourceId));
    for (const id of orphans) {
      try { await removeTabsOf(id); } catch { /* retried on the next read */ }
    }
    // Text and owners of consoles closed without their cleanup: same, best effort.
    try { await consoleText.sweep(); } catch { /* retried on the next read */ }
    const listed = tabs.list().filter((t) => service.get(t.dataSourceId));
    const consoleIds = new Set(listed.filter((t) => t.kind === 'console').map((t) => t.id));
    const body: DbWorkspace = {
      tabs: listed,
      connections: connections.state(),
      owners: Object.fromEntries(Object.entries(consoleText.owners()).filter(([tabId]) => consoleIds.has(tabId))),
      transactions: Object.fromEntries(Object.entries(consoles.transactions()).filter(([tabId]) => consoleIds.has(tabId))),
    };
    // Taken last, once the response can no longer fail: the first workspace load after a crash carries them.
    const lost = takeLostAtStartup();
    if (lost.length > 0) body.lostTransactions = lost;
    res.json(body);
  }));

  router.post('/tabs', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<DbOpenTabRequest>;
    const req2: DbOpenTabRequest = { dataSourceId: body.dataSourceId as string, kind: body.kind as DbOpenTabRequest['kind'] };
    if (body.schema !== undefined) req2.schema = body.schema;
    if (body.table !== undefined) req2.table = body.table;
    const exists = typeof body.dataSourceId === 'string' && ID_RE.test(body.dataSourceId) && !!service.get(body.dataSourceId);
    const r = await tabs.open(req2, exists);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.status(r.created ? 201 : 200).json(r.tab);
  }));

  router.delete('/tabs/:tabId', asyncHandler(async (req, res) => {
    const tabId = req.params.tabId;
    if (!ID_RE.test(tabId) || !(await tabs.close(tabId))) {
      res.status(404).json({ error: 'Tab not found.' });
      return;
    }
    await forgetTab(tabId);
    res.status(204).end();
  }));

  // Console text and ownership ("last window wins"). Only for listed console tabs.
  router.get('/consoles/:tabId', (req, res) => {
    if (!consoleTab(res, req.params.tabId)) return;
    res.json(consoleText.get(req.params.tabId));
  });

  router.put('/consoles/:tabId', asyncHandler(async (req, res) => {
    const { windowId, text } = (req.body ?? {}) as { windowId?: unknown; text?: unknown };
    if (!isWindowId(windowId)) {
      res.status(400).json({ error: 'Invalid window id.' });
      return;
    }
    if (typeof text !== 'string') {
      res.status(400).json({ error: 'Text must be a string.' });
      return;
    }
    if (!consoleTab(res, req.params.tabId)) return;
    const r = await consoleText.save(req.params.tabId, windowId, text);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    res.status(204).end();
  }));

  router.post('/consoles/:tabId/claim', (req, res) => {
    const { windowId } = (req.body ?? {}) as { windowId?: unknown };
    if (!isWindowId(windowId)) {
      res.status(400).json({ error: 'Invalid window id.' });
      return;
    }
    if (!consoleTab(res, req.params.tabId)) return;
    consoleText.claim(req.params.tabId, windowId);
    res.status(204).end();
  });

  // Exports, by id: progress is polled; Reveal goes by id, so no path ever reaches the renderer.
  router.get('/exports/:exportId', (req, res) => {
    const status = ID_RE.test(req.params.exportId) ? exports.status(req.params.exportId) : null;
    if (!status) {
      res.status(404).json({ error: EXPORT_NOT_FOUND });
      return;
    }
    res.json(status);
  });

  router.delete('/exports/:exportId', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.exportId) || !(await exports.cancel(req.params.exportId))) {
      res.status(404).json({ error: EXPORT_NOT_FOUND });
      return;
    }
    res.status(204).end();
  }));

  router.post('/exports/:exportId/reveal', (req, res) => {
    if (!ID_RE.test(req.params.exportId) || !exports.reveal(req.params.exportId)) {
      res.status(404).json({ error: EXPORT_NOT_FOUND });
      return;
    }
    res.status(204).end();
  });

  router.post('/test', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<DataSourceInput> & { id?: unknown };
    // Explicit field list: unknown body fields never reach the driver.
    const raw = { id: PLACEHOLDER_ID } as DataSource;
    for (const k of TARGET_FIELDS) if (body[k] !== undefined) (raw as unknown as Record<string, unknown>)[k] = body[k];
    // publicKey is the server's (G10): a body one is ignored, as on save, before it can fail validation.
    if (raw.ssh && typeof raw.ssh === 'object' && !Array.isArray(raw.ssh)) {
      const { publicKey: _ignored, ...ssh } = raw.ssh;
      raw.ssh = ssh;
    }
    const invalid = validateDataSource(raw);
    if (invalid) {
      res.status(400).json({ error: invalid });
      return;
    }
    // Only the DataSource keys go on (an `ssh.regenerateSshKey` or any extra is dropped).
    const meta = stripDataSource(raw);
    delete meta.ssh?.publicKey;
    // Each saved secret goes only to the target it pairs with (G3): the SSH key and passphrase to the
    // same hop, the password to the same DB target. A value typed in the body always wins.
    const saved = typeof body.id === 'string' && ID_RE.test(body.id) ? service.get(body.id) : undefined;
    const sameHop = !!saved?.ssh && sameSshKeyTarget(saved, meta);
    const samePw = !!saved && sameTarget(saved, meta);
    // "Create a new key pair" pending: the saved key is about to be replaced, so it is not tested;
    // with no key the test answers "Save the data source to create its key…".
    const regenerating = (body as { regenerateSshKey?: unknown }).regenerateSshKey === true;
    const secrets = readSecrets(res, () => {
      const stored = saved && (sameHop || samePw) ? service.resolveSecrets(saved.id) : null;
      return {
        password: typeof body.password === 'string' ? body.password
          : body.password === undefined && samePw ? stored?.password ?? null : null,
        sshPassphrase: typeof body.sshPassphrase === 'string' ? body.sshPassphrase
          : body.sshPassphrase === undefined && sameHop ? stored?.sshPassphrase ?? null : null,
        // Read only for an Argus-key source: a file key is read from disk by the test itself.
        sshKey: saved && sameHop && meta.ssh?.keySource === 'argus' && !regenerating ? service.readArgusKey(saved.id) : null,
      };
    });
    if (!secrets) return;
    res.json(await deps.testConnection(meta, secrets));
  }));

  router.post('/', asyncHandler(async (req, res) => {
    const r = await service.create(req.body);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    dataSourcesChanged();
    res.status(201).json(r.dataSource);
  }));

  router.put('/:id', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Data source not found.' });
      return;
    }
    const before = service.get(req.params.id);
    const r = await service.update(req.params.id, req.body);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    // The open pool, sessions and exports were made for the old target, password and read-only
    // setting: a session must never outlive a readOnly turned on. A rename or recolor keeps them.
    // `reconnected` tells the renderer its runs and grid edits for this source are gone.
    const reconnected = !before || needsReconnect(before, r.dataSource, req.body as DataSourceInput);
    if (reconnected) await closeDataSource(req.params.id);
    dataSourcesChanged();
    const body: DataSourceUpdateResponse = { ...r.dataSource, reconnected };
    res.json(body);
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.id) || !(await service.remove(req.params.id))) {
      res.status(404).json({ error: 'Data source not found.' });
      return;
    }
    await closeDataSource(req.params.id);
    await removeTabsOf(req.params.id);
    // Best effort: the source is already gone, so a failed history write is logged, not a 500.
    await history.removeForDataSource(req.params.id).catch((err) => console.warn('[databases] history cleanup failed:', err));
    dataSourcesChanged();
    res.status(204).end();
  }));

  router.post('/:id/test', asyncHandler(async (req, res) => {
    const view = ID_RE.test(req.params.id) ? service.get(req.params.id) : undefined;
    if (!view) {
      res.status(404).json({ error: 'Data source not found.' });
      return;
    }
    const { hasPassword: _p, hasSshPassphrase: _s, ...ds } = view;
    const secrets = readSecrets(res, () => ({
      ...service.resolveSecrets(view.id),
      sshKey: ds.ssh?.keySource === 'argus' ? service.readArgusKey(view.id) : null,
    }));
    if (!secrets) return;
    res.json(await deps.testConnection(ds, secrets));
  }));

  router.post('/:id/connect', asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!known(res, id)) return;
    try {
      const state: DbConnectionState = await connections.use(id, async (pool) => ({ dataSourceId: id, serverVersion: pool.serverVersion() }));
      res.json(state);
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  router.post('/:id/disconnect', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.id)) {
      res.status(404).json({ error: NOT_FOUND });
      return;
    }
    await closeDataSource(req.params.id);
    res.status(204).end();
  }));

  // Export to a file chosen in the save dialog (Electron main). Its own body limit: the rows
  // scope carries the loaded rows. Answers 201 with the status as soon as writing begins.
  router.post('/:id/exports', express.json({ limit: EXPORT_BODY_LIMIT }), asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!known(res, id)) return;
    try {
      const r = await exports.start(id, req.body);
      res.status('canceled' in r ? 200 : 201).json(r);
    } catch (err) {
      if (!(err instanceof ExportError)) throw err;
      res.status(err.status).json(err.confirm ? { error: err.message, confirm: true } : { error: err.message });
    }
  }));

  // Grid edits: one transaction of one-row statements (ChangesetService). Its own body limit: a
  // Submit can carry many long values. `confirmed: true` reaches here only from the Argus window
  // (the renderer gate above), so an agent can't skip the prod confirmation.
  router.post('/:id/changes', express.json({ limit: CHANGESET_BODY_LIMIT }), asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!known(res, id)) return;
    const body = parseChangeset(req.body);
    if (!body) {
      res.status(400).json({ error: CHANGESET_PARSE_ERROR });
      return;
    }
    try {
      const r = await changes.submit(id, body);
      if (r.status === 200) res.json(r.body);
      else res.status(r.status).json({ error: r.error });
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  // Agent statement history of one source, newest first (redacted when it was recorded).
  router.get('/:id/history', asyncHandler(async (req, res) => {
    if (!known(res, req.params.id)) return;
    await history.ready();
    // A delete whose history cleanup failed left entries of a source that no longer exists:
    // drop them here (like /workspace does for tabs). A failure only skips the write.
    await history.prune(service.list().map((d) => d.id)).catch((err) => console.warn('[databases] history prune failed:', err));
    const body: DbHistoryResponse = { entries: history.list(req.params.id) };
    res.json(body);
  }));

  // Explorer reads. All go through connections.use (never acquire) so the idle
  // close can't end a pool mid-query; "not found" comes back as a value.
  router.get('/:id/schemas', asyncHandler(async (req, res) => {
    const id = req.params.id;
    const offset = parseOffset(req.query.offset);
    if (offset === null) {
      res.status(400).json({ error: 'Invalid offset.' });
      return;
    }
    if (!known(res, id)) return;
    try {
      res.json(await connections.use(id, (pool) => introspect.listSchemas(pool, offset)));
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  // Schema and table names travel as query values, never path segments: a
  // name made only of dots ('.', '..') is a dot-segment that URL parsing
  // collapses even when percent-encoded, and Express decodes query values once.
  router.get('/:id/objects', asyncHandler(async (req, res) => {
    const id = req.params.id;
    const schema = req.query.schema;
    const offset = parseOffset(req.query.offset);
    const kind = req.query.kind;
    if (offset === null) {
      res.status(400).json({ error: 'Invalid offset.' });
      return;
    }
    if (kind !== 'table' && kind !== 'view') {
      res.status(400).json({ error: 'Kind must be table or view.' });
      return;
    }
    if (!isName(schema)) {
      res.status(400).json({ error: 'Schema name must be 1 to 64 characters.' });
      return;
    }
    if (!known(res, id)) return;
    try {
      res.json(await connections.use(id, (pool) => introspect.listObjects(pool, schema, kind as DbObjectKind, offset)));
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  router.get('/:id/table', asyncHandler(async (req, res) => {
    const id = req.params.id;
    const { schema, name } = req.query;
    if (!isName(schema) || !isName(name)) {
      res.status(400).json({ error: 'Schema and table names must be 1 to 64 characters.' });
      return;
    }
    if (!known(res, id)) return;
    try {
      const detail = await connections.use(id, (pool) => introspect.describeTable(pool, schema, name));
      if (!detail) {
        res.status(404).json({ error: 'Table not found.' });
        return;
      }
      res.json(detail);
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  // The full value of one cell, by the primary key of its table (names in the
  // body, so dot-only names never meet URL parsing). Runs on the metadata pool.
  router.post('/:id/cell', asyncHandler(async (req, res) => {
    const id = req.params.id;
    const cell = parseCellRequest(req.body);
    if (!cell) {
      res.status(400).json({ error: 'Invalid cell request.' });
      return;
    }
    if (!known(res, id)) return;
    try {
      const r = await connections.use(id, async (pool) => {
        const detail = await introspect.describeTable(pool, cell.schema, cell.table);
        return detail ? fetchCellValue(pool, cell, detail) : null;
      });
      if (r === null) {
        res.status(404).json({ error: 'Table not found.' });
        return;
      }
      if (typeof r === 'string') {
        const [status, error] = CELL_ERRORS[r];
        res.status(status).json({ error });
        return;
      }
      res.json(r);
    } catch (err) {
      sendDbError(res, err);
    }
  }));

  return router;
}
