import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource, DbResultEvent, DbTab, DbTxEvent, DbTxLost, DbTxState } from '@argus/shared';
import { createDbWiring, UNKNOWN_DATA_SOURCE } from './dbWiring.js';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import type { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import type { DbTxMarker, DbTxMarkerStore } from '../../persistence/DbTxMarkerStore.js';
import { DbHistoryService } from './DbHistoryService.js';
import type { DbConnectOptions, DbPool, DbRunOutcome, DbSession } from './drivers/types.js';
import { PassThrough, type Duplex } from 'node:stream';
import type { SshTunnel, SshTunnelConfig } from './ssh/SshTunnel.js';
import { SshTunnelError } from './ssh/errors.js';
import { TunnelManager } from './ssh/TunnelManager.js';
import { EXPORT_MESSAGES } from './export/ExportService.js';

const opts: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: null, tls: 'off', connectTimeoutMs: 1000 };

function harness(leftover: DbTxMarker[] = []) {
  let enabled = true;
  // dbtx.json: what a crash left behind, then every save.
  let markers: DbTxMarker[] = leftover;
  const markerSaves: DbTxMarker[][] = [];
  let emitted = 0;
  let closed = 0;
  let saved: DbTab[] = [];
  const sources = new Map<string, Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'>>([['ds1', { id: 'ds1', name: 'One', color: 'none', readOnly: false }]]);
  const liveWindows = new Set<string>(['main', 'w1']);
  const tx: DbTxEvent[] = [];
  const txLost: DbTxLost[] = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool: DbPool = { query: async (sql, params) => { queries.push({ sql, params }); return []; }, serverVersion: () => '8.0', close: async () => { closed++; } };
  const w = createDbWiring({
    isEnabled: () => enabled,
    emitChanged: () => { emitted++; },
    driver: { openPool: async () => pool, openSession: async () => { throw new Error('no sessions here'); } },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => sources.get(id),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    dataSources: () => [],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    emitTx: (e) => { tx.push(e); },
    emitTxLost: (e) => { txLost.push(e); },
    isLiveWindow: (id) => liveWindows.has(id),
    txMarkerStore: {
      load: () => markers,
      save: async (m: DbTxMarker[]) => { markers = m; markerSaves.push(m); },
    } as unknown as DbTxMarkerStore,
  });
  return {
    w,
    markers: () => markers,
    markerSaves,
    setEnabled: (v: boolean) => { enabled = v; },
    emitted: () => emitted,
    closed: () => closed,
    queries,
    sources,
    liveWindows,
    tx,
    txLost,
  };
}

test('tab and connection changes emit db:changed while the beta is on', async () => {
  const h = harness();
  await h.w.connections.acquire('ds1');
  assert.equal(h.emitted(), 1);
  await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  assert.equal(h.emitted(), 2);
  await h.w.connections.closeAll();
});

test('nothing is emitted while the beta is off', async () => {
  const h = harness();
  h.setEnabled(false);
  await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  await h.w.connections.acquire('ds1');
  await h.w.connections.closeAll();
  assert.equal(h.emitted(), 0);
});

test('turning the beta off closes every pool', async () => {
  const h = harness();
  await h.w.connections.acquire('ds1');
  h.w.applyBeta(); // still on: keeps the pool
  assert.equal(h.w.connections.state().length, 1);
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.deepEqual(h.w.connections.state(), []);
  assert.equal(h.closed(), 1);
});

test('notifyChanged emits db:changed only while the beta is on', () => {
  const h = harness();
  h.w.notifyChanged();
  assert.equal(h.emitted(), 1);
  h.setEnabled(false);
  h.w.notifyChanged();
  assert.equal(h.emitted(), 1);
});

test('console ownership changes emit db:changed, gated like the rest', async () => {
  const h = harness();
  h.w.consoleText.claim('t1', 'w1');
  assert.equal(h.emitted(), 1);
  assert.equal(h.w.consoleText.ownerOf('t1'), 'w1');
  h.setEnabled(false);
  h.w.consoleText.claim('t1', 'w2');
  assert.equal(h.emitted(), 1);
});

test('console kill goes over the metadata pool as KILL QUERY ?', async () => {
  const h = harness();
  // The wiring's kill is private to ConsoleService; reach it through the deps it was built with.
  const deps = (h.w.consoles as unknown as { deps: { kill: (id: string, t: number, mayOpen: boolean) => Promise<void> } }).deps;
  // A close path never opens the pool: with none open, the kill fails (the session is destroyed).
  await assert.rejects(deps.kill('ds1', 41, false));
  assert.deepEqual(h.w.connections.state(), []);
  await deps.kill('ds1', 42, true);
  assert.deepEqual(h.queries, [{ sql: 'KILL QUERY ?', params: [42] }]);
  await deps.kill('ds1', 43, false);
  assert.deepEqual(h.queries.at(-1), { sql: 'KILL QUERY ?', params: [43] });
  await h.w.connections.closeAll();
});

test('consoles describe table tabs with the same describe as changes (G1)', async () => {
  const h = harness();
  const consoleDeps = (h.w.consoles as unknown as { deps: { describe: unknown } }).deps;
  const changeDeps = (h.w.changes as unknown as { deps: { describe: unknown } }).deps;
  assert.equal(typeof consoleDeps.describe, 'function');
  assert.equal(consoleDeps.describe, changeDeps.describe);
  // It reads the metadata pool (the fake answers no rows: no such table).
  assert.equal(await (consoleDeps.describe as (id: string, s: string, t: string) => Promise<unknown>)('ds1', 's', 't'), null);
  assert.ok(h.queries.length > 0);
  await h.w.connections.closeAll();
});

