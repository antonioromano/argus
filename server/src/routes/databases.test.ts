import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import type { DataSource, DataSourceInput, DataSourceView, DbObjectKind, DbTab, DbTxState, TestConnectionResult } from '@argus/shared';
import { createDatabaseRoutes } from './databases.js';
import { stripDataSource } from '../persistence/DataSourceStore.js';
import { createJsonBodyParser } from '../middleware/bodyParsers.js';
import { ConnectionManager } from '../services/db/ConnectionManager.js';
import { DbTabService } from '../services/db/DbTabService.js';
import type { DbTabStore } from '../persistence/DbTabStore.js';
import { connectOptionsFor } from '../services/db/connectOptions.js';
import type { DbConnectOptions, DbPool } from '../services/db/drivers/types.js';
import { ConsoleTextService } from '../services/db/ConsoleTextService.js';
import type { DbConsoleStore } from '../persistence/DbConsoleStore.js';
import { CONSOLE_TEXT_MAX_BYTES, FULL_VALUE_MAX_BYTES } from '../services/db/limits.js';
import { createDbRendererGate, DB_SECRET_HEADER, RENDERER_ONLY } from '../middleware/dbRendererGate.js';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import type { DbExportOptions, DbExportRequest, DbExportStatus } from '@argus/shared';
import { ExportService, type DbExportHost } from '../services/db/export/ExportService.js';
import type { DbSession, DbSessionInit } from '../services/db/drivers/types.js';
import type { DbChangesetRequest } from '@argus/shared';
import { DbConnectError as ChangesDbError } from '../services/db/ConnectionManager.js';
import type { ChangesetOutcome } from '../services/db/ChangesetService.js';
import type { TestSecrets } from '../services/db/testConnection.js';
import { TunnelManager } from '../services/db/ssh/TunnelManager.js';
import type { SshTunnel } from '../services/db/ssh/SshTunnel.js';
import { PassThrough, type Duplex } from 'node:stream';
import type { DbHistoryEntry } from '@argus/shared';
import { DbHistoryService } from '../services/db/DbHistoryService.js';
import type { DbHistoryStore } from '../persistence/DbHistoryStore.js';

const PASSWORD = 'hunter2-very-secret';
const FORBIDDEN = 'Databases are only available on this Mac.';
/** The per-launch renderer secret the Argus window presents (Electron mode: the gate fails closed without it). */
const DB_SECRET = 'test-renderer-secret-0123456789-abcdefghijkl';
const rendererGate = createDbRendererGate({ embedded: true });
rendererGate.setSecret(DB_SECRET);

const input = (over: Partial<DataSourceInput> = {}): DataSourceInput => ({
  name: 'Local', engine: 'mysql', host: 'db.local', port: 3306, user: 'root',
  color: 'test', readOnly: true, ...over,
});

let enabled = true;
let items: DataSourceView[] = [];
let tested: Array<{ ds: DataSource; password: string | null; secrets: TestSecrets }> = [];
let stored: Record<string, string | null> = {};
let storedPassphrase: Record<string, string | null> = {};
let storedKey: Record<string, string | null> = {};
let tunnelCloses: string[] = [];
let tunnelDetaches: string[] = [];
/** Set by a test to use a real TunnelManager in place of the recording fake. */
let realTunnels: TunnelManager | null = null;
/** Runs inside `connections.close`, between the route's awaits. */
let onPoolClose: ((id: string) => Promise<void>) | null = null;

const service = {
  ready: async () => {},
  list: () => items,
  get: (id: string) => items.find((d) => d.id === id),
  create: async (i: DataSourceInput) => {
    const { password, sshPassphrase, ...rest } = i;
    const v: DataSourceView = { ...rest, id: 'new-id', hasPassword: !!password, hasSshPassphrase: !!sshPassphrase };
    items = [...items, v];
    if (password) stored['new-id'] = password;
    return { ok: true, dataSource: v } as const;
  },
  update: async (id: string, i: DataSourceInput) => {
    if (!items.some((d) => d.id === id)) return { ok: false, status: 404, error: 'Data source not found.' } as const;
    const { password, sshPassphrase, ...rest } = i;
    // Like DataSourceService.save: only the DataSource keys are kept.
    const v: DataSourceView = { ...stripDataSource({ ...rest, id } as DataSource), hasPassword: !!password, hasSshPassphrase: !!sshPassphrase };
    items = items.map((d) => (d.id === id ? v : d));
    return { ok: true, dataSource: v } as const;
  },
  remove: async (id: string) => {
    const had = items.some((d) => d.id === id);
    items = items.filter((d) => d.id !== id);
    return had;
  },
  resolveSecrets: (id: string) => ({ password: stored[id] ?? null, sshPassphrase: storedPassphrase[id] ?? null }),
  readArgusKey: (id: string): string | null => {
    if (keyReadFails) throw new Error('User interaction is not allowed. (-25308) KEYCHAIN-RAW-DETAIL');
    return storedKey[id] ?? null;
  },
};
let keyReadFails = false;

// Real ConnectionManager over a fake driver, so redaction and close are the real ones.
let connectError: ((o: DbConnectOptions) => Error) | null = null;
let opened: DbConnectOptions[] = [];
let poolsClosed = 0;
/** Scripted rowsets for the next pool queries (the cell route); [] once exhausted. */
let poolAnswers: unknown[][] = [];
let poolQueries: Array<{ sql: string; params: unknown[] }> = [];
const fakePool: DbPool = {
  query: async <T>(sql: string, params: unknown[]) => { poolQueries.push({ sql, params }); return (poolAnswers.shift() ?? []) as T[]; },
  serverVersion: () => '8.0.36',
  close: async () => { poolsClosed++; },
};
const resolve = (id: string): DbConnectOptions | null => {
  const v = service.get(id);
  if (!v) return null;
  const { hasPassword: _p, hasSshPassphrase: _s, ...ds } = v;
  return connectOptionsFor(ds, stored[id] ?? null);
};
const newConnections = () => new ConnectionManager({
  driver: { openPool: async (o) => { opened.push(o); if (connectError) throw connectError(o); return fakePool; } },
  resolve,
});
let connections = newConnections();
let closedIds: string[] = [];
let closeLog: string[] = [];

let tabIds = 0;
const memStore = (): DbTabStore => {
  let saved: DbTab[] = [];
  return { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore;
};
const newTabs = () => new DbTabService({ store: memStore(), newId: () => `tab-${++tabIds}` });
let tabSvc = newTabs();
let removedFor: string[] = [];
let dsChanged = 0;

let consoleDisk: Record<string, string> = {};
const newConsoleText = () => new ConsoleTextService({
  store: { load: async () => ({ ...consoleDisk }), save: async (t: Record<string, string>) => { consoleDisk = { ...t }; } } as unknown as DbConsoleStore,
  tabs: { ready: () => tabSvc.ready(), list: () => tabSvc.list() },
});
let consoleText = newConsoleText();
let consoleCalls: string[] = [];
/** What the fake ConsoleService reports from transactions(). */
let consoleTx: Record<string, DbTxState> = {};

let introspected: Array<{ fn: string; args: unknown[] }> = [];
let tableDetail: unknown = { columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false }], indexes: [], foreignKeys: [], engine: 'InnoDB' };
const introspect = {
  listSchemas: async (_p: DbPool, offset: number) => { introspected.push({ fn: 'listSchemas', args: [offset] }); return { items: [{ name: 'app', system: false }], offset, hasMore: false }; },
  listObjects: async (_p: DbPool, schema: string, kind: DbObjectKind, offset: number) => {
    introspected.push({ fn: 'listObjects', args: [schema, kind, offset] });
    return { items: [{ name: 't1', kind }], offset, hasMore: false };
  },
  describeTable: async (_p: DbPool, schema: string, table: string) => { introspected.push({ fn: 'describeTable', args: [schema, table] }); return tableDetail as never; },
};

// Exports: a real ExportService over a fake driver; files go to a temp dir the fake host "picks".
let exportDir = '';
let exportHost: DbExportHost | undefined;
let picked: string[] = [];
let revealedPaths: string[] = [];
let exportStatement: { dataSourceId: string; sql: string; params: unknown[] } | null = null;
let exportSessions: DbSessionInit[] = [];
let exportCalls: string[] = [];
/** When set, the whole-export statement fails after its first row. */
let exportFail: Error | null = null;
const exportSession = (): DbSession => ({
  threadId: 9, canKill: true, serverVersion: () => '8.0', isOpen: () => true,
  probeTx: async () => ({ inTransaction: false, autocommit: true }),
  run: async (_sql, _params, sink) => {
    sink.columns([{ name: 'n', type: 'LONG', schema: 'app', table: 't', tableAlias: 't', orgName: 'n', primaryKey: false, numeric: true }]);
    for (const n of [1, 2]) {
      await sink.row([n]);
      if (exportFail) throw exportFail;
    }
    return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
  },
  close: async () => {}, destroy: () => {},
});
const newExports = () => new ExportService({
  driver: { openSession: async (_o, init) => { exportSessions.push(init); return exportSession(); } },
  resolve,
  dataSource: (id) => service.get(id),
  host: () => exportHost,
  statementOf: () => exportStatement,
  describe: async () => null,
  fetchCell: async () => null,
  kill: async () => {},
});
let exportSvc = newExports();
const fakeHost = (): DbExportHost => ({
  pickSavePath: async ({ defaultName, windowId }) => { picked.push(windowId ? `${windowId}:${defaultName}` : defaultName); return path.join(exportDir, defaultName); },
  reveal: (p) => { revealedPaths.push(p); },
});

// Changesets: a fake recording what reaches it; `changesAnswer` decides the outcome.
let changeCalls: Array<{ id: string; req: DbChangesetRequest }> = [];
let changeCloses: string[] = [];
// Agent statements: closes recorded (Plan 6, F3).
let agentCloses: string[] = [];
let changesAnswer: () => Promise<ChangesetOutcome> = async () => ({ status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });

