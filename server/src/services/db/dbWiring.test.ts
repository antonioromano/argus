import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbResultEvent, DbTab } from '@argus/shared';
import { createDbWiring } from './dbWiring.js';
import type { DbTabStore } from '../../persistence/DbTabStore.js';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import type { DbConnectOptions, DbPool, DbRunOutcome, DbSession } from './drivers/types.js';

const opts: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: null, tls: 'off', connectTimeoutMs: 1000 };

function harness() {
  let enabled = true;
  let emitted = 0;
  let closed = 0;
  let saved: DbTab[] = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool: DbPool = { query: async (sql, params) => { queries.push({ sql, params }); return []; }, serverVersion: () => '8.0', close: async () => { closed++; } };
  const w = createDbWiring({
    isEnabled: () => enabled,
    emitChanged: () => { emitted++; },
    driver: { openPool: async () => pool, openSession: async () => { throw new Error('no sessions here'); } },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'One', color: 'none', readOnly: false } : undefined),
    tabStore: { load: async () => saved, save: async (t: DbTab[]) => { saved = t; } } as unknown as DbTabStore,
    consoleStore: { load: async () => ({}), save: async () => {} } as unknown as DbConsoleStore,
  });
  return {
    w,
    setEnabled: (v: boolean) => { enabled = v; },
    emitted: () => emitted,
    closed: () => closed,
    queries,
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
  h.w.connections.closeAll = step('connections', 1);
  h.setEnabled(false);
  await h.w.applyBeta();
  // Exports and changesets stop before the pools close, so their KILL can still run on an open pool (useIfOpen).
  const expected = ['consoles:start', 'exports:start', 'changes:start', 'consoles:end', 'exports:end', 'changes:end', 'connections:start', 'connections:end'];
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
  h.w.connections.closeAll = async () => { order.push('connections'); };
  await h.w.closeAll();
  assert.deepEqual(order, ['consoles', 'exports', 'changes', 'connections']);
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
        run: async (_sql, _params, sink) => { sink.columns([]); return { kind: 'rows', stopped: false }; },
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
        run: async (sql) => { runs.push(sql); return { kind: 'ok', affectedRows: 1, info: '' }; },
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