test('wiring: turning the beta off closes every console', async () => {
  const h = harness();
  let closedConsoles = 0;
  h.w.consoles.closeAll = async () => { closedConsoles++; };
  await h.w.applyBeta();
  assert.equal(closedConsoles, 0, 'beta on keeps consoles');
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.equal(closedConsoles, 1);
});

/** A wiring whose console sessions hang until destroyed, closed or killed over the pool. */
function runningHarness() {
  let enabled = true;
  let poolsOpened = 0;
  const queries: string[] = [];
  const live = new Set<() => void>();
  let saved: DbTab[] = [];
  const session = (): DbSession => {
    let open = true;
    let abort: (() => void) | null = null;
    return {
      threadId: 7, canKill: true,
      serverVersion: () => '8.0',
      isOpen: () => open,
      probeTx: async () => ({ inTransaction: false, autocommit: true }),
      run: () => new Promise<DbRunOutcome>((_res, rej) => {
        abort = () => rej(Object.assign(new Error('Query execution was interrupted'), { errno: 1317 }));
        live.add(abort);
      }),
      close: async () => { open = false; abort?.(); },
      destroy: () => { open = false; abort?.(); },
    };
  };
  const pool = (): DbPool => ({
    query: async (sql) => { queries.push(sql); if (/^KILL/.test(sql)) for (const a of live) a(); return []; },
    serverVersion: () => '8.0',
    close: async () => {},
  });
  const w = createDbWiring({
    isEnabled: () => enabled,
    emitChanged: () => {},
    driver: { openPool: async () => { poolsOpened++; return pool(); }, openSession: async () => session() },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    dataSources: () => [],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });
  return { w, setEnabled: (v: boolean) => { enabled = v; }, poolsOpened: () => poolsOpened, queries };
}

async function startRun(h: ReturnType<typeof runningHarness>) {
  await h.w.connections.acquire('ds1');
  const opened = await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  assert.ok(opened.ok);
  const tab = opened.tab;
  const events: DbResultEvent[] = [];
  const ack = await h.w.consoles.run({ tabId: tab.id, windowId: 'w1', runId: 'r1', statements: ['SELECT SLEEP(30)'] }, { emit: (e) => events.push(e) });
  assert.deepEqual(ack, { ok: true });
  // Let the run reach the session.
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  return events;
}

const until = async (pred: () => boolean) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > 2000) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
};

for (const [name, close] of [
  ['Disconnect', (h: ReturnType<typeof runningHarness>) => Promise.all([h.w.connections.close('ds1'), h.w.consoles.closeForDataSource('ds1')])],
  ['beta off', (h: ReturnType<typeof runningHarness>) => { h.setEnabled(false); return h.w.applyBeta(); }],
  ['closeAll (quit)', (h: ReturnType<typeof runningHarness>) => Promise.all([h.w.connections.closeAll(), h.w.consoles.closeAll()])],
] as const) {
  test(`${name} during a running statement stops it without reopening the metadata pool`, async () => {
    const h = runningHarness();
    const events = await startRun(h);
    assert.equal(h.poolsOpened(), 1);
    await close(h);
    await until(() => events.some((e) => e.type === 'end'));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.w.connections.state(), [], 'the pool stays closed');
    assert.equal(h.poolsOpened(), 1, 'no pool was reopened for the KILL');
    assert.ok(events.some((e) => e.type === 'error' && e.message === 'Cancelled.'));
  });
}

test('a user cancel still sends KILL QUERY over the open metadata pool', async () => {
  const h = runningHarness();
  const events = await startRun(h);
  const tabId = h.w.tabs.list()[0].id;
  await h.w.consoles.cancel(tabId, 'r1');
  await until(() => events.some((e) => e.type === 'end'));
  assert.deepEqual(h.queries, ['KILL QUERY ?']);
  await h.w.connections.closeAll();
  await h.w.consoles.closeAll();
});