// Statement history: a real DbHistoryService over an in-memory store; removals are recorded.
/** Names the wiring's takeLostAtStartup hands out once (markers a crash left). */
let lostAtStartup: string[] = [];
let historyDisk: DbHistoryEntry[] = [];
let historyRemovals: string[] = [];
let historyHits = 0;
const newHistory = () => new DbHistoryService({
  store: { load: async () => [...historyDisk], save: async (e: DbHistoryEntry[]) => { historyDisk = [...e]; } } as unknown as DbHistoryStore,
});
let historySvc = newHistory();

/** What the fake testConnection answers. */
let testAnswer: (ds: DataSource) => TestConnectionResult = () => ({ ok: true, steps: [], serverVersion: '8.0' });

let server: Server;
let base: string;

before(async () => {
  const app = express();
  app.use(createJsonBodyParser()); // the app's own limit: a full console text must fit
  app.use('/api/databases', createDatabaseRoutes({
    isEnabled: () => enabled,
    rendererGate,
    service,
    testConnection: async (ds, s): Promise<TestConnectionResult> => {
      tested.push({ ds, password: s.password, secrets: s });
      return testAnswer(ds);
    },
    connections: {
      acquire: (id) => connections.acquire(id),
      use: (id, fn) => connections.use(id, fn),
      state: () => connections.state(),
      close: async (id) => { closedIds.push(id); closeLog.push('pool'); await onPoolClose?.(id); await connections.close(id); },
    },
    tabs: {
      ready: () => tabSvc.ready(),
      list: () => tabSvc.list(),
      open: (r, e) => tabSvc.open(r, e),
      close: (id) => tabSvc.close(id),
      removeForDataSource: async (id) => { removedFor.push(id); await tabSvc.removeForDataSource(id); },
    },
    consoleText: {
      ready: () => consoleText.ready(),
      get: (id) => consoleText.get(id),
      save: (id, w, t) => consoleText.save(id, w, t),
      claim: (id, w) => consoleText.claim(id, w),
      owners: () => consoleText.owners(),
      remove: (id) => consoleText.remove(id),
      sweep: () => consoleText.sweep(),
    },
    consoles: {
      transactions: () => consoleTx,
      closeTab: async (id) => { consoleCalls.push(`closeTab:${id}`); },
      closeForDataSource: async (id) => {
        consoleCalls.push(`closeForDataSource:${id}`);
        await new Promise((r) => setTimeout(r, 2));
        closeLog.push('consoles');
      },
    },
    exports: {
      start: (id, b) => { exportCalls.push(`start:${id}`); return exportSvc.start(id, b); },
      status: (id) => exportSvc.status(id),
      cancel: (id) => exportSvc.cancel(id),
      reveal: (id) => exportSvc.reveal(id),
      closeForDataSource: async (id) => {
        exportCalls.push(`closeForDataSource:${id}`);
        await exportSvc.closeForDataSource(id);
        await new Promise((r) => setTimeout(r, 2));
        closeLog.push('exports');
      },
    },
    changes: {
      submit: (id, r) => { changeCalls.push({ id, req: r }); return changesAnswer(); },
      closeForDataSource: async (id) => {
        changeCloses.push(id);
        await new Promise((r) => setTimeout(r, 3));
        closeLog.push('changes');
      },
    },
    agent: {
      closeForDataSource: async (id) => {
        agentCloses.push(id);
        await new Promise((r) => setTimeout(r, 4));
        closeLog.push('agent');
      },
    },
    tunnels: {
      detach: (id) => {
        tunnelDetaches.push(id);
        const real = realTunnels?.detach(id);
        return { close: async () => { tunnelCloses.push(id); closeLog.push('tunnels'); await real?.close(); } };
      },
    },
    history: {
      ready: () => historySvc.ready(),
      list: (id, limit) => { historyHits++; return historySvc.list(id, limit); },
      removeForDataSource: async (id) => { historyRemovals.push(id); await historySvc.removeForDataSource(id); },
      prune: (ids) => historySvc.prune(ids),
    },
    takeLostAtStartup: () => { const names = lostAtStartup; lostAtStartup = []; return names; },
    introspect,
    onDataSourcesChanged: () => { dsChanged++; },
  }));
  exportDir = await mkdtemp(path.join(tmpdir(), 'argus-export-route-'));
  server = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/databases`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(exportDir, { recursive: true, force: true });
});
beforeEach(async () => {
  enabled = true; items = []; tested = []; stored = {}; storedPassphrase = {}; storedKey = {}; tunnelCloses = [];
  tunnelDetaches = []; realTunnels = null; onPoolClose = null; keyReadFails = false;
  testAnswer = () => ({ ok: true, steps: [], serverVersion: '8.0' });
  await connections.closeAll();
  connections = newConnections(); connectError = null; opened = []; poolsClosed = 0; closedIds = [];
  tabSvc = newTabs(); removedFor = []; introspected = []; dsChanged = 0;
  consoleDisk = {}; consoleText = newConsoleText(); consoleCalls = []; consoleTx = {}; poolAnswers = []; poolQueries = [];
  tableDetail = { columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false }], indexes: [], foreignKeys: [], engine: 'InnoDB' };
  await exportSvc.closeAll();
  exportSvc = newExports(); exportHost = fakeHost(); picked = []; revealedPaths = []; exportSessions = []; exportCalls = []; exportFail = null;
  exportStatement = { dataSourceId: 'abc', sql: 'SELECT n FROM app.t', params: [] };
  changeCalls = []; changeCloses = []; agentCloses = [];
  lostAtStartup = [];
  historyDisk = []; historyRemovals = []; historyHits = 0; historySvc = newHistory();
  changesAnswer = async () => ({ status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });
});

/** A request as the Argus window sends it: carries the renderer secret unless `withSecret` is false. */
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, withSecret = true) =>
  fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(withSecret ? { [DB_SECRET_HEADER]: DB_SECRET } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/'], ['POST', '/', input()], ['PUT', '/abc', input()],
  ['DELETE', '/abc'], ['POST', '/abc/test'], ['POST', '/test', input()],
  ['POST', '/test', { ...input({ ssh: { host: 'bastion', port: 22, user: 'u', keySource: 'argus' } }), id: 'abc', sshPassphrase: 'pp' }],
  ['GET', '/workspace'], ['POST', '/tabs', { dataSourceId: 'abc', kind: 'console' }], ['DELETE', '/tabs/t1'],
  ['POST', '/abc/connect'], ['POST', '/abc/disconnect'], ['GET', '/abc/schemas'],
  ['GET', '/abc/objects?schema=app&kind=table'], ['GET', '/abc/table?schema=app&name=t1'],
  ['GET', '/consoles/t1'], ['PUT', '/consoles/t1', { windowId: 'w1', text: 'x' }],
  ['POST', '/consoles/t1/claim', { windowId: 'w1' }],
  ['POST', '/abc/cell', { schema: 'app', table: 't1', column: 'c', key: { id: 1 } }],
  ['POST', '/abc/exports', { options: { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true }, scope: 'whole', name: 'r', source: { tabId: 't1', runId: 'r1', index: 0 } }],
  ['GET', '/exports/e1'], ['DELETE', '/exports/e1'], ['POST', '/exports/e1/reveal'],
  // `confirmed: true` in the body never gets a request past the gates.
  ['POST', '/abc/changes', { schema: 'app', table: 't1', changes: [{ op: 'delete', key: { id: 1 } }], confirmed: true }],
  ['GET', '/abc/history'],
];

test('flag off → 404 on every route', async () => {
  enabled = false;
  for (const [m, p, b] of ROUTES) assert.equal((await call(m, p, b)).status, 404, `${m} ${p}`);
});

test('every route refuses exposed requests', async () => {
  for (const [m, p, b] of ROUTES) {
    const res = await call(m, p, b, { 'x-forwarded-for': '1.2.3.4' });
    assert.equal(res.status, 403, `${m} ${p}`);
    assert.deepEqual(await res.json(), { error: FORBIDDEN });
  }
});

test('exposure is checked before the flag', async () => {
  enabled = false;
  assert.equal((await call('GET', '/', undefined, { 'x-forwarded-for': '1.2.3.4' })).status, 403);
});

test('every route refuses a request without the renderer secret', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = PASSWORD;
  for (const [m, p, b] of ROUTES) {
    // Loopback, no Authorization header, no password set: only the secret is missing.
    const missing = await call(m, p, b, {}, false);
    assert.equal(missing.status, 403, `${m} ${p} (missing)`);
    assert.deepEqual(await missing.json(), { error: RENDERER_ONLY });
    const wrong = await call(m, p, b, { [DB_SECRET_HEADER]: 'not-the-secret-not-the-secret-not-the-se' });
    assert.equal(wrong.status, 403, `${m} ${p} (wrong)`);
    assert.deepEqual(await wrong.json(), { error: RENDERER_ONLY });
  }
  assert.equal(opened.length, 0, 'no pool opened');
  assert.equal(tested.length, 0, 'no connection test');
  assert.equal(items.length, 1, 'no service write');
  assert.equal(items[0].name, 'Local');
  assert.equal(tabSvc.list().length, 0);
  assert.deepEqual(consoleDisk, {});
  assert.deepEqual(consoleCalls, []);
  assert.equal(poolQueries.length, 0);
  assert.equal(dsChanged, 0, 'no db:changed');
  assert.deepEqual(exportCalls, [], 'no export started or closed');
  assert.deepEqual(changeCalls, [], 'no changeset submitted');
  assert.deepEqual(picked, [], 'no save dialog');
});

test('exposure is checked before the renderer gate', async () => {
  const res = await call('GET', '/', undefined, { 'x-forwarded-for': '1.2.3.4' });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: FORBIDDEN });
});

test('the renderer gate is checked before the flag', async () => {
  enabled = false;
  const res = await call('GET', '/', undefined, {}, false);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: RENDERER_ONLY });
});

test('CRUD happy path and no response leaks the password', async () => {
  const bodies: string[] = [];
  const grab = async (r: Response) => { const t = await r.text(); bodies.push(t); return { status: r.status, json: t ? JSON.parse(t) : null }; };

  const created = await grab(await call('POST', '/', input({ password: PASSWORD })));
  assert.equal(created.status, 201);
  assert.equal(created.json.hasPassword, true);

  const list = await grab(await call('GET', '/'));
  assert.equal(list.json.dataSources.length, 1);

  const upd = await grab(await call('PUT', '/new-id', input({ name: 'Renamed', password: PASSWORD })));
  assert.equal(upd.status, 200);
  assert.equal(upd.json.name, 'Renamed');

  assert.equal((await grab(await call('PUT', '/missing', input()))).status, 404);
  assert.equal((await grab(await call('DELETE', '/new-id'))).status, 204);
  assert.equal((await grab(await call('DELETE', '/new-id'))).status, 404);
  assert.equal((await grab(await call('DELETE', '/bad%20id'))).status, 404);

  for (const b of bodies) assert.ok(!b.includes(PASSWORD));
});

test('invalid create input is a 400 from the service', async () => {
  const bad = { ...service, create: async () => ({ ok: false, status: 400, error: 'Host is required.' }) as const };
  const app = express();
  app.use(express.json());
  app.use('/d', createDatabaseRoutes({
    isEnabled: () => true, rendererGate, service: bad, testConnection: async () => ({ ok: true, steps: [] }),
    connections, tabs: tabSvc, consoleText, consoles: { transactions: () => ({}), closeTab: async () => {}, closeForDataSource: async () => {} },
  }));
  const s = await new Promise<Server>((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/d`, {
      method: 'POST', headers: { 'content-type': 'application/json', [DB_SECRET_HEADER]: DB_SECRET }, body: JSON.stringify(input()),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Host is required.' });
  } finally {
    await new Promise<void>((r) => s.close(() => r()));
  }
});

