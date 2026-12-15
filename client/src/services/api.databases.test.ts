import { describe, it, expect, vi, afterEach } from 'vitest';
import { api, authFetch, dbSecret } from './api.js';

function respond(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300, status, statusText: `HTTP ${status}`,
    json: async () => body,
  } as unknown as Response;
}

let calls: Array<{ url: string; method: string; body?: string }> = [];
function stub(status: number, body?: unknown) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined });
    return Promise.resolve(respond(status, body));
  }));
}
afterEach(() => { vi.unstubAllGlobals(); });

describe('databases explorer api', () => {
  it('getDbWorkspace GETs the workspace', async () => {
    stub(200, { tabs: [], connections: [], owners: {}, transactions: {} });
    expect(await api.getDbWorkspace()).toEqual({ tabs: [], connections: [], owners: {}, transactions: {} });
    expect(calls[0]).toMatchObject({ url: '/api/databases/workspace', method: 'GET' });
  });

  it('openDbTab POSTs the request; closeDbTab DELETEs an encoded id', async () => {
    stub(201, { id: 't1' });
    expect(await api.openDbTab({ dataSourceId: 'a', kind: 'console' })).toEqual({ id: 't1' });
    expect(calls[0]).toMatchObject({ url: '/api/databases/tabs', method: 'POST' });
    expect(JSON.parse(calls[0].body!)).toEqual({ dataSourceId: 'a', kind: 'console' });
    stub(204);
    await api.closeDbTab('t/1');
    expect(calls[0]).toMatchObject({ url: '/api/databases/tabs/t%2F1', method: 'DELETE' });
  });

  it('connect / disconnect POST to the encoded id', async () => {
    stub(200, { dataSourceId: 'a b', serverVersion: '8' });
    expect(await api.connectDataSource('a b')).toEqual({ dataSourceId: 'a b', serverVersion: '8' });
    expect(calls[0]).toMatchObject({ url: '/api/databases/a%20b/connect', method: 'POST' });
    stub(204);
    await api.disconnectDataSource('a b');
    expect(calls[0]).toMatchObject({ url: '/api/databases/a%20b/disconnect', method: 'POST' });
  });

  it('explorer reads encode every path segment', async () => {
    stub(200, { items: [], offset: 0, hasMore: false });
    await api.listDbSchemas('ds/1', 500);
    expect(calls[0].url).toBe('/api/databases/ds%2F1/schemas?offset=500');
    stub(200, { items: [], offset: 0, hasMore: false });
    await api.listDbObjects('ds', 'my schema', 'view', 0);
    expect(calls[0].url).toBe('/api/databases/ds/objects?schema=my%20schema&kind=view&offset=0');
    stub(200, { columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' });
    await api.describeDbTable('ds', 'a/b', 't?x#y');
    expect(calls[0].url).toBe('/api/databases/ds/table?schema=a%2Fb&name=t%3Fx%23y');
  });

  it('a schema or table name made only of dots travels in the query, never as a path dot-segment', async () => {
    stub(200, { items: [], offset: 0, hasMore: false });
    await api.listDbObjects('ds', '..', 'table', 0);
    expect(calls[0].url).toBe('/api/databases/ds/objects?schema=..&kind=table&offset=0');
    stub(200, { columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' });
    await api.describeDbTable('ds', '.', '...');
    expect(calls[0].url).toBe('/api/databases/ds/table?schema=.&name=...');
  });

  it('a server error rejects with its message', async () => {
    stub(502, { error: 'Access denied' });
    await expect(api.connectDataSource('a')).rejects.toMatchObject({ name: 'ApiError', status: 502, message: 'Access denied' });
  });
});

describe('databases console api', () => {
  it('getDbConsole GETs the encoded tab id', async () => {
    stub(200, { text: 'SELECT 1', owner: 'w1' });
    expect(await api.getDbConsole('t/1')).toEqual({ text: 'SELECT 1', owner: 'w1' });
    expect(calls[0]).toMatchObject({ url: '/api/databases/consoles/t%2F1', method: 'GET' });
  });

  it('saveDbConsole PUTs the window id and text', async () => {
    stub(204);
    await api.saveDbConsole('t 1', 'w_1', 'SELECT 2;');
    expect(calls[0]).toMatchObject({ url: '/api/databases/consoles/t%201', method: 'PUT' });
    expect(JSON.parse(calls[0].body!)).toEqual({ windowId: 'w_1', text: 'SELECT 2;' });
  });

  it('a save refused as owned elsewhere rejects with its status', async () => {
    stub(409, { error: 'This console is open in another window.' });
    await expect(api.saveDbConsole('t', 'w', 'x')).rejects.toMatchObject({ name: 'ApiError', status: 409 });
  });

  it('saveDbConsole with keepalive sends it through authFetch, only within the keepalive budget', async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => { inits.push(init ?? {}); return Promise.resolve(respond(204)); }));
    await api.saveDbConsole('t', 'w', 'SELECT 1', { keepalive: true });
    expect(inits[0].keepalive).toBe(true);
    expect(new Headers(inits[0].headers).get('ngrok-skip-browser-warning')).toBe('true');
    await api.saveDbConsole('t', 'w', 'x'.repeat(70 * 1024), { keepalive: true });
    expect(inits[1].keepalive).toBeUndefined();
    await api.saveDbConsole('t', 'w', 'SELECT 1');
    expect(inits[2].keepalive).toBeUndefined();
  });

  it('claimDbConsole POSTs the window id', async () => {
    stub(204);
    await api.claimDbConsole('t?1', 'w1');
    expect(calls[0]).toMatchObject({ url: '/api/databases/consoles/t%3F1/claim', method: 'POST' });
    expect(JSON.parse(calls[0].body!)).toEqual({ windowId: 'w1' });
  });

  it('fetchDbCell POSTs the cell request to the encoded data source', async () => {
    stub(200, { kind: 'text', value: 'long', bytes: 4 });
    const req = { schema: '..', table: 't/x', column: 'c', key: { id: 1, k: 'a', n: null } };
    expect(await api.fetchDbCell('ds/1', req)).toEqual({ kind: 'text', value: 'long', bytes: 4 });
    expect(calls[0]).toMatchObject({ url: '/api/databases/ds%2F1/cell', method: 'POST' });
    expect(JSON.parse(calls[0].body!)).toEqual(req);
  });
});

describe('databases renderer secret', () => {
  afterEach(() => { delete window.electronDbAuth; });

  function capture() {
    const seen: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      seen.push({ url, headers: new Headers(init?.headers) });
      return Promise.resolve(respond(200, {}));
    }));
    return seen;
  }

  it('sends X-Argus-Db-Secret on /api/databases requests only', async () => {
    window.electronDbAuth = { secret: 'S' };
    expect(dbSecret()).toBe('S');
    const seen = capture();
    await authFetch('/api/databases/x');
    await authFetch('/api/databases');
    await authFetch('/api/sessions');
    await authFetch('/api/databasesx');
    await api.getDbWorkspace();
    expect(seen[0].headers.get('X-Argus-Db-Secret')).toBe('S');
    expect(seen[1].headers.get('X-Argus-Db-Secret')).toBe('S');
    expect(seen[2].headers.get('X-Argus-Db-Secret')).toBeNull();
    expect(seen[3].headers.get('X-Argus-Db-Secret')).toBeNull();
    expect(seen[4].headers.get('X-Argus-Db-Secret')).toBe('S');
  });

  it('sends no secret header without the bridge', async () => {
    expect(dbSecret()).toBeUndefined();
    const seen = capture();
    await authFetch('/api/databases/x');
    expect(seen[0].headers.get('X-Argus-Db-Secret')).toBeNull();
  });

  it('keeps the header on a keepalive request (the console-text save)', async () => {
    window.electronDbAuth = { secret: 'S' };
    const seen = capture();
    await authFetch('/api/databases/consoles/t1', { method: 'PUT', keepalive: true, body: '{}' });
    expect(seen[0].headers.get('X-Argus-Db-Secret')).toBe('S');
  });
});