test('beta off stops consoles, exports and changes together, then closes the pools', async () => {
  const h = harness();
  const order: string[] = [];
  const step = (name: string, ms: number) => async () => {
    order.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name}:end`);
  };
  h.w.consoles.closeAll = step('consoles', 5);
  h.w.exports.closeAll = step('exports', 10);
  h.w.changes.closeAll = step('changes', 15);
  h.w.agent.closeAll = step('agent', 20);
  h.w.connections.closeAll = step('connections', 1);
  h.setEnabled(false);
  await h.w.applyBeta();
  // Exports, changesets and agent statements stop before the pools close, so their KILL can still run on an open pool (useIfOpen).
  const expected = [
    'consoles:start', 'exports:start', 'changes:start', 'agent:start',
    'consoles:end', 'exports:end', 'changes:end', 'agent:end', 'connections:start', 'connections:end',
  ];
  assert.deepEqual(order, expected);
  order.length = 0;
  await h.w.closeAll();
  assert.deepEqual(order, expected);
});

test('a failing close step does not stop the later ones', async () => {
  const h = harness();
  const order: string[] = [];
  h.w.consoles.closeAll = async () => { order.push('consoles'); throw new Error('boom'); };
  h.w.exports.closeAll = async () => { order.push('exports'); throw new Error('boom'); };
  h.w.changes.closeAll = async () => { order.push('changes'); throw new Error('boom'); };
  h.w.agent.closeAll = async () => { order.push('agent'); throw new Error('boom'); };
  h.w.connections.closeAll = async () => { order.push('connections'); };
  await h.w.closeAll();
  assert.deepEqual(order, ['consoles', 'exports', 'changes', 'agent', 'connections']);
});

test('quit: everything closes under one overall deadline, and the pools close even when a stop hangs', async () => {
  const h = harness();
  const order: string[] = [];
  h.w.consoles.closeAll = async () => { order.push('consoles'); };
  h.w.exports.closeAll = () => { order.push('exports'); return new Promise<void>(() => {}); }; // never settles
  h.w.connections.closeAll = async () => { order.push('connections'); };
  const t0 = Date.now();
  await h.w.quit(60);
  const took = Date.now() - t0;
  assert.ok(took >= 50 && took < 1000, `took ${took}ms`);
  assert.deepEqual(order, ['consoles', 'exports', 'connections']);

  const fast = harness();
  let pools = 0;
  fast.w.connections.closeAll = async () => { pools++; };
  const t1 = Date.now();
  await fast.w.quit(5000);
  assert.ok(Date.now() - t1 < 1000, 'quit does not wait out the deadline when everything closes');
  assert.equal(pools, 1);
});

test('a truncated-cell lookup with mayOpen false never opens a pool', async () => {
  const h = harness();
  type Deps = {
    describe: (id: string, schema: string, table: string, mayOpen: boolean) => Promise<unknown>;
    fetchCell: (id: string, req: unknown, detail: unknown, mayOpen: boolean) => Promise<unknown>;
  };
  const { describe, fetchCell } = (h.w.exports as unknown as { deps: Deps }).deps;
  const req = { schema: 's', table: 't', column: 'c', key: { id: 1 } };
  const detail = { schema: 's', name: 't', columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' };
  assert.equal(await describe('ds1', 's', 't', false), null);
  assert.equal(await fetchCell('ds1', req, detail, false), null);
  assert.equal(h.w.connections.state().length, 0, 'no pool opened');
  await fetchCell('ds1', req, detail, true).catch(() => {});
  assert.equal(h.w.connections.state().length, 1, 'an open-allowed lookup does open one');
  await h.w.connections.closeAll();
});

test("exports uses the wiring's driver", async () => {
  const sessionInits: unknown[] = [];
  let saved: DbTab[] = [];
  const statement = { dataSourceId: 'ds1', sql: 'SELECT 1', params: [] as unknown[] };
  const driver = {
    openPool: async (): Promise<DbPool> => ({ query: async () => [], serverVersion: () => '8.0', close: async () => {} }),
    openSession: async (_o: DbConnectOptions, init: unknown): Promise<DbSession> => {
      sessionInits.push(init);
      return {
        threadId: 1, canKill: true, serverVersion: () => '8.0', isOpen: () => true,
        probeTx: async () => ({ inTransaction: false, autocommit: true }),
        run: async (_sql, _params, sink) => { sink.columns([]); return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } }; },
        close: async () => {}, destroy: () => {},
      };
    },
  };
  const written: string[] = [];
  const renamed: Array<[string, string]> = [];
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    driver,
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    dataSources: () => [],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
    exportHost: () => ({ pickSavePath: async (o) => `/tmp/never-written/${o.defaultName}`, reveal: () => {} }),
    openWriter: (p) => ({
      begin: async () => { written.push(p); }, row: async () => {}, end: async () => {}, abort: async () => {}, changedCells: () => 0,
    }),
    renameExport: async (from, to) => { renamed.push([from, to]); },
  });
  w.consoles.statementOf = () => statement;
  const r = await w.exports.start('ds1', {
    options: { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true },
    scope: 'whole', name: 'r', source: { tabId: 't1', runId: 'r1', index: 0 },
  });
  assert.ok(!('canceled' in r));
  for (let i = 0; i < 50 && w.exports.status(r.id)?.state === 'running'; i++) await new Promise((res) => setTimeout(res, 2));
  assert.equal(w.exports.status(r.id)?.state, 'done');
  assert.deepEqual(sessionInits, [{ maxExecutionMs: 600000, readOnly: true }]);
  assert.equal(written.length, 1);
  assert.match(written[0], /^\/tmp\/never-written\/\.r\.csv\.argus-export-[0-9a-f]{16}$/);
  assert.deepEqual(renamed, [[written[0], '/tmp/never-written/r.csv']]);
});

test("changes uses the wiring's driver", async () => {
  const sessionInits: unknown[] = [];
  const runs: string[] = [];
  const driver = {
    // The metadata pool: describeTable's four queries (columns, indexes, foreign keys, engine).
    openPool: async (): Promise<DbPool> => ({
      query: async (sql: string) => {
        if (/COLUMNS/.test(sql)) return [{ name: 'id', type: 'int', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: '' }] as never[];
        if (/ENGINE/.test(sql)) return [{ engine: 'InnoDB' }] as never[];
        return [] as never[];
      },
      serverVersion: () => '8.0', close: async () => {},
    }),
    openSession: async (_o: DbConnectOptions, init: unknown): Promise<DbSession> => {
      sessionInits.push(init);
      return {
        threadId: 1, canKill: true, serverVersion: () => '8.0', isOpen: () => true,
        probeTx: async () => ({ inTransaction: false, autocommit: true }),
        run: async (sql) => { runs.push(sql); return { kind: 'ok', affectedRows: 1, info: '', tx: { inTransaction: false, autocommit: true } }; },
        close: async () => {}, destroy: () => {},
      };
    },
  };
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    driver,
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => [], save: async () => {} } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    dataSources: () => [],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });
  const r = await w.changes.submit('ds1', { schema: 's', table: 't', changes: [{ op: 'delete', key: { id: 1 } }] });
  assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 0, inserted: 0, deleted: 1 } });
  assert.deepEqual(sessionInits, [{ maxExecutionMs: 60000, readOnly: false }]);
  assert.deepEqual(runs.slice(2), ['START TRANSACTION', 'DELETE FROM `s`.`t` WHERE `id` = ?', 'COMMIT']);
  await w.connections.closeAll();
});

test('beta off during a submit sends KILL QUERY over the open pool, never reopens it, and destroys the session', async () => {
  const h = runningHarness();
  await h.w.connections.acquire('ds1');
  // describe is answered by the fake pool's empty rows: no table → stub it with a real detail.
  (h.w.changes as unknown as { deps: { describe: unknown } }).deps.describe = async () => ({
    columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: false }],
    indexes: [], foreignKeys: [], engine: 'InnoDB',
  });
  const pending = h.w.changes.submit('ds1', { schema: 's', table: 't', changes: [{ op: 'delete', key: { id: 1 } }] });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  h.setEnabled(false);
  await h.w.applyBeta();
  const r = await pending;
  assert.equal(r.status, 200);
  assert.deepEqual(r.status === 200 && r.body, { kind: 'failed', change: null, error: 'The connection was closed, so nothing was saved.' });
  assert.deepEqual(h.queries, ['KILL QUERY ?']);
  assert.equal(h.poolsOpened(), 1, 'no pool was reopened');
  assert.deepEqual(h.w.connections.state(), []);
});

// ---- SSH tunnel wiring (Plan 5 Task 6, rulings G1 and G5) ----

const FP = 'SHA256:bYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';
/** The resolved options of an SSH data source: `host` is the real DB host, `ssh` the bastion. */
/** The SSH source as saved, open to agents (Plan 6). */
const AGENT_DS: DataSource = {
  id: 'ds1', name: 'One', engine: 'mysql', host: 'db.internal', port: 3306, user: 'u', color: 'none', readOnly: false,
  agentAccess: 'readwrite', ssh: { host: 'bastion', port: 22, user: 'ec2-user', keyPath: '/k', hostKeyFingerprint: FP },
};
const sshOpts = (): DbConnectOptions => ({
  host: 'db.internal', port: 3306, user: 'u', password: null, tls: 'off', connectTimeoutMs: 1000,
  ssh: {
    dataSourceId: 'ds1', shareKey: 'ds1|bastion', host: 'bastion', port: 22, user: 'ec2-user',
    hostKeyFingerprint: FP, loadKey: async () => 'PRIVATE', passphrase: null,
  },
});

/** A fake `openTunnel`: records what each tunnel streams to, and hands the test its `onLost`. */
function fakeTunnels() {
  const made: Array<{ cfg: SshTunnelConfig; streams: Array<[string, number]>; closes: number; lose: () => void }> = [];
  const openTunnel = (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void): SshTunnel => {
    const t = { cfg, streams: [] as Array<[string, number]>, closes: 0, lose: () => onLost(new SshTunnelError('SSH_LOST', 'lost')) };
    made.push(t);
    return {
      connect: async () => ({ reachedMs: 1, authMs: 2 }),
      stream: (h: string, p: number): Duplex => { t.streams.push([h, p]); return new PassThrough(); },
      close: async () => { t.closes++; },
    } as unknown as SshTunnel;
  };
  return { openTunnel, made };
}

/**
 * A wiring over a recording base driver and fake tunnels, `resolve` giving an SSH target. The base
 * opens the stream it is handed (as mysql2 would), so each call shows where its bytes went.
 */
function tunneledHarness(o: { hangSessions?: boolean } = {}) {
  let emitted = 0;
  let saved: DbTab[] = [];
  const base: Array<{ fn: 'openPool' | 'openSession'; opts: DbConnectOptions }> = [];
  const killed: string[] = [];
  const hung = new Set<() => void>();
  const record = (fn: 'openPool' | 'openSession', opts: DbConnectOptions) => {
    base.push({ fn, opts });
    if (opts.ssh && typeof opts.stream !== 'function') throw new Error('ssh without stream reached the base driver');
    opts.stream?.();
  };
  const pool = (): DbPool => ({
    query: async <T>(sql: string) => {
      if (/^KILL/.test(sql)) { killed.push(sql); for (const a of hung) a(); }
      if (/COLUMNS/.test(sql)) return [{ name: 'id', type: 'int', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: '' }] as T[];
      if (/ENGINE/.test(sql)) return [{ engine: 'InnoDB' }] as T[];
      return [] as T[];
    },
    serverVersion: () => '8.0', close: async () => {},
  });
  const session = (): DbSession => {
    let open = true;
    return {
      threadId: 5, canKill: true, serverVersion: () => '8.0', isOpen: () => open,
      probeTx: async () => ({ inTransaction: false, autocommit: true }),
      run: async (sql, _params, sink) => {
        if (o.hangSessions) {
          sink.columns([]);
          return new Promise<DbRunOutcome>((_res, rej) => { hung.add(() => rej(new Error('interrupted'))); });
        }
        if (/^SELECT/.test(sql)) {
          sink.columns([{ name: 'n', type: 'LONG', schema: 's', table: 't', tableAlias: 't', orgName: 'n', primaryKey: false, numeric: true }]);
          await sink.row([1]);
          return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
        }
        return { kind: 'ok', affectedRows: 1, info: '', tx: { inTransaction: false, autocommit: true } };
      },
      close: async () => { open = false; for (const a of hung) a(); },
      destroy: () => { open = false; for (const a of hung) a(); },
    };
  };
  const tunnels = fakeTunnels();
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => { emitted++; },
    driver: {
      openPool: async (opts) => { record('openPool', opts); return pool(); },
      openSession: async (opts) => { record('openSession', opts); return session(); },
    },
    openTunnel: tunnels.openTunnel,
    resolve: (id) => (id === 'ds1' ? sshOpts() : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    dataSources: () => [AGENT_DS],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
    exportHost: () => ({ pickSavePath: async (p) => `/tmp/never-written/${p.defaultName}`, reveal: () => {} }),
    openWriter: () => ({ begin: async () => {}, row: async () => {}, end: async () => {}, abort: async () => {}, changedCells: () => 0 }),
    renameExport: async () => {},
  });
  return { w, base, killed, tunnels, emitted: () => emitted };
}

type Tunneled = ReturnType<typeof tunneledHarness>;

const startWholeExport = async (w: Tunneled['w']) => {
  w.consoles.statementOf = () => ({ dataSourceId: 'ds1', sql: 'SELECT n FROM s.t', params: [] });
  const r = await w.exports.start('ds1', {
    options: { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true },
    scope: 'whole', name: 'r', source: { tabId: 't1', runId: 'r1', index: 0 },
  });
  assert.ok(!('canceled' in r));
  return r.id;
};

/**
 * Ruling G1: every database service gets the one tunnel-wrapped driver. One row per service, with
 * how to make it open a connection. Plan 6 adds a row for `agent`.
 */
const TUNNELED_SERVICES: Array<[string, (h: Tunneled) => Promise<void>]> = [
  ['connections', async ({ w }) => { await w.connections.acquire('ds1'); }],
  ['consoles', async ({ w }) => {
    const opened = await w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
    assert.ok(opened.ok);
    const events: DbResultEvent[] = [];
    const ack = await w.consoles.run({ tabId: opened.tab.id, windowId: 'w1', runId: 'r1', statements: ['SELECT 1'] }, { emit: (e) => events.push(e) });
    assert.deepEqual(ack, { ok: true });
    await until(() => events.some((e) => e.type === 'end'));
  }],
  ['exports', async ({ w }) => {
    const id = await startWholeExport(w);
    await until(() => w.exports.status(id)?.state !== 'running');
    assert.equal(w.exports.status(id)?.state, 'done');
  }],
  ['changes', async ({ w }) => {
    const r = await w.changes.submit('ds1', { schema: 's', table: 't', changes: [{ op: 'delete', key: { id: 1 } }] });
    assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 0, inserted: 0, deleted: 1 } });
  }],
  ['agent', async ({ w }) => {
    const r = await w.agent.query({ sessionId: 's1', name: 'S' }, 'ds1', 'SELECT n FROM s.t');
    assert.equal(r.kind, 'rows');
  }],
  ['console kill', async ({ w, killed }) => {
    const deps = (w.consoles as unknown as { deps: { kill: (id: string, t: number, mayOpen: boolean) => Promise<void> } }).deps;
    await deps.kill('ds1', 42, true);
    assert.deepEqual(killed, ['KILL QUERY ?']);
  }],
];

for (const [service, drive] of TUNNELED_SERVICES) {
  test(`each service is tunneled: ${service}`, async () => {
    const h = tunneledHarness();
    await drive(h);
    assert.ok(h.base.length > 0, 'it reached the base driver');
    for (const { fn, opts } of h.base) {
      assert.equal(typeof opts.stream, 'function', `${fn} got a stream`);
      assert.equal(opts.host, 'db.internal', `${fn} keeps the real DB host`);
    }
    assert.equal(h.tunnels.made.length, 1, 'one shared tunnel');
    assert.equal(h.tunnels.made[0].cfg.host, 'bastion');
    assert.deepEqual([...new Set(h.tunnels.made[0].streams.map((s) => s.join(':')))], ['db.internal:3306']);
    await h.w.closeAll();
  });
}

test('beta off closes everything, tunnels last (G5)', async () => {
  const h = tunneledHarness();
  const order: string[] = [];
  const step = (name: string, ms: number) => async () => {
    order.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name}:end`);
  };
  h.w.consoles.closeAll = step('consoles', 5);
  h.w.exports.closeAll = step('exports', 10);
  h.w.changes.closeAll = step('changes', 15);
  h.w.agent.closeAll = step('agent', 20);
  h.w.connections.closeAll = step('connections', 1);
  h.w.tunnels.closeAll = step('tunnels', 1);
  await h.w.closeAll();
  assert.deepEqual(order, [
    'consoles:start', 'exports:start', 'changes:start', 'agent:start', 'consoles:end', 'exports:end', 'changes:end', 'agent:end',
    'connections:start', 'connections:end', 'tunnels:start', 'tunnels:end',
  ]);
  order.length = 0;
  await h.w.quit(5000);
  assert.deepEqual(order.slice(-2), ['tunnels:start', 'tunnels:end'], 'quit closes the tunnels last too');
});