test('POST /test on unsaved input uses the body password', async () => {
  const res = await call('POST', '/test', input({ password: PASSWORD }));
  assert.equal(res.status, 200);
  assert.equal(tested[0].password, PASSWORD);
  assert.ok(!(await res.text()).includes(PASSWORD));
});

test('POST /test keeps an empty-string password', async () => {
  await call('POST', '/test', input({ password: '' }));
  assert.equal(tested[0].password, '');
});

test('POST /test with the id of a saved source and no password uses the stored one', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input(), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with an unknown id and no password has no password', async () => {
  await call('POST', '/test', { ...input(), id: 'nope' });
  assert.equal(tested[0].password, null);
});

test('POST /test validates the body', async () => {
  const res = await call('POST', '/test', input({ host: '' }));
  assert.equal(res.status, 400);
  assert.equal(tested.length, 0);
});

test('POST /:id/test uses the stored password; unknown id is 404', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  const res = await call('POST', '/abc/test');
  assert.equal(res.status, 200);
  assert.equal(tested[0].password, 'stored-pw');
  assert.equal((await call('POST', '/zzz/test')).status, 404);
});

test('POST /test with a saved id but a changed host never releases the stored password', async () => {
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ host: 'attacker.example' }), id: 'abc' });
  assert.equal(tested[0].password, null);
});

test('POST /test with a saved id and an identical target uses the stored password', async () => {
  items = [{ ...input({ database: 'app', options: { tls: 'encrypt' } }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ database: 'app', options: { tls: 'encrypt' } }), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with a changed ssh target or tls or user or database or port gets no stored password', async () => {
  const ssh = { host: 's', port: 22, user: 'u', keyPath: '/k' };
  items = [{ ...input({ ssh }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  for (const over of [{ ssh: { ...ssh, host: 'evil' } }, { ssh: undefined }, { user: 'x', ssh }, { port: 1, ssh }, { database: 'd', ssh }, { options: { tls: 'off' }, ssh }]) {
    tested = [];
    await call('POST', '/test', { ...input(over as Partial<DataSourceInput>), id: 'abc' });
    assert.equal(tested[0].password, null, JSON.stringify(over));
  }
});

test('POST /test compares the effective TLS mode: default and explicit verify are the same target', async () => {
  // db.local is remote, so a saved entry without a mode means verify.
  items = [{ ...input(), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  await call('POST', '/test', { ...input({ options: { tls: 'verify' } }), id: 'abc' });
  assert.equal(tested[0].password, 'stored-pw');
});

test('POST /test with a changed TLS mode releases no password', async () => {
  items = [{ ...input({ options: { tls: 'verify' } }), id: 'abc', hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored.abc = 'stored-pw';
  for (const tls of ['encrypt', 'off'] as const) {
    tested = [];
    await call('POST', '/test', { ...input({ options: { tls } }), id: 'abc' });
    assert.equal(tested[0].password, null, tls);
  }
});

test('POST /test never forwards unknown body fields', async () => {
  await call('POST', '/test', { ...input({ password: 'p' }), extra: 'x', __proto_like: 1, sshPassphrase: 'z' });
  assert.deepEqual(Object.keys(tested[0].ds).sort(), ['color', 'engine', 'host', 'id', 'name', 'port', 'readOnly', 'user']);
});

// ---- Explorer, tabs and connections (Plan 2 Task 6) ----

const saved = (id = 'abc', over: Partial<DataSourceInput> = {}) => {
  items = [...items, { ...input(over), id, hasPassword: true, hasSshPassphrase: false } as DataSourceView];
  stored[id] = PASSWORD;
};

test('flag off and exposed requests never reach a pool or the tab store', async () => {
  saved();
  enabled = false;
  for (const [m, p, b] of ROUTES) await call(m, p, b);
  enabled = true;
  for (const [m, p, b] of ROUTES) await call(m, p, b, { 'x-forwarded-for': '1.2.3.4' });
  assert.equal(opened.length, 0);
  assert.equal(tabSvc.list().length, 0);
  assert.deepEqual(consoleDisk, {});
  assert.deepEqual(consoleText.owners(), {});
  assert.deepEqual(consoleCalls, []);
  assert.equal(poolQueries.length, 0);
});

test('GET /workspace lists tabs and live connections', async () => {
  saved();
  assert.deepEqual(await (await call('GET', '/workspace')).json(), { tabs: [], connections: [], owners: {}, transactions: {} });
  await call('POST', '/abc/connect');
  await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' });
  const ws = await (await call('GET', '/workspace')).json();
  assert.deepEqual(ws.connections, [{ dataSourceId: 'abc', serverVersion: '8.0.36' }]);
  assert.equal(ws.tabs.length, 1);
});

test('POST /tabs twice for one table → 201 then 200 with the same id', async () => {
  saved();
  const req = { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' };
  const a = await call('POST', '/tabs', req);
  const b = await call('POST', '/tabs', req);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal((await a.json()).id, (await b.json()).id);
});

test('POST /tabs: unknown data source 404, bad body 400', async () => {
  assert.equal((await call('POST', '/tabs', { dataSourceId: 'nope', kind: 'console' })).status, 404);
  saved();
  assert.equal((await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'weird' })).status, 400);
  assert.equal((await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app' })).status, 400);
  assert.equal((await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'x'.repeat(65), table: 't' })).status, 400);
});

test('DELETE /tabs/:tabId → 204, then 404', async () => {
  saved();
  const tab = await (await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'console' })).json();
  assert.equal((await call('DELETE', `/tabs/${tab.id}`)).status, 204);
  assert.equal((await call('DELETE', `/tabs/${tab.id}`)).status, 404);
  assert.equal((await call('DELETE', '/tabs/bad%20id')).status, 404);
});

test('POST /:id/connect returns the connection state; unknown id 404', async () => {
  saved();
  const res = await call('POST', '/abc/connect');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { dataSourceId: 'abc', serverVersion: '8.0.36' });
  assert.equal(opened[0].password, PASSWORD);
  assert.equal((await call('POST', '/zzz/connect')).status, 404);
  assert.equal((await call('POST', '/bad%20id/connect')).status, 404);
});

test('connect failure → 502 with the message and no password in the body', async () => {
  saved();
  connectError = (o) => new Error(`Access denied for root (password ${o.password})`);
  const res = await call('POST', '/abc/connect');
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.ok(!text.includes(PASSWORD), text);
  assert.deepEqual(JSON.parse(text), { error: 'Access denied for root (password ***)' });
  // Same mapping on the explorer routes.
  const s = await call('GET', '/abc/schemas');
  assert.equal(s.status, 502);
  assert.ok(!(await s.text()).includes(PASSWORD));
});

test('POST /:id/disconnect closes the pool → 204', async () => {
  saved();
  await call('POST', '/abc/connect');
  assert.equal((await call('POST', '/abc/disconnect')).status, 204);
  assert.equal(poolsClosed, 1);
  assert.deepEqual(connections.state(), []);
});

test('update closes the pool', async () => {
  saved();
  await call('POST', '/abc/connect');
  const res = await call('PUT', '/abc', input({ host: 'other.local' }));
  assert.equal(res.status, 200);
  assert.deepEqual(closedIds, ['abc']);
  assert.equal(poolsClosed, 1);
  assert.deepEqual(connections.state(), []);
});

test('update answers whether it reconnected: a target change does, a rename does not', async () => {
  saved();
  const moved = await (await call('PUT', '/abc', input({ host: 'other.local' }))).json();
  assert.equal(moved.reconnected, true);
  assert.equal(moved.host, 'other.local');
  const after = items.find((d) => d.id === 'abc')!;
  const { id: _id, hasPassword: _p, hasSshPassphrase: _s, ...same } = after;
  const renamed = await (await call('PUT', '/abc', { ...same, name: 'Renamed' })).json();
  assert.equal(renamed.reconnected, false);
});

test('a failed update leaves the pool open', async () => {
  saved();
  await call('POST', '/abc/connect');
  assert.equal((await call('PUT', '/zzz', input())).status, 404);
  assert.deepEqual(closedIds, []);
  assert.equal(connections.state().length, 1);
});

test('delete removes its tabs', async () => {
  saved();
  saved('other');
  await call('POST', '/abc/connect');
  await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' });
  await call('POST', '/tabs', { dataSourceId: 'other', kind: 'console' });
  assert.equal((await call('DELETE', '/abc')).status, 204);
  assert.deepEqual(removedFor, ['abc']);
  assert.deepEqual(closedIds, ['abc']);
  assert.equal(poolsClosed, 1);
  const ws = await (await call('GET', '/workspace')).json();
  assert.deepEqual(ws.tabs.map((t: DbTab) => t.dataSourceId), ['other']);
  assert.deepEqual(ws.connections, []);
});

test('delete removes its statement history, and only its own', async () => {
  saved();
  saved('other');
  await historySvc.append({ dataSourceId: 'abc', source: 'agent', sessionId: 's', sessionName: 'S', sql: 'SELECT 1', kind: 'read', outcome: 'ok' });
  await historySvc.append({ dataSourceId: 'other', source: 'agent', sessionId: 's', sessionName: 'S', sql: 'SELECT 2', kind: 'read', outcome: 'ok' });
  assert.equal((await call('DELETE', '/abc')).status, 204);
  assert.deepEqual(historyRemovals, ['abc']);
  assert.deepEqual(historyDisk.map((e) => e.dataSourceId), ['other']);
  // A delete of an unknown source touches no history.
  assert.equal((await call('DELETE', '/missing')).status, 404);
  assert.deepEqual(historyRemovals, ['abc']);
});

test('GET /:id/history: newest first for a known source, 404 for an unknown one', async () => {
  saved();
  saved('other');
  for (const [ds, sql] of [['abc', 'SELECT 1'], ['other', 'SELECT 2'], ['abc', 'SELECT 3']]) {
    await historySvc.append({ dataSourceId: ds, source: 'agent', sessionId: 's', sessionName: 'S', sql, kind: 'read', outcome: 'ok' });
  }
  const res = await call('GET', '/abc/history');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['entries']);
  assert.deepEqual(body.entries.map((e: DbHistoryEntry) => e.sql), ['SELECT 3', 'SELECT 1']);
  assert.equal((await call('GET', '/missing/history')).status, 404);
  assert.equal((await call('GET', '/bad%20id/history')).status, 404);
  assert.equal(historyHits, 1, 'an unknown source never reaches the history');
});

test('GET /:id/history prunes the history of sources that no longer exist', async () => {
  saved();
  for (const ds of ['abc', 'gone']) {
    await historySvc.append({ dataSourceId: ds, source: 'agent', sessionId: 's', sessionName: 'S', sql: 'SELECT 1', kind: 'read', outcome: 'ok' });
  }
  assert.equal((await call('GET', '/abc/history')).status, 200);
  assert.deepEqual(historyDisk.map((e) => e.dataSourceId), ['abc']);
});

test('GET /:id/history behind the gates: exposure 403 before the beta 404, no secret 403, beta off 404', async () => {
  saved();
  enabled = false;
  const exposed = await call('GET', '/abc/history', undefined, { 'x-forwarded-for': '1.2.3.4' });
  assert.equal(exposed.status, 403);
  assert.deepEqual(await exposed.json(), { error: FORBIDDEN });
  assert.equal((await call('GET', '/abc/history')).status, 404);
  enabled = true;
  const noSecret = await call('GET', '/abc/history', undefined, {}, false);
  assert.equal(noSecret.status, 403);
  assert.deepEqual(await noSecret.json(), { error: RENDERER_ONLY });
  assert.equal(historyHits, 0);
});

test('a delete whose tab cleanup failed leaves no orphan: /workspace prunes tabs of unknown sources', async () => {
  saved();
  saved('other');
  await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'console' });
  await call('POST', '/tabs', { dataSourceId: 'other', kind: 'console' });
  // The source is gone but its tabs were never removed (removeForDataSource threw).
  items = items.filter((d) => d.id !== 'abc');
  const ws = await (await call('GET', '/workspace')).json();
  assert.deepEqual(ws.tabs.map((t: DbTab) => t.dataSourceId), ['other']);
  assert.deepEqual(removedFor, ['abc']);
  assert.deepEqual(tabSvc.list().map((t) => t.dataSourceId), ['other']);
});

test('create, update and delete each signal a data source change; failures do not', async () => {
  assert.equal((await call('POST', '/', input())).status, 201);
  assert.equal(dsChanged, 1);
  assert.equal((await call('PUT', '/new-id', input({ name: 'B' }))).status, 200);
  assert.equal(dsChanged, 2);
  assert.equal((await call('DELETE', '/new-id')).status, 204);
  assert.equal(dsChanged, 3);
  assert.equal((await call('PUT', '/missing', input())).status, 404);
  assert.equal((await call('DELETE', '/missing')).status, 404);
  assert.equal((await call('GET', '/')).status, 200);
  assert.equal(dsChanged, 3);
});

test('flag off or exposed: CRUD never signals a change', async () => {
  enabled = false;
  await call('POST', '/', input());
  enabled = true;
  await call('POST', '/', input(), { 'x-forwarded-for': '1.2.3.4' });
  assert.equal(dsChanged, 0);
});

test('GET /:id/schemas passes the offset; unknown id 404', async () => {
  saved();
  const res = await call('GET', '/abc/schemas?offset=500');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { items: [{ name: 'app', system: false }], offset: 500, hasMore: false });
  await call('GET', '/abc/schemas');
  assert.deepEqual(introspected.map((i) => i.args), [[500], [0]]);
  assert.equal((await call('GET', '/zzz/schemas')).status, 404);
});

