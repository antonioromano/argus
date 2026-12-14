import { Router, type Response } from 'express';
import type {
  DataSource, DataSourceInput, DataSourceListResponse, DbConnectionState, DbObjectKind, DbOpenTabRequest,
  DbWorkspace, TestConnectionResult,
} from '@argus/shared';
import { asyncHandler } from '../middleware/errorHandler.js';
import { isExposedRequest } from '../middleware/exposure.js';
import { validateDataSource } from '../persistence/DataSourceStore.js';
import { effectiveTlsMode } from '../services/db/tls.js';
import type { DataSourceService } from '../services/db/DataSourceService.js';
import { DbConnectError, type ConnectionManager } from '../services/db/ConnectionManager.js';
import type { DbTabService } from '../services/db/DbTabService.js';
import * as realIntrospect from '../services/db/introspect.js';

/** Beta Databases wiring. `isEnabled` false → every route 404s. */
export interface DatabaseRouteDeps {
  isEnabled: () => boolean;
  service: Pick<DataSourceService, 'ready' | 'list' | 'get' | 'create' | 'update' | 'remove' | 'resolveSecrets'>;
  testConnection: (ds: DataSource, secrets: { password: string | null }) => Promise<TestConnectionResult>;
  connections: Pick<ConnectionManager, 'acquire' | 'use' | 'state' | 'close'>;
  tabs: Pick<DbTabService, 'ready' | 'list' | 'open' | 'close' | 'removeForDataSource'>;
  /** Defaults to `services/db/introspect`; tests pass fakes. */
  introspect?: Pick<typeof realIntrospect, 'listSchemas' | 'listObjects' | 'describeTable'>;
  /** After a successful create / update / delete; production wires the gated `db:changed`. */
  onDataSourcesChanged?: () => void;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NOT_FOUND = 'Data source not found.';
/** Schema / table names: decoded by Express, then only ever bound as SQL parameters. */
const isName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 64;

/** `?offset=`: absent → 0; anything but one non-negative safe integer → null. */
function parseOffset(raw: unknown): number | null {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** A `DbConnectError` → its status and safe message; anything else is rethrown (generic 500). */
function sendDbError(res: Response, err: unknown): void {
  if (!(err instanceof DbConnectError)) throw err;
  res.status(err.status).json({ error: err.message });
}
const PLACEHOLDER_ID = 'unsaved';
const TARGET_FIELDS = ['name', 'engine', 'host', 'port', 'user', 'database', 'color', 'readOnly', 'ssh', 'options'] as const;

/** True when everything a password could be sent to is unchanged. */
function sameTarget(a: DataSource, b: DataSource): boolean {
  const ssh = (d: DataSource) => (d.ssh ? [d.ssh.host, d.ssh.port, d.ssh.user, d.ssh.keyPath] : null);
  return a.host === b.host && a.port === b.port && a.user === b.user
    && (a.database ?? null) === (b.database ?? null)
    && effectiveTlsMode(a) === effectiveTlsMode(b)
    && JSON.stringify(ssh(a)) === JSON.stringify(ssh(b));
}

/**
 * `/api/databases` — saved connections, connection tests, live pools, the
 * schema explorer and open tabs. Local-only: the
 * exposure gate runs first and applies whether or not auth is enabled, so a
 * phone over the tunnel can never reach a database. Responses never carry
 * passwords.
 */
export function createDatabaseRoutes(deps: DatabaseRouteDeps): Router {
  const router = Router();
  const { service, connections, tabs } = deps;
  const introspect = deps.introspect ?? realIntrospect;
  const dataSourcesChanged = () => deps.onDataSourcesChanged?.();
  /** The saved data source for a route id, or a 404 already sent. */
  const known = (res: Response, id: string): boolean => {
    if (ID_RE.test(id) && service.get(id)) return true;
    res.status(404).json({ error: NOT_FOUND });
    return false;
  };

  router.use(asyncHandler(async (req, res, next) => {
    if (isExposedRequest(req.headers, req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Databases are only available on this Mac.' });
      return;
    }
    if (!deps.isEnabled()) {
      res.status(404).json({ error: 'Databases are a beta feature that is switched off.' });
      return;
    }
    await Promise.all([service.ready(), tabs.ready()]);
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
      try { await tabs.removeForDataSource(id); } catch { /* retried on the next read */ }
    }
    const body: DbWorkspace = {
      tabs: tabs.list().filter((t) => service.get(t.dataSourceId)),
      connections: connections.state(),
      // Console ownership arrives with the console service; none until then.
      owners: {},
    };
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
    if (!ID_RE.test(req.params.tabId) || !(await tabs.close(req.params.tabId))) {
      res.status(404).json({ error: 'Tab not found.' });
      return;
    }
    res.status(204).end();
  }));

  router.post('/test', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Partial<DataSourceInput> & { id?: unknown };
    // Explicit field list: unknown body fields never reach the driver.
    const meta = { id: PLACEHOLDER_ID } as DataSource;
    for (const k of TARGET_FIELDS) if (body[k] !== undefined) (meta as unknown as Record<string, unknown>)[k] = body[k];
    const invalid = validateDataSource(meta);
    if (invalid) {
      res.status(400).json({ error: invalid });
      return;
    }
    let pw: string | null = null;
    if (typeof body.password === 'string') pw = body.password;
    else if (body.password === undefined && typeof body.id === 'string' && ID_RE.test(body.id)) {
      // A saved password goes only to the exact target it was saved for.
      const saved = service.get(body.id);
      if (saved && sameTarget(saved, meta)) pw = service.resolveSecrets(body.id).password;
    }
    res.json(await deps.testConnection(meta, { password: pw }));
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
    const r = await service.update(req.params.id, req.body);
    if (!r.ok) {
      res.status(r.status).json({ error: r.error });
      return;
    }
    // The open pool was made for the old target and password.
    await connections.close(req.params.id);
    dataSourcesChanged();
    res.json(r.dataSource);
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.id) || !(await service.remove(req.params.id))) {
      res.status(404).json({ error: 'Data source not found.' });
      return;
    }
    await connections.close(req.params.id);
    await tabs.removeForDataSource(req.params.id);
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
    res.json(await deps.testConnection(ds, { password: service.resolveSecrets(view.id).password }));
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
    await connections.close(req.params.id);
    res.status(204).end();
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

  return router;
}