test('quit closes the tunnels after the pools even when a stop hangs past the deadline', async () => {
  const h = tunneledHarness();
  const order: string[] = [];
  h.w.exports.closeAll = () => new Promise<void>(() => {});
  h.w.connections.closeAll = async () => { order.push('connections'); };
  h.w.tunnels.closeAll = async () => { order.push('tunnels'); };
  await h.w.quit(30);
  await until(() => order.length === 2);
  assert.deepEqual(order, ['connections', 'tunnels']);
});

test("onLost closes that source's pool, sessions, exports, changesets and agent statements and emits db:changed", async () => {
  const h = tunneledHarness({ hangSessions: true });
  await h.w.connections.acquire('ds1');
  const exportId = await startWholeExport(h.w);
  await until(() => h.base.some((b) => b.fn === 'openSession'));
  const calls: string[] = [];
  const spy = <K extends string>(name: string, obj: Record<K, (id: string) => Promise<void>>, key: K) => {
    const orig = obj[key].bind(obj);
    obj[key] = async (id: string) => { calls.push(`${name}:${id}`); await orig(id); };
  };
  spy('consoles', h.w.consoles as unknown as Record<'closeForDataSource', (id: string) => Promise<void>>, 'closeForDataSource');
  spy('exports', h.w.exports as unknown as Record<'closeForDataSource', (id: string) => Promise<void>>, 'closeForDataSource');
  spy('changes', h.w.changes as unknown as Record<'closeForDataSource', (id: string) => Promise<void>>, 'closeForDataSource');
  spy('agent', h.w.agent as unknown as Record<'closeForDataSource', (id: string) => Promise<void>>, 'closeForDataSource');
  spy('connections', h.w.connections as unknown as Record<'close', (id: string) => Promise<void>>, 'close');
  const detach = h.w.tunnels.detach.bind(h.w.tunnels);
  h.w.tunnels.detach = (id: string) => {
    calls.push(`detach:${id}`);
    const d = detach(id);
    return { close: async () => { calls.push(`tunnels:${id}`); await d.close(); } };
  };
  const before = h.emitted();
  h.tunnels.made[0].lose();
  await until(() => h.emitted() > before);
  // Detached first (a use() meanwhile dials afresh), stops together, then the pool, the tunnels last.
  assert.equal(calls[0], 'detach:ds1');
  assert.deepEqual([...calls.slice(1, 5)].sort(), ['agent:ds1', 'changes:ds1', 'consoles:ds1', 'exports:ds1']);
  assert.deepEqual(calls.slice(5), ['connections:ds1', 'tunnels:ds1']);
  assert.deepEqual(h.w.connections.state(), []);
  await until(() => h.w.exports.status(exportId)?.state !== 'running');
  assert.equal(h.w.exports.status(exportId)?.state, 'error');
  assert.equal(h.w.exports.status(exportId)?.error, EXPORT_MESSAGES.closed);
  await h.w.closeAll();
});