test('bad offset → 400', async () => {
  saved();
  for (const o of ['-1', '1.5', 'abc', '', '1e3', '9007199254740993', '0x10']) {
    assert.equal((await call('GET', `/abc/schemas?offset=${o}`)).status, 400, o);
    assert.equal((await call('GET', `/abc/objects?schema=app&kind=table&offset=${o}`)).status, 400, o);
  }
  assert.equal((await call('GET', '/abc/schemas?offset=1&offset=2')).status, 400);
  assert.equal(introspected.length, 0);
  assert.equal(opened.length, 0);
});

test('GET objects: kind table|view, else 400', async () => {
  saved();
  const res = await call('GET', '/abc/objects?schema=app&kind=view&offset=2');
  assert.equal(res.status, 200);
  assert.deepEqual(introspected[0], { fn: 'listObjects', args: ['app', 'view', 2] });
  for (const q of ['', '&kind=', '&kind=index', '&kind=table&kind=view']) {
    assert.equal((await call('GET', `/abc/objects?schema=app${q}`)).status, 400, q);
  }
  assert.equal(introspected.length, 1);
});

test('schema and table names over 64 characters → 400', async () => {
  saved();
  const long = 'x'.repeat(65);
  assert.equal((await call('GET', `/abc/objects?schema=${long}&kind=table`)).status, 400);
  assert.equal((await call('GET', `/abc/table?schema=${long}&name=t1`)).status, 400);
  assert.equal((await call('GET', `/abc/table?schema=app&name=${long}`)).status, 400);
  // Missing, empty, repeated or nested names are refused too.
  for (const q of ['name=t1', 'schema=app', 'schema=&name=t1', 'schema=a&schema=b&name=t1', 'schema[x]=a&name=t1']) {
    assert.equal((await call('GET', `/abc/table?${q}`)).status, 400, q);
  }
  assert.equal((await call('GET', '/abc/objects?kind=table')).status, 400);
  assert.equal((await call('GET', `/abc/table?schema=${'x'.repeat(64)}&name=t1`)).status, 200);
  assert.equal(introspected.length, 1);
});

test('encoded table name reaches introspection decoded', async () => {
  saved('ds1');
  const res = await call('GET', '/ds1/table?schema=a%20b&name=we%60ird');
  assert.equal(res.status, 200);
  assert.deepEqual(introspected, [{ fn: 'describeTable', args: ['a b', 'we`ird'] }]);
  await call('GET', `/ds1/objects?schema=${encodeURIComponent('é/%_\'"&=?#')}&kind=table`);
  assert.deepEqual(introspected[1].args, ['é/%_\'"&=?#', 'table', 0]);
});

test('names made only of dots reach introspection unchanged', async () => {
  saved('ds1');
  assert.equal((await call('GET', '/ds1/table?schema=..&name=.')).status, 200);
  assert.equal((await call('GET', '/ds1/objects?schema=...&kind=view')).status, 200);
  assert.deepEqual(introspected, [
    { fn: 'describeTable', args: ['..', '.'] },
    { fn: 'listObjects', args: ['...', 'view', 0] },
  ]);
});

test('GET table detail: missing table → 404 Table not found.', async () => {
  saved();
  tableDetail = null;
  const res = await call('GET', '/abc/table?schema=app&name=missing');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Table not found.' });
  assert.equal((await call('GET', '/zzz/table?schema=app&name=t1')).status, 404);
});

// ---- Console text, ownership, full cell values, console lifecycle (Plan 3a Task 5) ----

const openConsole = async (ds = 'abc'): Promise<DbTab> => (await call('POST', '/tabs', { dataSourceId: ds, kind: 'console' })).json();

test('GET /consoles/:tabId returns text and owner; 404 unless a console tab', async () => {
  saved();
  const c = await openConsole();
  assert.deepEqual(await (await call('GET', `/consoles/${c.id}`)).json(), { text: '', owner: null });
  const t = await (await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' })).json();
  for (const p of [`/consoles/${t.id}`, '/consoles/nope', '/consoles/bad%20id']) {
    const res = await call('GET', p);
    assert.equal(res.status, 404, p);
    assert.deepEqual(await res.json(), { error: 'Console not found.' });
  }
});

test('PUT /consoles/:tabId saves, claims, and reports 409 / 413 / 400 / 404', async () => {
  saved();
  const c = await openConsole();
  assert.equal((await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: 'SELECT 1' })).status, 204);
  assert.deepEqual(await (await call('GET', `/consoles/${c.id}`)).json(), { text: 'SELECT 1', owner: 'w1' });
  assert.deepEqual(consoleDisk, { [c.id]: 'SELECT 1' });

  const other = await call('PUT', `/consoles/${c.id}`, { windowId: 'w2', text: 'x' });
  assert.equal(other.status, 409);
  assert.deepEqual(await other.json(), { error: 'This console is open in another window.' });

  const big = await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: 'x'.repeat(CONSOLE_TEXT_MAX_BYTES + 1) });
  assert.equal(big.status, 413);
  assert.deepEqual(await big.json(), { error: 'This console is too long to save (256 KB at most).' });

  for (const body of [{ windowId: 'w 1', text: 'x' }, { windowId: 'w'.repeat(65), text: 'x' }, { windowId: 'w1', text: 3 }, { text: 'x' }, { windowId: 'w1' }]) {
    assert.equal((await call('PUT', `/consoles/${c.id}`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call('PUT', '/consoles/nope', { windowId: 'w1', text: 'x' })).status, 404);
  assert.equal(consoleDisk[c.id], 'SELECT 1');
});