describe('databases grid changes api', () => {
  const req = {
    schema: 'app', table: 't1',
    changes: [{ op: 'delete' as const, key: { id: '1' } }],
    confirmed: true,
  };

  it('submitDbChanges POSTs the changeset to the encoded id and returns the answer', async () => {
    stub(200, { kind: 'applied', updated: 0, inserted: 0, deleted: 1 });
    expect(await api.submitDbChanges('ds/1', req)).toEqual({ kind: 'applied', updated: 0, inserted: 0, deleted: 1 });
    expect(calls[0]).toMatchObject({ url: '/api/databases/ds%2F1/changes', method: 'POST' });
    expect(JSON.parse(calls[0].body!)).toEqual(req);
  });

  it('a rolled-back changeset is an answer, not an error', async () => {
    stub(200, { kind: 'failed', change: 0, error: 'Duplicate entry' });
    expect(await api.submitDbChanges('ds', req)).toEqual({ kind: 'failed', change: 0, error: 'Duplicate entry' });
  });

  it('a non-200 rejects with an ApiError carrying the server message', async () => {
    stub(409, { error: 'A save is already running for this table.' });
    await expect(api.submitDbChanges('ds', req)).rejects.toMatchObject({
      name: 'ApiError', status: 409, message: 'A save is already running for this table.',
    });
  });
});