test('the wiring owns the TunnelManager and returns it', () => {
  const h = tunneledHarness();
  assert.ok(h.w.tunnels instanceof TunnelManager);
});

test('the wiring builds the statement history over the given store', async () => {
  let saved: unknown[] = [];
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    driver: { openPool: async () => { throw new Error('no pools'); }, openSession: async () => { throw new Error('no sessions'); } },
    resolve: () => null,
    dataSource: () => undefined,
    tabStore: { load: async () => [], save: async () => {} } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => saved, save: async (e: unknown[]) => { saved = e; } } as unknown as DbHistoryStore,
    dataSources: () => [],
    requestWrite: () => undefined,
    onAgentWrite: () => {},
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });
  assert.ok(w.history instanceof DbHistoryService);
  await w.history.append({ dataSourceId: 'ds1', source: 'agent', sessionId: 's', sessionName: 'S', sql: 'SELECT 1', kind: 'read', outcome: 'ok' });
  assert.equal(saved.length, 1);
});

test('beta off stops a running agent statement over the open pool, before the tunnels close (G5)', async () => {
  const h = tunneledHarness({ hangSessions: true });
  await h.w.connections.acquire('ds1');
  const running = h.w.agent.query({ sessionId: 's1', name: 'S' }, 'ds1', 'SELECT SLEEP(30)');
  await until(() => h.base.some((b) => b.fn === 'openSession'));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const order: string[] = [];
  const closeTunnels = h.w.tunnels.closeAll.bind(h.w.tunnels);
  h.w.tunnels.closeAll = async () => { order.push('tunnels'); await closeTunnels(); };
  running.catch(() => order.push('agent'));
  await h.w.closeAll();
  await assert.rejects(running, (e: unknown) => (e as Error).message === 'Cancelled.');
  assert.deepEqual(order, ['agent', 'tunnels']);
  assert.deepEqual(h.killed, ['KILL QUERY ?'], 'KILL QUERY went over the still-open pool');
  assert.equal(h.base.filter((b) => b.fn === 'openPool').length, 1, 'no pool reopened for it');
});