test('a full console of 3-byte characters fits; one more character is past the byte cap', async () => {
  saved();
  const c = await openConsole();
  const text = '語'.repeat(Math.floor(CONSOLE_TEXT_MAX_BYTES / 3));
  assert.equal((await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text })).status, 204);
  assert.equal(consoleDisk[c.id], text);
  assert.equal((await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: `${text}語` })).status, 413);
});

test('POST /consoles/:tabId/claim moves ownership (last window wins); 400 / 404', async () => {
  saved();
  const c = await openConsole();
  await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: 'a' });
  assert.equal((await call('POST', `/consoles/${c.id}/claim`, { windowId: 'w2' })).status, 204);
  assert.equal((await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: 'b' })).status, 409);
  assert.deepEqual((await (await call('GET', '/workspace')).json()).owners, { [c.id]: 'w2' });
  assert.equal((await call('POST', `/consoles/${c.id}/claim`, { windowId: '' })).status, 400);
  assert.equal((await call('POST', '/consoles/nope/claim', { windowId: 'w1' })).status, 404);
});

test('GET /workspace owners cover only listed console tabs', async () => {
  saved();
  const c = await openConsole();
  await call('POST', `/consoles/${c.id}/claim`, { windowId: 'w1' });
  consoleText.claim('ghost', 'w9'); // ownership of a tab that is gone
  assert.deepEqual((await (await call('GET', '/workspace')).json()).owners, { [c.id]: 'w1' });
});

test('GET /workspace carries the transaction state of listed console tabs only', async () => {
  saved();
  const c = await openConsole();
  const t = await (await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' })).json();
  const open: DbTxState = { open: true, since: 1000, manual: true, seq: 3 };
  const closed: DbTxState = { open: false, since: null, manual: false, seq: 1 };
  // A table tab and a tab that is gone are never listed.
  consoleTx = { [c.id]: open, [t.id]: closed, ghost: closed };
  assert.deepEqual((await (await call('GET', '/workspace')).json()).transactions, { [c.id]: open });
});

test('GET /workspace: the first load carries the transactions a crash lost, the next one does not', async () => {
  lostAtStartup = ['Shop', 'Prod'];
  const first = await (await call('GET', '/workspace')).json();
  assert.deepEqual(first.lostTransactions, ['Shop', 'Prod']);
  const second = await (await call('GET', '/workspace')).json();
  assert.equal('lostTransactions' in second, false);
});

test('GET /workspace drops console text and owners of tabs that are gone', async () => {
  saved();
  const keep = await openConsole();
  const gone = await openConsole();
  await call('PUT', `/consoles/${keep.id}`, { windowId: 'w1', text: 'SELECT 1' });
  await call('PUT', `/consoles/${gone.id}`, { windowId: 'w2', text: 'SELECT 2' });
  // The tab went away without its cleanup (a failed write, an older version).
  await tabSvc.close(gone.id);
  await call('GET', '/workspace');
  assert.deepEqual(consoleDisk, { [keep.id]: 'SELECT 1' });
  assert.deepEqual(consoleText.owners(), { [keep.id]: 'w1' });
});

test('closing a tab closes its console session and removes its text', async () => {
  saved();
  const c = await openConsole();
  await call('PUT', `/consoles/${c.id}`, { windowId: 'w1', text: 'SELECT 1' });
  assert.equal((await call('DELETE', `/tabs/${c.id}`)).status, 204);
  assert.deepEqual(consoleCalls, [`closeTab:${c.id}`]);
  assert.deepEqual(consoleDisk, {});
  assert.deepEqual(consoleText.owners(), {});
  // A missing tab touches nothing.
  assert.equal((await call('DELETE', '/tabs/nope')).status, 404);
  assert.deepEqual(consoleCalls, [`closeTab:${c.id}`]);
});

test('data source update, delete and disconnect close its console sessions', async () => {
  saved();
  await call('POST', '/abc/connect');
  assert.equal((await call('PUT', '/abc', input({ readOnly: false }))).status, 200);
  assert.deepEqual(consoleCalls, ['closeForDataSource:abc']);
  assert.equal((await call('POST', '/abc/disconnect')).status, 204);
  assert.deepEqual(consoleCalls, ['closeForDataSource:abc', 'closeForDataSource:abc']);
  consoleCalls = [];
  assert.equal((await call('PUT', '/zzz', input())).status, 404);
  assert.deepEqual(consoleCalls, []);
});

test('deleting a data source closes each of its tabs and removes their text', async () => {
  saved();
  saved('other');
  const a = await openConsole('abc');
  const t = await (await call('POST', '/tabs', { dataSourceId: 'abc', kind: 'table', schema: 'app', table: 'users' })).json();
  const keep = await openConsole('other');
  await call('PUT', `/consoles/${a.id}`, { windowId: 'w1', text: 'A' });
  await call('PUT', `/consoles/${keep.id}`, { windowId: 'w1', text: 'K' });
  assert.equal((await call('DELETE', '/abc')).status, 204);
  assert.deepEqual(consoleCalls.sort(), ['closeForDataSource:abc', `closeTab:${a.id}`, `closeTab:${t.id}`].sort());
  assert.deepEqual(consoleDisk, { [keep.id]: 'K' });
  assert.deepEqual(consoleText.owners(), { [keep.id]: 'w1' });
});

test('the /workspace orphan prune closes the orphans\' sessions and removes their text', async () => {
  saved();
  saved('other');
  const a = await openConsole('abc');
  const keep = await openConsole('other');
  await call('PUT', `/consoles/${a.id}`, { windowId: 'w1', text: 'A' });
  await call('PUT', `/consoles/${keep.id}`, { windowId: 'w1', text: 'K' });
  items = items.filter((d) => d.id !== 'abc'); // gone, tabs left behind
  const ws = await (await call('GET', '/workspace')).json();
  assert.deepEqual(ws.tabs.map((x: DbTab) => x.id), [keep.id]);
  assert.deepEqual(consoleCalls, [`closeTab:${a.id}`]);
  assert.deepEqual(consoleDisk, { [keep.id]: 'K' });
  assert.deepEqual(ws.owners, { [keep.id]: 'w1' });
});

// Full cell values. The pool answers OCTET_LENGTH first, then the value.
const cellTable = { columns: [
  { name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false },
  { name: 'body', type: 'mediumtext', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false },
], indexes: [], foreignKeys: [], engine: 'InnoDB' };
const cellReq = (over: Record<string, unknown> = {}) => ({ schema: 'app', table: 'posts', column: 'body', key: { id: 5 }, ...over });

test('POST /:id/cell returns the full value by primary key', async () => {
  saved();
  tableDetail = cellTable;
  poolAnswers = [[{ len: 5 }], [{ v: 'hello' }]];
  const res = await call('POST', '/abc/cell', cellReq());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { kind: 'text', value: 'hello', bytes: 5 });
  assert.deepEqual(introspected, [{ fn: 'describeTable', args: ['app', 'posts'] }]);
  assert.deepEqual(poolQueries.map((q) => q.params), [[5], [5]]);
});

test('POST /:id/cell: 404 row, 409 no key, 413 too large, 404 table', async () => {
  saved();
  tableDetail = cellTable;
  poolAnswers = [[]];
  let res = await call('POST', '/abc/cell', cellReq());
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Row not found.' });

  res = await call('POST', '/abc/cell', cellReq({ key: { other: 1 } }));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'This value can’t be looked up: the table has no primary key in this result.' });

  poolAnswers = [[{ len: FULL_VALUE_MAX_BYTES + 1 }]];
  res = await call('POST', '/abc/cell', cellReq());
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'This value is larger than 16 MB. Export it instead.' });

  tableDetail = null;
  res = await call('POST', '/abc/cell', cellReq());
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Table not found.' });
  assert.equal((await call('POST', '/zzz/cell', cellReq())).status, 404);
});

test('POST /:id/cell validates the body before any query', async () => {
  saved();
  tableDetail = cellTable;
  const bad = [
    cellReq({ schema: '' }), cellReq({ table: 'x'.repeat(65) }), cellReq({ column: 7 }), cellReq({ key: null }),
    cellReq({ key: [5] }), cellReq({ key: { id: { kind: 'binary' } } }), cellReq({ key: { id: true } }),
    cellReq({ key: { ['x'.repeat(65)]: 1 } }), cellReq({ key: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])) }),
  ];
  for (const b of bad) assert.equal((await call('POST', '/abc/cell', b)).status, 400, JSON.stringify(b).slice(0, 80));
  assert.equal(introspected.length, 0);
  assert.equal(poolQueries.length, 0);
  // A '__proto__' key is just a column the table doesn't have.
  const proto = await fetch(`${base}/abc/cell`, { method: 'POST', headers: { 'content-type': 'application/json', [DB_SECRET_HEADER]: DB_SECRET },
    body: '{"schema":"app","table":"posts","column":"body","key":{"__proto__":null,"id":5}}' });
  assert.equal(proto.status, 409);
});

test('POST /:id/cell: a query error is a 502 without the password', async () => {
  saved();
  tableDetail = cellTable;
  const orig = fakePool.query;
  fakePool.query = async () => { throw new Error(`boom ${PASSWORD}`); };
  try {
    const res = await call('POST', '/abc/cell', cellReq());
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.ok(!text.includes(PASSWORD), text);
  } finally {
    fakePool.query = orig;
  }
});

// ---- Export (Plan 3b Task 4) ----

