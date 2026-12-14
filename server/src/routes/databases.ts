import { Router } from 'express';
import type { DataSource, DataSourceInput, DataSourceListResponse, TestConnectionResult } from '@argus/shared';
import { asyncHandler } from '../middleware/errorHandler.js';
import { isExposedRequest } from '../middleware/exposure.js';
import { validateDataSource } from '../persistence/DataSourceStore.js';
import { effectiveTlsMode } from '../services/db/tls.js';
import type { DataSourceService } from '../services/db/DataSourceService.js';

/** Beta Databases wiring. `isEnabled` false → every route 404s. */
export interface DatabaseRouteDeps {
  isEnabled: () => boolean;
  service: Pick<DataSourceService, 'ready' | 'list' | 'get' | 'create' | 'update' | 'remove' | 'resolveSecrets'>;
  testConnection: (ds: DataSource, secrets: { password: string | null }) => Promise<TestConnectionResult>;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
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
 * `/api/databases` — saved connections and connection tests. Local-only: the
 * exposure gate runs first and applies whether or not auth is enabled, so a
 * phone over the tunnel can never reach a database. Responses never carry
 * passwords.
 */
export function createDatabaseRoutes(deps: DatabaseRouteDeps): Router {
  const router = Router();
  const { service } = deps;

  router.use(asyncHandler(async (req, res, next) => {
    if (isExposedRequest(req.headers, req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Databases are only available on this Mac.' });
      return;
    }
    if (!deps.isEnabled()) {
      res.status(404).json({ error: 'Databases are a beta feature that is switched off.' });
      return;
    }
    await service.ready();
    next();
  }));

  router.get('/', (_req, res) => {
    const body: DataSourceListResponse = { dataSources: service.list() };
    res.json(body);
  });

  // Registered before '/:id/…' so 'test' is never read as an id.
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
    res.json(r.dataSource);
  }));

  router.delete('/:id', asyncHandler(async (req, res) => {
    if (!ID_RE.test(req.params.id) || !(await service.remove(req.params.id))) {
      res.status(404).json({ error: 'Data source not found.' });
      return;
    }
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

  return router;
}