test('the agent service writes through the wiring: activity and the approval hook', async () => {
  const activity: unknown[] = [];
  const gateCalls: unknown[] = [];
  let open = true;
  const session: DbSession = {
    threadId: 1, canKill: true, serverVersion: () => '8.0', isOpen: () => open,
    probeTx: async () => ({ inTransaction: false, autocommit: true }),
    run: async () => ({ kind: 'ok', affectedRows: 2, info: '', tx: { inTransaction: false, autocommit: true } }),
    close: async () => { open = false; }, destroy: () => { open = false; },
  };
  const prodDs: DataSource = { id: 'p1', name: 'Prod', engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'prod', readOnly: false, agentAccess: 'readwrite' };
  const w = createDbWiring({
    isEnabled: () => true,
    emitChanged: () => {},
    driver: { openPool: async () => { throw new Error('no pools'); }, openSession: async () => session },
    resolve: (id) => (id === 'p1' ? opts : null),
    dataSource: () => undefined,
    dataSources: () => [prodDs],
    requestWrite: () => async (req) => { gateCalls.push(req); return { ok: true }; },
    onAgentWrite: (a) => { activity.push(a); },
    tabStore: { load: async () => [], save: async () => {} } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
    historyStore: { load: async () => [], save: async () => {} } as unknown as DbHistoryStore,
    emitTx: () => {},
    emitTxLost: () => {},
    isLiveWindow: () => true,
    txMarkerStore: { load: () => [], save: async () => {} } as unknown as DbTxMarkerStore,
  });
  const r = await w.agent.execute({ sessionId: 's1', name: 'S' }, 'p1', 'DELETE FROM t');
  assert.equal(r.kind, 'ok');
  assert.equal(gateCalls.length, 1);
  assert.deepEqual(activity, [{ dataSourceName: 'Prod', sessionName: 'S', affectedRows: 2 }]);
  assert.deepEqual(w.history.list('p1').map((e) => e.outcome), ['ok']);
});