const exportOptions = (over: Partial<DbExportOptions> = {}): DbExportOptions => ({
  format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true, ...over,
});
const textCol = (name: string) => ({ name, type: 'VAR_STRING', schema: 'app', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false });
const rowsExport = (over: Partial<DbExportRequest> = {}): DbExportRequest => ({
  options: exportOptions(), scope: 'rows', name: 'users', columns: [textCol('a'), textCol('b')], rows: [['x', null], ['y,z', '1']], ...over,
});
const wholeExport = (over: Partial<DbExportRequest> = {}): DbExportRequest => ({
  options: exportOptions(), scope: 'whole', name: 'result', source: { tabId: 'tab-1', runId: 'r1', index: 0 }, ...over,
});
const finishedExport = async (id: string): Promise<DbExportStatus> => {
  for (let i = 0; i < 500; i++) {
    const st = (await (await call('GET', `/exports/${id}`)).json()) as DbExportStatus;
    if (st.state !== 'running') return st;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('export never finished');
};

test('POST /:id/exports writes the sent rows to the picked file; status, reveal and delete go by id', async () => {
  saved();
  const res = await call('POST', '/abc/exports', rowsExport());
  assert.equal(res.status, 201);
  const st = (await res.json()) as DbExportStatus;
  assert.equal(st.fileName, 'users.csv');
  assert.deepEqual(picked, ['users.csv']);
  const done = await finishedExport(st.id);
  assert.equal(done.state, 'done');
  assert.equal(done.rows, 2);
  assert.ok(!JSON.stringify(done).includes(exportDir), 'no path in a status');
  assert.equal(await readFile(path.join(exportDir, 'users.csv'), 'utf8'), 'a,b\nx,\n"y,z",1\n');
  assert.equal((await call('POST', `/exports/${st.id}/reveal`)).status, 204);
  assert.deepEqual(revealedPaths, [path.join(exportDir, 'users.csv')]);
  assert.equal((await call('DELETE', `/exports/${st.id}`)).status, 204);
  assert.equal((await call('GET', '/exports/nope')).status, 404);
  assert.equal((await call('POST', '/exports/nope/reveal')).status, 404);
  assert.equal((await call('DELETE', '/exports/nope')).status, 404);
});

test('POST /:id/exports: a cancelled dialog is 200 { canceled: true }', async () => {
  saved();
  exportHost = { pickSavePath: async () => null, reveal: () => {} };
  const res = await call('POST', '/abc/exports', rowsExport());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { canceled: true });
});

test('whole export runs on a READ ONLY session and writes every row', async () => {
  saved('abc', { readOnly: false });
  const res = await call('POST', '/abc/exports', wholeExport());
  assert.equal(res.status, 201);
  const done = await finishedExport(((await res.json()) as DbExportStatus).id);
  assert.equal(done.state, 'done');
  assert.equal(done.rows, 2);
  assert.deepEqual(exportSessions, [{ maxExecutionMs: 600000, readOnly: true }]);
  assert.equal(await readFile(path.join(exportDir, 'result.csv'), 'utf8'), 'n\n1\n2\n');
});

test('a failed export leaves the file it would replace untouched, and no temp file behind', async () => {
  saved('abc', { readOnly: false });
  const target = path.join(exportDir, 'result.csv');
  await writeFile(target, 'ORIGINAL');
  exportFail = Object.assign(new Error('Lost connection to MySQL server during query'), { errno: 2013 });
  const failed = await finishedExport(((await (await call('POST', '/abc/exports', wholeExport())).json()) as DbExportStatus).id);
  assert.equal(failed.state, 'error');
  assert.equal(await readFile(target, 'utf8'), 'ORIGINAL');
  assert.deepEqual((await readdir(exportDir)).filter((f) => f.includes('argus-export')), []);
  exportFail = null;
  const done = await finishedExport(((await (await call('POST', '/abc/exports', wholeExport())).json()) as DbExportStatus).id);
  assert.equal(done.state, 'done');
  assert.equal(await readFile(target, 'utf8'), 'n\n1\n2\n');
  assert.deepEqual((await readdir(exportDir)).filter((f) => f.includes('argus-export')), []);
});

test('POST /:id/exports: unknown body keys are 400; the window id reaches the save dialog', async () => {
  saved();
  for (const body of [{ ...rowsExport(), path: '/etc/x' }, { ...rowsExport(), extra: 1 }, { ...rowsExport(), options: { ...(rowsExport().options as object), extra: 1 } }]) {
    const res = await call('POST', '/abc/exports', body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.deepEqual(picked, []);
  const res = await call('POST', '/abc/exports', { ...rowsExport(), windowId: 'win_2' });
  assert.equal(res.status, 201);
  assert.deepEqual(picked, ['win_2:users.csv']);
  await finishedExport(((await res.json()) as DbExportStatus).id);
});

test('whole export of a prod source without confirmed → 409 confirm; with it → 201', async () => {
  saved('abc', { color: 'prod' });
  const res = await call('POST', '/abc/exports', wholeExport());
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'Confirm the export first.', confirm: true });
  assert.deepEqual(picked, []);
  assert.equal((await call('POST', '/abc/exports', wholeExport({ confirmed: true }))).status, 201);
});

test('whole export of a result that is out of date → 409', async () => {
  saved();
  exportStatement = null;
  const res = await call('POST', '/abc/exports', wholeExport());
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'This result is out of date. Run it again.' });
});

test('export without the Argus app host → 501', async () => {
  saved();
  exportHost = undefined;
  const res = await call('POST', '/abc/exports', rowsExport());
  assert.equal(res.status, 501);
  assert.deepEqual(await res.json(), { error: 'Export needs the Argus app.' });
});

test('export: bad delimiter or shape → 400, unknown data source → 404, before any dialog', async () => {
  saved();
  const bad = await call('POST', '/abc/exports', rowsExport({ options: exportOptions({ delimiter: ',,' }) }));
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'The delimiter and the quote must each be one character, not a line break, and different from each other.' });
  assert.equal((await call('POST', '/abc/exports', rowsExport({ rows: [['only one cell']] }))).status, 400);
  assert.equal((await call('POST', '/abc/exports', { ...rowsExport(), scope: 'all' })).status, 400);
  assert.equal((await call('POST', '/zzz/exports', rowsExport())).status, 404);
  assert.deepEqual(picked, []);
});

test('POST /:id/exports accepts a body over the app-wide 1 MB limit', async () => {
  saved();
  const big = 'x'.repeat(2 * 1024 * 1024);
  const res = await call('POST', '/abc/exports', rowsExport({ rows: [[big, null]] }));
  assert.equal(res.status, 201);
  assert.equal((await finishedExport(((await res.json()) as DbExportStatus).id)).state, 'done');
  // Every other route keeps the 1 MB default.
  assert.equal((await call('PUT', '/consoles/t1', { windowId: 'w1', text: big })).status, 413);
});

test('PUT only reconnects for connection fields', async () => {
  saved();
  for (const change of [{ name: 'Renamed' }, { color: 'prod' as const }]) {
    closedIds = []; consoleCalls = []; exportCalls = []; dsChanged = 0; tunnelCloses = [];
    const res = await call('PUT', '/abc', input(change));
    assert.equal(res.status, 200);
    assert.deepEqual(closedIds, [], JSON.stringify(change));
    assert.deepEqual(tunnelCloses, [], 'a cosmetic edit keeps the tunnel');
    assert.deepEqual(consoleCalls, []);
    assert.deepEqual(exportCalls, []);
    assert.equal(dsChanged, 1, 'db:changed is emitted either way');
  }
  // A new connect timeout counts too: a live tunnel was opened with the old one.
  for (const change of [{ host: 'other.local' }, { readOnly: false }, { password: '' }, { sshPassphrase: 'p' }, { options: { tls: 'off' as const } }, { port: 3307 }, { options: { connectTimeoutMs: 5000 } }]) {
    items = []; saved();
    closedIds = []; consoleCalls = []; exportCalls = []; dsChanged = 0; tunnelCloses = []; agentCloses = [];
    const res = await call('PUT', '/abc', input(change));
    assert.equal(res.status, 200, JSON.stringify(change));
    assert.deepEqual(closedIds, ['abc'], JSON.stringify(change));
    assert.deepEqual(agentCloses, ['abc'], `agent statements stop too: ${JSON.stringify(change)}`);
    assert.deepEqual(tunnelCloses, ['abc'], JSON.stringify(change));
    assert.deepEqual(consoleCalls, ['closeForDataSource:abc']);
    assert.deepEqual(exportCalls, ['closeForDataSource:abc']);
    assert.equal(dsChanged, 1);
  }
});

test('changing agent access keeps sessions open', async () => {
  // Ruling G13: agent access is not a connection field. An access-only PUT closes nothing.
  saved();
  await call('POST', '/abc/connect');
  for (const agentAccess of ['read', 'readwrite', 'off'] as const) {
    closedIds = []; consoleCalls = []; exportCalls = []; changeCloses = []; tunnelDetaches = []; tunnelCloses = []; dsChanged = 0; agentCloses = [];
    const res = await call('PUT', '/abc', input({ agentAccess }));
    assert.equal(res.status, 200, agentAccess);
    const body = await res.json();
    assert.equal(body.agentAccess, agentAccess, 'the setting round-trips');
    assert.equal(body.reconnected, false);
    assert.equal(items.find((d) => d.id === 'abc')!.agentAccess, agentAccess);
    assert.deepEqual(closedIds, [], 'no pool closed');
    assert.deepEqual(consoleCalls, [], 'no console closed');
    assert.deepEqual(exportCalls, [], 'no export closed');
    assert.deepEqual(changeCloses, [], 'no changeset closed');
    assert.deepEqual(agentCloses, [], 'no agent statement stopped');
    assert.deepEqual(tunnelDetaches, [], 'no tunnel detached');
    assert.deepEqual(tunnelCloses, [], 'no tunnel closed');
    assert.equal(dsChanged, 1, 'db:changed is emitted');
  }
  assert.equal(connections.state().length, 1, 'the pool stays open');
});

test('needsReconnect compares options and ssh deeply', async () => {
  const { needsReconnect } = await import('./databases.js');
  const ds = { id: 'a', ...input({ ssh: { host: 'b', port: 22, user: 'u', keyPath: '/k' }, options: { tls: 'verify', connectTimeoutMs: 5000 } }) };
  const same = { ...ds, ssh: { keyPath: '/k', user: 'u', port: 22, host: 'b' }, options: { connectTimeoutMs: 5000, tls: 'verify' as const } };
  assert.equal(needsReconnect(ds, same, input()), false);
  assert.equal(needsReconnect(ds, { ...ds, name: 'x', color: 'prod' }, input()), false);
  assert.equal(needsReconnect(ds, { ...ds, ssh: { ...ds.ssh!, port: 2222 } }, input()), true);
  assert.equal(needsReconnect(ds, { ...ds, database: 'other' }, input()), true);
  assert.equal(needsReconnect(ds, { ...ds, user: 'v' }, input()), true);
  assert.equal(needsReconnect(ds, ds, input({ password: 'new' })), true);
});

test('needsReconnect: a server-kept publicKey is no change; regenerateSshKey on an Argus key is one', async () => {
  const { needsReconnect } = await import('./databases.js');
  const ssh = { host: 'b', port: 22, user: 'u', keySource: 'argus' as const, publicKey: 'ssh-ed25519 AAAA argus-a' };
  const ds = { id: 'a', ...input({ ssh }) };
  assert.equal(needsReconnect(ds, { ...ds, ssh: { ...ssh } }, input({ ssh })), false);
  assert.equal(needsReconnect(ds, ds, input({ ssh, regenerateSshKey: false })), false);
  assert.equal(needsReconnect(ds, ds, input({ ssh, regenerateSshKey: true })), true, 'predicted before the server sets the new key');
  const file = { ...ds, ssh: { host: 'b', port: 22, user: 'u', keyPath: '/k' } };
  assert.equal(needsReconnect(file, file, input({ ssh: file.ssh, regenerateSshKey: true })), false, 'nothing is generated for a file key');
  assert.equal(needsReconnect(ds, { ...ds, ssh: { ...ssh, hostKeyFingerprint: 'SHA256:x' } }, input()), true, 'a trusted host key closes the pool');
});

// G3: the SSH key pairs on the hop; the DB password also needs the host key (or TLS verify).
{
  const FP = 'SHA256:bYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const FP2 = 'SHA256:AYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const ssh = { host: 'bastion', port: 22, user: 'u', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: FP };
  const ds = (over: Partial<DataSource> = {}): DataSource => ({ id: 'a', ...input({ database: 'app', options: { tls: 'encrypt' }, ssh }), ...over } as DataSource);
  const sshChanges: Partial<DataSource>[] = [
    { ssh: { ...ssh, host: 'evil' } }, { ssh: { ...ssh, port: 2222 } }, { ssh: { ...ssh, user: 'root' } },
    { ssh: { ...ssh, keySource: 'argus', keyPath: undefined } }, { ssh: { ...ssh, keyPath: '/other' } }, { ssh: undefined },
  ];
  const dbChanges: Partial<DataSource>[] = [
    { host: 'other' }, { port: 1 }, { user: 'x' }, { database: 'd' }, { database: undefined }, { options: { tls: 'off' } }, { options: { tls: 'verify' } },
  ];

  test('sameSshKeyTarget ignores the fingerprint', async () => {
    const { sameSshKeyTarget } = await import('./databases.js');
    assert.equal(sameSshKeyTarget(ds(), ds()), true);
    assert.equal(sameSshKeyTarget(ds({ ssh: undefined }), ds({ ssh: undefined })), true);
    for (const over of sshChanges) {
      assert.equal(sameSshKeyTarget(ds(), ds(over)), false, JSON.stringify(over));
      assert.equal(sameSshKeyTarget(ds(over), ds()), false, `reverse ${JSON.stringify(over)}`);
    }
    // A legacy source (no keySource) is a file key.
    const { keySource: _k, ...legacy } = ssh;
    assert.equal(sameSshKeyTarget(ds(), ds({ ssh: legacy })), true);
    for (const over of [{ ssh: { ...ssh, hostKeyFingerprint: FP2 } }, { ssh: { ...ssh, hostKeyFingerprint: undefined } }, { ssh: { ...ssh, publicKey: 'ssh-ed25519 AAAA x' } }, ...dbChanges]) {
      assert.equal(sameSshKeyTarget(ds(), ds(over)), true, JSON.stringify(over));
    }
  });

  test('sameTarget needs the fingerprint unless TLS verifies', async () => {
    const { sameTarget } = await import('./databases.js');
    assert.equal(sameTarget(ds(), ds()), true);
    for (const over of [...sshChanges, ...dbChanges]) {
      assert.equal(sameTarget(ds(), ds(over)), false, JSON.stringify(over));
    }
    for (const fp of [FP2, undefined]) {
      for (const tls of ['encrypt', 'off'] as const) {
        const a = ds({ options: { tls } });
        assert.equal(sameTarget(a, ds({ options: { tls }, ssh: { ...ssh, hostKeyFingerprint: fp } })), false, `${tls} ${fp}`);
      }
      assert.equal(sameTarget(ds({ options: { tls: 'verify' } }), ds({ options: { tls: 'verify' }, ssh: { ...ssh, hostKeyFingerprint: fp } })), true, `verify ${fp}`);
    }
    // First trust: saved without a fingerprint, tested with one.
    const bare = { ...ssh, hostKeyFingerprint: undefined };
    assert.equal(sameTarget(ds({ ssh: bare }), ds()), false);
    assert.equal(sameTarget(ds({ ssh: { ...ssh, publicKey: 'ssh-ed25519 AAAA a' } }), ds({ ssh: { ...ssh, publicKey: 'ssh-ed25519 BBBB b' } })), true);
  });
}

test('close paths stop consoles and exports before the pool closes (their KILL still finds it open)', async () => {
  saved();
  const settled = () => { const log = [...closeLog]; closeLog = []; return log; };
  closeLog = [];
  assert.equal((await call('POST', '/abc/disconnect')).status, 204);
  assert.deepEqual(settled().slice(-2), ['pool', 'tunnels'], 'disconnect');
  assert.equal((await call('PUT', '/abc', input({ host: 'other.local' }))).status, 200);
  assert.deepEqual(settled().slice(-2), ['pool', 'tunnels'], 'PUT');
  assert.equal((await call('DELETE', '/abc')).status, 204);
  const log = settled();
  assert.deepEqual(log.slice(-2), ['pool', 'tunnels'], 'delete: the tunnel closes last');
  assert.deepEqual([...log].sort(), ['agent', 'changes', 'consoles', 'exports', 'pool', 'tunnels']);
  assert.deepEqual(tunnelCloses, ['abc', 'abc', 'abc']);
  assert.deepEqual(tunnelDetaches, ['abc', 'abc', 'abc']);
  assert.deepEqual(changeCloses, ['abc', 'abc', 'abc'], 'disconnect, PUT and delete each stop the changesets');
  assert.deepEqual(agentCloses, ['abc', 'abc', 'abc'], 'disconnect, PUT and delete each stop the agent statements');
});

test('close paths detach the tunnels first: a use() between the awaits dials a fresh tunnel that stays open', async () => {
  saved();
  const made: Array<{ closes: number }> = [];
  realTunnels = new TunnelManager({
    idleMs: 60000,
    open: () => {
      const t = { closes: 0 };
      made.push(t);
      return {
        connect: async () => ({ reachedMs: 1, authMs: 1 }),
        stream: (): Duplex => new PassThrough(),
        close: async () => { t.closes++; },
      } as unknown as SshTunnel;
    },
  });
  const target = {
    dataSourceId: 'abc', shareKey: 'abc|bastion', host: 'bastion', port: 22, user: 'u',
    hostKeyFingerprint: 'SHA256:a', loadKey: async () => 'K', passphrase: null,
  };
  (await realTunnels.acquire(target, 1000)).release();
  assert.equal(made.length, 1);
  for (const [m, p, b] of [['POST', '/abc/disconnect'], ['PUT', '/abc', input({ host: 'other.local' })]] as const) {
    let lease: Awaited<ReturnType<TunnelManager['acquire']>> | null = null;
    const before = made.length;
    // A pool opened while the source is closing (a use() that lands between the awaits).
    onPoolClose = async () => { lease = await realTunnels!.acquire(target, 1000); };
    assert.equal((await call(m, p, b)).status, m === 'PUT' ? 200 : 204);
    onPoolClose = null;
    assert.equal(made.length, before + 1, `${m} ${p}: the use() got a fresh tunnel`);
    assert.equal(made[before - 1].closes, 1, `${m} ${p}: the old tunnel closed`);
    assert.equal(made[before].closes, 0, `${m} ${p}: the fresh tunnel stays open`);
    lease!.release();
  }
  await realTunnels.closeAll();
});

test('delete and disconnect close the data source\'s exports', async () => {
  saved();
  assert.equal((await call('POST', '/abc/disconnect')).status, 204);
  assert.deepEqual(exportCalls, ['closeForDataSource:abc']);
  assert.equal((await call('DELETE', '/abc')).status, 204);
  assert.deepEqual(exportCalls, ['closeForDataSource:abc', 'closeForDataSource:abc']);
});

// ---------------------------------------------------------------- POST /:id/changes

const changeBody = (over: Record<string, unknown> = {}) => ({ schema: 'app', table: 't1', changes: [{ op: 'delete', key: { id: 1 } }], ...over });