// ---- transactions: db:tx / db:tx-lost ----

type TxDeps = { onTxState: (tabId: string, state: DbTxState) => void; onTxLost: (tabId: string, dataSourceId: string, opts?: { duringCommit?: boolean }) => void };
/** The callbacks the wiring handed ConsoleService (what its retire / readTx call). */
const txDeps = (h: ReturnType<typeof harness>) => (h.w.consoles as unknown as { deps: TxDeps }).deps;
const OPEN: DbTxState = { open: true, since: 1000, manual: false, seq: 1 };
const CLOSED: DbTxState = { open: false, since: null, manual: false, seq: 2 };

async function consoleTab(h: ReturnType<typeof harness>): Promise<string> {
  const opened = await h.w.tabs.open({ dataSourceId: 'ds1', kind: 'console' }, true);
  assert.ok(opened.ok);
  return opened.tab.id;
}

test('wiring: a transaction state change emits db:tx; a loss emits db:tx-lost with the source name and the owner', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  txDeps(h).onTxState(tabId, OPEN);
  assert.deepEqual(h.tx, [{ tabId, state: OPEN }]);
  txDeps(h).onTxState(tabId, CLOSED);
  txDeps(h).onTxLost(tabId, 'ds1');
  assert.deepEqual(h.tx.at(-1), { tabId, state: CLOSED });
  assert.deepEqual(h.txLost, [{ tabId, dataSourceName: 'One', windowId: 'w1' }]);
});

test('wiring: the live name and owner win over the snapshot taken when the transaction opened', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  txDeps(h).onTxState(tabId, OPEN);
  h.sources.get('ds1')!.name = 'Renamed';
  h.liveWindows.add('w2');
  h.w.consoleText.claim(tabId, 'w2');
  txDeps(h).onTxLost(tabId, 'ds1');
  assert.deepEqual(h.txLost, [{ tabId, dataSourceName: 'Renamed', windowId: 'w2' }]);
});

test('wiring: after a delete the loss still names the source and its window, from the snapshot (F9)', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  txDeps(h).onTxState(tabId, OPEN);
  // The delete route removes the source first; the tab close drops the owner in parallel.
  h.sources.delete('ds1');
  await h.w.consoleText.remove(tabId);
  assert.equal(h.w.consoleText.ownerOf(tabId), undefined);
  txDeps(h).onTxState(tabId, CLOSED);
  txDeps(h).onTxLost(tabId, 'ds1');
  assert.deepEqual(h.txLost, [{ tabId, dataSourceName: 'One', windowId: 'w1' }]);
});

test('wiring: an owner that is not a live window, or no owner, reports windowId null (F10)', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  txDeps(h).onTxState(tabId, OPEN);
  txDeps(h).onTxLost(tabId, 'ds1');
  h.w.consoleText.claim(tabId, 'w-closed');
  txDeps(h).onTxState(tabId, OPEN);
  txDeps(h).onTxLost(tabId, 'ds1');
  assert.deepEqual(h.txLost, [
    { tabId, dataSourceName: 'One', windowId: null },
    { tabId, dataSourceName: 'One', windowId: null },
  ]);
});

test('wiring: with the beta off nothing is emitted for transactions', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  h.setEnabled(false);
  txDeps(h).onTxState(tabId, OPEN);
  txDeps(h).onTxLost(tabId, 'ds1');
  assert.deepEqual(h.tx, []);
  assert.deepEqual(h.txLost, []);
});

test('wiring: quit and beta off close the consoles quietly (no lost toast)', async () => {
  const h = harness();
  const calls: unknown[] = [];
  h.w.consoles.closeAll = async (o) => { calls.push(o); };
  await h.w.quit();
  assert.deepEqual(calls, [{ quiet: true }]);
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.deepEqual(calls, [{ quiet: true }, { quiet: true }]);
});

// ---- open transactions for the quit / window-close dialogs (Task 13) ----