test('POST /:id/changes: the outcome\'s status and body; errors as { error }', async () => {
  saved();
  const ok = await call('POST', '/abc/changes', changeBody({ dryRun: true }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { kind: 'applied', updated: 1, inserted: 0, deleted: 0 });
  assert.deepEqual(changeCalls, [{ id: 'abc', req: { schema: 'app', table: 't1', changes: [{ op: 'delete', key: { id: 1 } }], dryRun: true } }]);
  changesAnswer = async () => ({ status: 409, error: 'This data source is read-only, so its rows can’t be edited.' });
  const ro = await call('POST', '/abc/changes', changeBody());
  assert.equal(ro.status, 409);
  assert.deepEqual(await ro.json(), { error: 'This data source is read-only, so its rows can’t be edited.' });
  changesAnswer = async () => { throw new ChangesDbError(502, 'Connection refused.'); };
  const down = await call('POST', '/abc/changes', changeBody());
  assert.equal(down.status, 502);
  assert.deepEqual(await down.json(), { error: 'Connection refused.' });
});

test('POST /:id/changes: unknown or bad id is 404; a bad body is 400 and reaches no service', async () => {
  saved();
  assert.equal((await call('POST', '/zzz/changes', changeBody())).status, 404);
  assert.equal((await call('POST', '/bad%20id/changes', changeBody())).status, 404);
  const bads: unknown[] = [
    changeBody({ extra: 1 }),
    changeBody({ changes: [{ op: 'delete', key: { id: { toSqlString: 'x' } } }] }),
    changeBody({ changes: [{ op: 'update', key: { id: 1 }, set: { n: ['a', 'b'] }, original: { n: 'x' } }] }),
    changeBody({ changes: [{ op: 'insert', values: { n: 5 } }] }),
    changeBody({ changes: 'x' }),
    changeBody({ confirmed: 'yes' }),
  ];
  for (const b of bads) {
    const res = await call('POST', '/abc/changes', b);
    assert.equal(res.status, 400, JSON.stringify(b));
    assert.deepEqual(await res.json(), { error: 'Couldn’t read the changes. Reload the window and try again.' });
  }
  assert.deepEqual(changeCalls, []);
});

test('POST /:id/changes accepts a body over the app-wide 1 MB limit', async () => {
  saved();
  const big = 'x'.repeat(2 * 1024 * 1024);
  const res = await call('POST', '/abc/changes', changeBody({ changes: [{ op: 'insert', values: { n: big } }] }));
  assert.equal(res.status, 200);
  assert.equal((changeCalls[0].req.changes[0] as { values: { n: string } }).values.n.length, big.length);
  assert.equal((await call('PUT', '/consoles/t1', { windowId: 'w1', text: big })).status, 413);
});

// ---- POST /test over SSH: secret pairing (G3) and the body publicKey (G10) ----
{
  const FP = 'SHA256:bYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const FP2 = 'SHA256:AYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
  const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nsaved-argus-key\n-----END OPENSSH PRIVATE KEY-----\n';
  const ssh = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: FP };
  const saveSsh = (over: Partial<DataSourceInput> = {}) => {
    items = [{ ...input({ ssh, ...over }), id: 'abc', hasPassword: true, hasSshPassphrase: true } as DataSourceView];
    stored.abc = 'stored-pw';
    storedPassphrase.abc = 'stored-pp';
    storedKey.abc = KEY;
  };
  const secretsOf = (i = 0) => {
    const s = tested[i].secrets;
    return { password: s.password, sshPassphrase: s.sshPassphrase ?? null, sshKey: s.sshKey ?? null };
  };

  test('POST /test pairs secrets on their targets (G3)', async () => {
    // A changed hop (or no hop): nothing saved is sent.
    for (const over of [{ host: 'evil' }, { port: 2222 }, { user: 'root' }, { keySource: 'argus' as const, keyPath: undefined }, { keyPath: '/other' }]) {
      saveSsh(); tested = [];
      await call('POST', '/test', { ...input({ ssh: { ...ssh, ...over } }), id: 'abc' });
      assert.deepEqual(secretsOf(), { password: null, sshPassphrase: null, sshKey: null }, JSON.stringify(over));
    }
    // The saved Argus key goes to an Argus-key hop; a file key is read from its path by the test.
    const argus = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus' as const, hostKeyFingerprint: FP };
    for (const [hop, key] of [[ssh, null], [argus, KEY]] as const) {
      // A new host key only: the key and passphrase go (public-key auth can't be relayed); the
      // password only when TLS verifies the DB server.
      for (const [tls, password] of [['encrypt', null], ['verify', 'stored-pw']] as const) {
        saveSsh({ ssh: hop, options: { tls } }); tested = [];
        await call('POST', '/test', { ...input({ options: { tls }, ssh: { ...hop, hostKeyFingerprint: FP2 } }), id: 'abc' });
        assert.deepEqual(secretsOf(), { password, sshPassphrase: 'stored-pp', sshKey: key }, `${hop.keySource} ${tls}`);
      }
      // No change: all of them.
      saveSsh({ ssh: hop }); tested = [];
      await call('POST', '/test', { ...input({ ssh: hop }), id: 'abc' });
      assert.deepEqual(secretsOf(), { password: 'stored-pw', sshPassphrase: 'stored-pp', sshKey: key }, hop.keySource);
    }
    // A typed value always wins, on any target.
    for (const target of [ssh, { ...ssh, host: 'evil' }]) {
      saveSsh(); tested = [];
      await call('POST', '/test', { ...input({ ssh: target }), id: 'abc', password: 'typed-pw', sshPassphrase: 'typed-pp' });
      assert.equal(secretsOf().password, 'typed-pw');
      assert.equal(secretsOf().sshPassphrase, 'typed-pp');
    }
    // An empty typed passphrase is kept as typed.
    saveSsh(); tested = [];
    await call('POST', '/test', { ...input({ ssh }), id: 'abc', sshPassphrase: '' });
    assert.equal(secretsOf().sshPassphrase, '');
  });

  test('POST /test on an unsaved source sends no saved secret', async () => {
    await call('POST', '/test', input({ ssh }));
    assert.deepEqual(secretsOf(), { password: null, sshPassphrase: null, sshKey: null });
  });

  test('trust then rerun gets the saved Argus key (G3)', async () => {
    const argus = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus' as const };
    saveSsh({ ssh: argus });
    testAnswer = (ds) => (ds.ssh?.hostKeyFingerprint
      ? { ok: true, steps: [] }
      : { ok: false, steps: [], hostKey: { status: 'unknown', fingerprint: FP } });
    const first = await (await call('POST', '/test', { ...input({ ssh: argus }), id: 'abc' })).json() as TestConnectionResult;
    assert.equal(first.hostKey?.fingerprint, FP);
    assert.equal(secretsOf(0).sshKey, KEY);
    await call('POST', '/test', { ...input({ ssh: { ...argus, hostKeyFingerprint: first.hostKey!.fingerprint } }), id: 'abc' });
    assert.equal(tested[1].ds.ssh?.hostKeyFingerprint, FP);
    assert.equal(secretsOf(1).sshKey, KEY);
    assert.equal(secretsOf(1).sshPassphrase, 'stored-pp');
  });

  test('body publicKey never reaches testConnection (G10)', async () => {
    const argus = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus' as const, hostKeyFingerprint: FP };
    saveSsh({ ssh: { ...argus, publicKey: 'ssh-ed25519 AAAA saved' } as DataSourceInput['ssh'] });
    for (const body of [
      { ...input({ ssh: { ...argus, publicKey: 'ssh-ed25519 AAAA evil' } as DataSourceInput['ssh'] }), id: 'abc' },
      { ...input({ ssh: argus }), id: 'abc', regenerateSshKey: true },
      { ...input({ ssh: { ...argus, regenerateSshKey: true, extra: 1 } as unknown as DataSourceInput['ssh'] }), id: 'abc' },
    ]) {
      tested = [];
      const res = await call('POST', '/test', body);
      assert.equal(res.status, 200);
      const ds = tested[0].ds as DataSource & { regenerateSshKey?: unknown };
      assert.ok(ds.ssh);
      assert.ok(!Object.hasOwn(ds.ssh, 'publicKey'), 'no publicKey');
      assert.deepEqual(Object.keys(ds.ssh).sort(), ['host', 'hostKeyFingerprint', 'keySource', 'port', 'user']);
      assert.ok(!Object.hasOwn(ds, 'regenerateSshKey'));
      // The saved key is still the one sent: publicKey is not part of the target. A top-level
      // regenerateSshKey asks for a new pair, so the old key isn't tested (its own test below).
      assert.equal(secretsOf().sshKey, Object.hasOwn(body, 'regenerateSshKey') ? null : KEY);
    }
  });

  test('POST /test and POST /:id/test never answer with a private key', async () => {
    saveSsh({ ssh: { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus', hostKeyFingerprint: FP } });
    testAnswer = () => ({ ok: false, steps: [{ id: 'ssh', ok: false, ms: 1, error: 'refused' }] });
    for (const [m, p, b] of [['POST', '/test', { ...input({ ssh: items[0].ssh }), id: 'abc' }], ['POST', '/abc/test', undefined]] as const) {
      const text = await (await call(m, p, b)).text();
      assert.ok(!text.includes('PRIVATE KEY'), p);
      assert.ok(!text.includes('saved-argus-key'), p);
      assert.ok(!text.includes('stored-pp') && !text.includes('stored-pw'), p);
    }
  });

  test('POST /test with "Create a new key pair" asks for a save instead of testing the old key', async () => {
    const argus = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus' as const, hostKeyFingerprint: FP };
    saveSsh({ ssh: argus });
    await call('POST', '/test', { ...input({ ssh: argus }), id: 'abc', regenerateSshKey: true });
    assert.equal(secretsOf().sshKey, null, 'the old key is not sent: the test answers "Save the data source to create its key…"');
    assert.equal(secretsOf().sshPassphrase, 'stored-pp');
    tested = [];
    await call('POST', '/test', { ...input({ ssh: argus }), id: 'abc', regenerateSshKey: false });
    assert.equal(secretsOf().sshKey, KEY, 'without the request the saved key is tested');
  });

  test('a locked Keychain on the test routes answers the secret-unavailable copy, never the raw error', async () => {
    const argus = { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus' as const, hostKeyFingerprint: FP };
    saveSsh({ ssh: argus });
    keyReadFails = true;
    for (const [m, p, b] of [['POST', '/test', { ...input({ ssh: argus }), id: 'abc' }], ['POST', '/abc/test', undefined]] as const) {
      tested = [];
      const res = await call(m, p, b);
      assert.equal(res.status, 502, p);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { error: "Couldn't read this data source's password from the Keychain." }, p);
      assert.ok(!text.includes('KEYCHAIN-RAW-DETAIL') && !text.includes('-25308'), p);
      assert.equal(tested.length, 0, `${p}: nothing is tested`);
    }
  });

  test('POST /:id/test passes all three saved values', async () => {
    saveSsh({ ssh: { host: 'bastion', port: 22, user: 'ec2-user', keySource: 'argus', hostKeyFingerprint: FP } });
    await call('POST', '/abc/test');
    assert.deepEqual(secretsOf(), { password: 'stored-pw', sshPassphrase: 'stored-pp', sshKey: KEY });
    assert.ok(!Object.hasOwn(tested[0].ds, 'hasPassword'));
  });
}