test('wiring: openTransactions names each open transaction and its owner; no owner or a closed window → null (F10)', async () => {
  const h = harness();
  h.sources.set('ds2', { id: 'ds2', name: 'Two', color: 'none', readOnly: false });
  const owned = await consoleTab(h);
  const unowned = await consoleTab(h);
  const gone = await consoleTab(h);
  h.w.consoleText.claim(owned, 'w1');
  h.w.consoleText.claim(gone, 'w-closed');
  h.w.consoles.openTransactions = () => [
    { tabId: owned, dataSourceId: 'ds1', since: 1 },
    { tabId: unowned, dataSourceId: 'ds2', since: 2 },
    { tabId: gone, dataSourceId: 'ds1', since: 3 },
  ];
  assert.deepEqual(h.w.openTransactions(), [
    { dataSourceName: 'One', windowId: 'w1' },
    { dataSourceName: 'Two', windowId: null },
    { dataSourceName: 'One', windowId: null },
  ]);
});

test('wiring: openTransactions falls back to the name and owner taken when the transaction opened (F9)', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  txDeps(h).onTxState(tabId, OPEN);
  h.sources.delete('ds1');
  await h.w.consoleText.remove(tabId);
  h.w.consoles.openTransactions = () => [{ tabId, dataSourceId: 'ds1', since: 1 }];
  assert.deepEqual(h.w.openTransactions(), [{ dataSourceName: 'One', windowId: 'w1' }]);
});

test('wiring: openTransactions is empty while the beta is off (F16)', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoles.openTransactions = () => [{ tabId, dataSourceId: 'ds1', since: 1 }];
  assert.equal(h.w.openTransactions().length, 1);
  h.setEnabled(false);
  assert.deepEqual(h.w.openTransactions(), []);
});

test('wiring: openTransactions keeps a transaction it cannot name, under a placeholder, so quit still warns', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoles.openTransactions = () => [{ tabId, dataSourceId: 'gone', since: 1 }];
  assert.deepEqual(h.w.openTransactions(), [{ dataSourceName: UNKNOWN_DATA_SOURCE, windowId: null }]);
  assert.equal(UNKNOWN_DATA_SOURCE, 'a data source');
});

// ---- crash markers: dbtx.json (Task 14) ----

/** Lets the wiring's chained marker writes land. */
const settle = () => new Promise<void>((r) => setImmediate(r));

test('wiring: an open transaction writes a marker; its commit removes it', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  assert.deepEqual(h.markers(), [{ tabId, dataSourceName: 'One', since: 1000 }]);
  // Another open state of the same transaction (a mode change) writes nothing new.
  const saves = h.markerSaves.length;
  txDeps(h).onTxState(tabId, { ...OPEN, manual: true, seq: 2 });
  await settle();
  assert.equal(h.markerSaves.length, saves);
  txDeps(h).onTxState(tabId, { ...CLOSED, seq: 3 });
  await settle();
  assert.deepEqual(h.markers(), []);
});

test('wiring: a lost transaction removes its marker', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  txDeps(h).onTxLost(tabId, 'ds1');
  await settle();
  assert.deepEqual(h.markers(), []);
  assert.equal(h.txLost.length, 1);
});

test('wiring: a marker for a source it cannot name keeps the placeholder', async () => {
  const h = harness();
  h.sources.delete('ds1');
  const tabId = 'orphan-tab';
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  assert.deepEqual(h.markers(), [{ tabId, dataSourceName: UNKNOWN_DATA_SOURCE, since: 1000 }]);
});

test('wiring: quit and beta off clear the markers, even when the consoles never report their close', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoles.closeAll = async () => {};
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  await h.w.quit();
  assert.deepEqual(h.markers(), []);
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  assert.equal(h.markers().length, 1);
  h.setEnabled(false);
  await h.w.applyBeta();
  assert.deepEqual(h.markers(), []);
});

test('wiring: markers left by a crash come back once from takeLostAtStartup, and the file is cleared', async () => {
  const h = harness([
    { tabId: 't1', dataSourceName: 'Shop', since: 1 },
    { tabId: 't2', dataSourceName: 'Prod', since: 2 },
  ]);
  await settle();
  assert.deepEqual(h.markers(), []);
  assert.deepEqual(h.w.takeLostAtStartup(), ['Shop', 'Prod']);
  assert.deepEqual(h.w.takeLostAtStartup(), []);
});

test('wiring: a clean start writes nothing and has nothing lost', async () => {
  const h = harness();
  await settle();
  assert.deepEqual(h.markerSaves, []);
  assert.deepEqual(h.w.takeLostAtStartup(), []);
});

test('wiring: a transaction restarted while open (BEGIN, AND CHAIN) moves its marker to the new since', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  txDeps(h).onTxState(tabId, OPEN);
  await settle();
  txDeps(h).onTxState(tabId, { ...OPEN, since: 5000, seq: 2 });
  await settle();
  assert.deepEqual(h.markers(), [{ tabId, dataSourceName: 'One', since: 5000 }]);
});

test('wiring: a loss during a Commit carries duringCommit to db:tx-lost', async () => {
  const h = harness();
  const tabId = await consoleTab(h);
  h.w.consoleText.claim(tabId, 'w1');
  txDeps(h).onTxState(tabId, OPEN);
  txDeps(h).onTxLost(tabId, 'ds1', { duringCommit: true });
  assert.deepEqual(h.txLost, [{ tabId, dataSourceName: 'One', windowId: 'w1', duringCommit: true }]);
});
