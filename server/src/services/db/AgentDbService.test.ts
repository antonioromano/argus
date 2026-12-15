import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource, DbAgentActivity, DbHistoryEntry, DbWriteApprovalRequest, DbWriteDecision } from '@argus/shared';
import { AGENT_MESSAGES, AgentDbError, AgentDbService, NOT_RUN_REASONS, type AgentCaller, type AgentDbDeps } from './AgentDbService.js';
import { DbConnectError } from './ConnectionManager.js';
import { SshTunnelError, sshCopy } from './ssh/errors.js';
import type { DbConnectOptions, DbPool, DbRowSink, DbRunOutcome, DbSession, DbSessionInit } from './drivers/types.js';

const col = (name: string) => ({ name, type: 'LONG', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: true });

const source = (over: Partial<DataSource> = {}): DataSource => ({
  id: 'ds1', name: 'Dev', engine: 'mysql', host: 'db.local', port: 3306, user: 'app', color: 'none',
  readOnly: false, agentAccess: 'readwrite', ...over,
});

type Behavior = (sql: string, params: unknown[], sink: DbRowSink, kill: (threadId: number) => Promise<void>, s: FakeSession) => Promise<DbRunOutcome>;

interface FakeSession extends DbSession {
  closed: boolean;
  destroyed: boolean;
  calls: Array<{ sql: string; params: unknown[] }>;
  /** Rejects a hung run (as a KILL QUERY or a dropped socket would). */
  interrupt: () => void;
}

function fakeSession(behavior: Behavior, o: { canKill?: boolean } = {}): FakeSession {
  let hang: (() => void) | null = null;
  const s: FakeSession = {
    threadId: 9, canKill: o.canKill ?? true, closed: false, destroyed: false, calls: [],
    serverVersion: () => '8.0',
    isOpen: () => !s.closed && !s.destroyed,
    probeTx: async () => ({ inTransaction: false, autocommit: true }),
    run: (sql, params, sink, kill) => {
      s.calls.push({ sql, params });
      return behavior(sql, params, sink, kill, s);
    },
    close: async () => { s.closed = true; s.interrupt(); },
    destroy: () => { s.destroyed = true; s.interrupt(); },
    interrupt: () => { const h = hang; hang = null; h?.(); },
  };
  (s as unknown as { setHang: (h: () => void) => void }).setHang = (h) => { hang = h; };
  return s;
}

/** A run that hangs until the session is killed, closed or destroyed. */
const hangs: Behavior = (_sql, _p, sink, _k, s) => {
  sink.columns([col('n')]);
  return new Promise((_res, rej) => {
    (s as unknown as { setHang: (h: () => void) => void }).setHang(() => rej(Object.assign(new Error('Query execution was interrupted'), { errno: 1317 })));
  });
};
const rows = (n: number): Behavior => async (_sql, _p, sink) => {
  sink.columns([col('n')]);
  for (let i = 0; i < n; i++) if (!(await sink.row([i]))) return { kind: 'rows', stopped: true, tx: null };
  return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } };
};
const ok = (affectedRows: number): Behavior => async () => ({ kind: 'ok', affectedRows, info: '', tx: { inTransaction: false, autocommit: true } });

const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const until = async (pred: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 2));
  }
};

type Gate = (req: DbWriteApprovalRequest, signal?: AbortSignal) => Promise<DbWriteDecision>;

function harness(o: {
  sources?: DataSource[];
  behavior?: Behavior;
  canKill?: boolean;
  password?: string | null;
  gate?: Gate | undefined;
  timeoutMs?: number;
  killTimeoutMs?: number;
  enabled?: boolean;
} = {}) {
  const state = {
    enabled: o.enabled ?? true,
    sources: o.sources ?? [source()],
    behavior: o.behavior ?? rows(1),
    gate: ('gate' in o ? o.gate : undefined) as Gate | undefined,
    resolveThrows: false,
    openError: null as unknown,
    historyFails: false,
    /** While set, openSession waits for it (after counting the call in `opening`). */
    openHold: null as Promise<void> | null,
    opening: 0,
  };
  const opened: Array<{ opts: DbConnectOptions; init: DbSessionInit; session: FakeSession }> = [];
  const killed: Array<[string, number, boolean]> = [];
  let killImpl: (id: string, threadId: number, mayOpen: boolean) => Promise<void> = async (id, t, m) => {
    killed.push([id, t, m]);
    for (const x of opened) x.session.interrupt();
  };
  const history: Array<Omit<DbHistoryEntry, 'id' | 'at'>> = [];
  const activity: DbAgentActivity[] = [];
  const gateCalls: Array<{ req: DbWriteApprovalRequest; signal?: AbortSignal }> = [];
  const used: string[] = [];
  const introCalls: unknown[][] = [];
  const pool = { serverVersion: () => '8.0' } as unknown as DbPool;
  let useImpl: <T>(id: string, fn: (pool: DbPool) => Promise<T>) => Promise<T> = async (id, fn) => { used.push(id); return fn(pool); };
  let introHold: Promise<void> | null = null;
  const deps: AgentDbDeps = {
    isEnabled: () => state.enabled,
    dataSources: () => state.sources,
    resolve: (id) => {
      if (state.resolveThrows) throw new Error('keychain locked');
      const ds = state.sources.find((s) => s.id === id);
      return ds ? { host: ds.host, port: ds.port, user: ds.user, password: o.password ?? null, database: ds.database, tls: 'off', connectTimeoutMs: 1000 } : null;
    },
    driver: {
      openSession: async (opts, init) => {
        state.opening++;
        if (state.openHold) await state.openHold;
        if (state.openError) throw state.openError;
        const session = fakeSession((...a) => state.behavior(...a), { canKill: o.canKill });
        opened.push({ opts, init, session });
        return session;
      },
    },
    connections: { use: (id, fn) => useImpl(id, fn) },
    kill: (id, t, m) => killImpl(id, t, m),
    history: {
      append: async (e) => {
        if (state.historyFails) throw new Error('disk full');
        history.push(e);
      },
    },
    requestWrite: () => (state.gate ? (req, signal) => { gateCalls.push({ req, signal }); return state.gate!(req, signal); } : undefined),
    onWrite: (a) => { activity.push(a); },
    introspect: {
      listSchemas: async (_p, offset) => { introCalls.push(['listSchemas', offset]); if (introHold) await introHold; return { items: [{ name: 'app', system: false }], offset, hasMore: false }; },
      listObjects: async (_p, schema, kind, offset) => { introCalls.push(['listObjects', schema, kind, offset]); return { items: [{ name: kind === 'table' ? 't' : 'v', kind }], offset, hasMore: false }; },
      describeTable: async (_p, schema, table) => {
        introCalls.push(['describeTable', schema, table]);
        return table === 't' ? { columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' } : null;
      },
    },
    timeoutMs: o.timeoutMs,
    killTimeoutMs: o.killTimeoutMs,
  };
  const svc = new AgentDbService(deps);
  return {
    svc, state, opened, killed, history, activity, gateCalls, used, introCalls,
    setKill: (k: typeof killImpl) => { killImpl = k; },
    setUse: (u: typeof useImpl) => { useImpl = u; },
    holdIntrospect: (p: Promise<void> | null) => { introHold = p; },
  };
}

const caller = (signal?: AbortSignal): AgentCaller => ({ sessionId: 'sess-1', name: 'Fixer', signal });

async function rejects(p: Promise<unknown>, message: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof AgentDbError, `an AgentDbError, got ${String(err)}`);
    assert.equal((err as Error).message, message);
    return true;
  });
}

const prod = (over: Partial<DataSource> = {}) => source({ id: 'p1', name: 'Prod', color: 'prod', host: 'db.example.com', database: 'app', ...over });

// ---- list ----

test('AgentDb: list shows only sources open to agents', () => {
  const h = harness({
    sources: [
      source({ id: 'off', agentAccess: 'off' }),
      source({ id: 'missing', agentAccess: undefined }),
      source({ id: 'r', name: 'R', agentAccess: 'read' }),
      source({ id: 'ro', name: 'RO', readOnly: true, agentAccess: 'readwrite' }),
      prod({ ssh: { host: 'b', port: 22, user: 'u', keyPath: '/k' } }),
      source({ id: 'rw', name: 'RW', color: 'test' }),
    ],
  });
  const list = h.svc.list();
  assert.deepEqual(list, [
    { id: 'r', name: 'R', engine: 'mysql', color: 'none', access: 'read', writesNeedApproval: false },
    { id: 'ro', name: 'RO', engine: 'mysql', color: 'none', access: 'read', writesNeedApproval: false },
    { id: 'p1', name: 'Prod', engine: 'mysql', color: 'prod', access: 'readwrite', writesNeedApproval: true },
    { id: 'rw', name: 'RW', engine: 'mysql', color: 'test', access: 'readwrite', writesNeedApproval: false },
  ]);
  for (const item of list) for (const k of ['host', 'user', 'password', 'ssh', 'port', 'database']) assert.ok(!(k in item), k);
});

test('AgentDb: off and unknown ids get the same answer', async () => {
  const h = harness({ sources: [source({ id: 'off', agentAccess: 'off' }), source({ id: 'none', agentAccess: undefined })] });
  for (const id of ['off', 'none', 'no-such-id']) {
    await rejects(h.svc.query(caller(), id, 'SELECT 1'), AGENT_MESSAGES.notFound);
    await rejects(h.svc.execute(caller(), id, 'UPDATE t SET a = 1'), AGENT_MESSAGES.notFound);
    await rejects(h.svc.describe(caller(), id), AGENT_MESSAGES.notFound);
  }
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.used, []);
});

test('AgentDb: beta off refuses everything', async () => {
  const h = harness({ enabled: false });
  assert.throws(() => h.svc.list(), (e: unknown) => e instanceof AgentDbError && e.message === AGENT_MESSAGES.disabled);
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.disabled);
  await rejects(h.svc.execute(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.disabled);
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.disabled);
  assert.equal(h.opened.length, 0);
});

// ---- the read-only layers ----

test('AgentDb: db_query refuses non-reads', async () => {
  const h = harness();
  for (const sql of ['DELETE FROM t', "SELECT 1 INTO OUTFILE '/x'", '/*!50000 DELETE FROM t */']) {
    await rejects(h.svc.query(caller(), 'ds1', sql), AGENT_MESSAGES.notRead);
  }
  assert.equal(h.opened.length, 0);
  assert.deepEqual(h.history, [], 'refusals that never reach the DB are not recorded');
});

test('AgentDb: db_query sessions always open READ ONLY', async () => {
  const h = harness();
  await h.svc.query(caller(), 'ds1', 'SELECT 1');
  assert.deepEqual(h.opened[0].init, { maxExecutionMs: 60000, readOnly: true });
});

test('AgentDb: db_execute needs readwrite for writes', async () => {
  const h = harness({ sources: [source({ id: 'r', name: 'R', agentAccess: 'read' }), source({ id: 'ro', name: 'RO', readOnly: true }), source()] });
  await rejects(h.svc.execute(caller(), 'r', 'UPDATE t SET a = 1'), AGENT_MESSAGES.readOnlyAccess('R'));
  await rejects(h.svc.execute(caller(), 'ro', 'UPDATE t SET a = 1'), AGENT_MESSAGES.readOnlySource('RO'));
  assert.equal(h.opened.length, 0);
  h.state.behavior = ok(1);
  await h.svc.execute(caller(), 'ds1', 'UPDATE t SET a = 1');
  assert.deepEqual(h.opened[0].init, { maxExecutionMs: 60000, readOnly: false });
  h.state.behavior = rows(1);
  await h.svc.execute(caller(), 'ds1', 'SELECT 1');
  assert.deepEqual(h.opened[1].init, { maxExecutionMs: 60000, readOnly: true });
});

test('AgentDb: db_execute on read access runs reads READ ONLY (F11)', async () => {
  const h = harness({ sources: [source({ id: 'r', name: 'R', agentAccess: 'read' }), source({ id: 'ro', name: 'RO', readOnly: true })] });
  for (const id of ['r', 'ro']) {
    const r = await h.svc.execute(caller(), id, 'SELECT n FROM t');
    assert.equal(r.kind, 'rows');
  }
  assert.deepEqual(h.opened.map((o) => o.init.readOnly), [true, true]);
});

// ---- prod approval ----

test('AgentDb: prod writes wait for approval', async () => {
  const h = harness({ sources: [prod()], gate: async () => ({ ok: false, error: 'The user denied this statement in Argus.' }) });
  await rejects(h.svc.execute(caller(), 'p1', 'DELETE FROM t WHERE id = 1'), 'The user denied this statement in Argus.');
  assert.equal(h.gateCalls.length, 1);
  assert.deepEqual(h.gateCalls[0].req, {
    dataSourceId: 'p1', dataSourceName: 'Prod', target: 'Prod (db.example.com/app)', statement: 'DELETE FROM t WHERE id = 1',
    requester: { sessionId: 'sess-1', name: 'Fixer' },
  });
  assert.ok(h.gateCalls[0].signal instanceof AbortSignal);
  assert.equal(h.opened.length, 0);
  assert.equal(h.history.length, 1);
  assert.deepEqual(h.history[0], {
    dataSourceId: 'p1', source: 'agent', sessionId: 'sess-1', sessionName: 'Fixer', sql: 'DELETE FROM t WHERE id = 1',
    kind: 'write', outcome: 'denied', error: 'The user denied this statement in Argus.',
  });

  h.state.gate = async () => ({ ok: true });
  h.state.behavior = ok(2);
  const r = await h.svc.execute(caller(), 'p1', 'DELETE FROM t WHERE id = 1');
  assert.equal(r.kind, 'ok');
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].init.readOnly, false);

  h.state.gate = undefined;
  const before = h.history.length;
  await rejects(h.svc.execute(caller(), 'p1', 'DELETE FROM t'), AGENT_MESSAGES.noApprovalUi);
  assert.equal(h.history.length, before, 'nothing is recorded without an approval UI');

  h.state.behavior = rows(1);
  const calls = h.gateCalls.length;
  await h.svc.execute(caller(), 'p1', 'SELECT 1');
  await h.svc.query(caller(), 'p1', 'SELECT 1');
  assert.equal(h.gateCalls.length, calls, 'a prod read never asks');
});

test('AgentDb: no host without a database in the target', async () => {
  const h = harness({ sources: [prod({ database: undefined })], gate: async () => ({ ok: false, error: 'no' }) });
  await rejects(h.svc.execute(caller(), 'p1', 'DELETE FROM t'), 'no');
  assert.equal(h.gateCalls[0].req.target, 'Prod (db.example.com)');
});

for (const [what, change, message, reason] of [
  ['agent access lowered to read', (h: ReturnType<typeof harness>) => { h.state.sources = [prod({ agentAccess: 'read' })]; }, AGENT_MESSAGES.changedWhileWaiting('Prod'), NOT_RUN_REASONS.changed],
  ['read only turned on', (h: ReturnType<typeof harness>) => { h.state.sources = [prod({ readOnly: true })]; }, AGENT_MESSAGES.changedWhileWaiting('Prod'), NOT_RUN_REASONS.changed],
  ['agent access turned off', (h: ReturnType<typeof harness>) => { h.state.sources = [prod({ agentAccess: 'off' })]; }, AGENT_MESSAGES.notFound, NOT_RUN_REASONS.changed],
  ['the source deleted', (h: ReturnType<typeof harness>) => { h.state.sources = []; }, AGENT_MESSAGES.notFound, NOT_RUN_REASONS.changed],
  ['the target host changed', (h: ReturnType<typeof harness>) => { h.state.sources = [prod({ host: 'other.example.com' })]; }, AGENT_MESSAGES.changedWhileWaiting('Prod'), NOT_RUN_REASONS.changed],
  // index.ts emits nothing while the beta is off; the service still reports it.
  ['the beta turned off', (h: ReturnType<typeof harness>) => { h.state.enabled = false; }, AGENT_MESSAGES.disabled, NOT_RUN_REASONS.other],
] as const) {
  test(`AgentDb: settings changed during the approval wait: nothing runs (${what})`, async () => {
    let approve!: (d: DbWriteDecision) => void;
    const h = harness({ sources: [prod()], gate: () => new Promise((r) => { approve = r; }) });
    const p = h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1');
    await until(() => h.gateCalls.length === 1);
    change(h);
    approve({ ok: true });
    await rejects(p, message);
    assert.equal(h.opened.length, 0);
    assert.ok(!h.history.some((e) => e.outcome === 'ok'));
    assert.deepEqual(h.activity, [{ dataSourceName: 'Prod', sessionName: 'Fixer', notRun: reason }], 'the user is told it didn\u2019t run');
  });
}

test('AgentDb: a denied or withdrawn card tells the user nothing more', async () => {
  const h = harness({ sources: [prod()], gate: async () => ({ ok: false, error: 'Denied.' }) });
  await rejects(h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1'), 'Denied.');
  const ac = new AbortController();
  h.state.gate = () => new Promise(() => {});
  const p = h.svc.execute(caller(ac.signal), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.gateCalls.length === 2);
  ac.abort();
  await rejects(p, AGENT_MESSAGES.cancelled);
  assert.deepEqual(h.activity, []);
});

test('AgentDb: an approved write that fails to connect tells the user, without the error text', async () => {
  const h = harness({ sources: [prod()], gate: async () => ({ ok: true }), password: 's3cret' });
  h.state.openError = new Error("Access denied for user 'app' (using password: s3cret)");
  await assert.rejects(h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1'));
  assert.deepEqual(h.activity, [{ dataSourceName: 'Prod', sessionName: 'Fixer', notRun: NOT_RUN_REASONS.connect }]);
});

test('AgentDb: an approved write whose password can\u2019t be read tells the user', async () => {
  const h = harness({ sources: [prod()], gate: async () => ({ ok: true }) });
  h.state.resolveThrows = true;
  await rejects(h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1'), AGENT_MESSAGES.secretUnavailable);
  assert.deepEqual(h.activity, [{ dataSourceName: 'Prod', sessionName: 'Fixer', notRun: NOT_RUN_REASONS.secret }]);
});

test('AgentDb: an approved write whose statement fails is the statement\u2019s error, not a refusal', async () => {
  const h = harness({ sources: [prod()], gate: async () => ({ ok: true }), behavior: async () => { throw new Error('Duplicate entry'); } });
  await assert.rejects(h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1'));
  assert.equal(h.opened.length, 1);
  assert.deepEqual(h.activity, []);
});

test('AgentDb: the timeout starts with the statement, not the approval wait', async () => {
  let approve!: (d: DbWriteDecision) => void;
  const h = harness({ sources: [prod()], gate: () => new Promise((r) => { approve = r; }), timeoutMs: 50 });
  const p = h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.gateCalls.length === 1);
  await new Promise((r) => setTimeout(r, 120));
  // A rows outcome reports a stop that came first (an ok one would not show it).
  h.state.behavior = rows(1);
  approve({ ok: true });
  const r = await p;
  assert.equal(r.kind, 'rows');
  assert.deepEqual(h.killed, []);
});

// ---- results ----

test('AgentDb: results are capped and recorded', async () => {
  const h = harness({ behavior: rows(250) });
  const r = await h.svc.query(caller(), 'ds1', 'SELECT n FROM t');
  assert.equal(r.kind, 'rows');
  if (r.kind !== 'rows') return;
  assert.equal(r.rowCount, 200);
  assert.equal(r.more, true);
  assert.deepEqual(r.columns, ['n']);
  assert.equal(typeof r.elapsedMs, 'number');
  assert.deepEqual(h.history, [{
    dataSourceId: 'ds1', source: 'agent', sessionId: 'sess-1', sessionName: 'Fixer', sql: 'SELECT n FROM t',
    kind: 'read', outcome: 'ok', rowCount: 200,
  }]);
  assert.deepEqual(h.activity, [], 'reads are not toasted');
});

test('AgentDb: the kill passed to session.run is deps.kill under a deadline', async () => {
  let killFn: ((t: number) => Promise<void>) | undefined;
  const h = harness({ behavior: async (_s, _p, sink, kill) => { killFn = kill; sink.columns([col('n')]); return { kind: 'rows', stopped: false, tx: { inTransaction: false, autocommit: true } }; }, killTimeoutMs: 30 });
  await h.svc.query(caller(), 'ds1', 'SELECT 1');
  await killFn!(77);
  assert.deepEqual(h.killed, [['ds1', 77, true]]);
  h.setKill(() => new Promise(() => {}));
  const t0 = Date.now();
  await assert.rejects(killFn!(77), /KILL QUERY timed out/);
  assert.ok(Date.now() - t0 < 1000);
});

test('AgentDb: writes report affected rows and toast', async () => {
  const h = harness({ behavior: ok(3) });
  const r = await h.svc.execute(caller(), 'ds1', 'UPDATE t SET a = 1');
  assert.equal(r.kind, 'ok');
  if (r.kind !== 'ok') return;
  assert.equal(r.affectedRows, 3);
  assert.deepEqual(h.activity, [{ dataSourceName: 'Dev', sessionName: 'Fixer', affectedRows: 3 }]);
  assert.equal(h.history[0].kind, 'write');
  assert.equal(h.history[0].affectedRows, 3);
  assert.equal(h.history[0].outcome, 'ok');
});

// ---- errors ----

test('AgentDb: errors are redacted on every path', async () => {
  const h = harness({ password: 's3cret' });
  h.state.openError = new Error("Access denied for user 'app' (using password: s3cret)");
  await assert.rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), (e: unknown) => {
    assert.ok(e instanceof AgentDbError);
    assert.ok(e.message.includes('***') && !e.message.includes('s3cret'), e.message);
    return true;
  });
  h.state.openError = null;
  h.state.behavior = async () => { throw new Error("near 's3cret' at line 1"); };
  await assert.rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), (e: unknown) => {
    assert.ok(e instanceof AgentDbError);
    assert.ok(e.message.includes('***') && !e.message.includes('s3cret'), e.message);
    return true;
  });
  assert.equal(h.history.length, 2);
  for (const e of h.history) {
    assert.equal(e.outcome, 'error');
    assert.ok(e.error!.includes('***') && !e.error!.includes('s3cret'), e.error);
  }
  // SSH errors are already fixed copy (F15): passed on as they are.
  h.state.openError = new SshTunnelError('SSH_AUTH', sshCopy.auth('deploy'));
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), sshCopy.auth('deploy'));
  // The Keychain refusing: a fixed message, nothing opened, nothing recorded.
  h.state.openError = null;
  h.state.resolveThrows = true;
  const opened = h.opened.length;
  const recorded = h.history.length;
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.secretUnavailable);
  assert.equal(h.opened.length, opened);
  assert.equal(h.history.length, recorded);
});

test('AgentDb: timeout and errno 3024 read the same', async () => {
  for (const canKill of [true, false]) {
    const h = harness({ behavior: hangs, timeoutMs: 50, canKill });
    await rejects(h.svc.query(caller(), 'ds1', 'SELECT SLEEP(5)'), AGENT_MESSAGES.timeout);
    const s = h.opened[0].session;
    if (canKill) assert.deepEqual(h.killed, [['ds1', 9, true]]);
    else { assert.deepEqual(h.killed, []); assert.ok(s.destroyed); }
    assert.ok(!s.isOpen());
    assert.equal(h.history[0].error, AGENT_MESSAGES.timeout);
  }
  const h = harness({ behavior: async () => { throw Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { errno: 3024 }); } });
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.timeout);
});

test('AgentDb: a failed kill destroys the session', async () => {
  const h = harness({ behavior: hangs, timeoutMs: 30 });
  h.setKill(async () => { throw new Error('no pool'); });
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT SLEEP(5)'), AGENT_MESSAGES.timeout);
  assert.ok(h.opened[0].session.destroyed);
});

test('AgentDb: abort during a run stops and closes the session', async () => {
  const h = harness({ behavior: hangs });
  const ac = new AbortController();
  const p = h.svc.query(caller(ac.signal), 'ds1', 'SELECT SLEEP(30)');
  await until(() => h.opened.length === 1 && h.opened[0].session.calls.length === 1);
  ac.abort();
  await rejects(p, AGENT_MESSAGES.cancelled);
  const s = h.opened[0].session;
  assert.ok(s.closed || s.destroyed);
  assert.deepEqual(h.killed, [['ds1', 9, true]], 'a caller abort may use the metadata pool');
  assert.deepEqual(h.history.map((e) => [e.outcome, e.error]), [['error', 'Cancelled.']]);
});

test('AgentDb: an already aborted caller runs nothing', async () => {
  const h = harness();
  const ac = new AbortController();
  ac.abort();
  await rejects(h.svc.query(caller(ac.signal), 'ds1', 'SELECT 1'), AGENT_MESSAGES.cancelled);
  assert.equal(h.opened.length, 0);
});

test('AgentDb: abort during the approval wait withdraws the card and runs nothing', async () => {
  const h = harness({ sources: [prod()], gate: () => new Promise(() => {}) });
  const ac = new AbortController();
  const p = h.svc.execute(caller(ac.signal), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.gateCalls.length === 1);
  ac.abort();
  await rejects(p, AGENT_MESSAGES.cancelled);
  assert.equal(h.gateCalls[0].signal!.aborted, true);
  assert.equal(h.opened.length, 0);
  assert.ok(!h.history.some((e) => e.outcome === 'ok'));
});

test('AgentDb: at most 4 statements per data source', async () => {
  const h = harness({ sources: [source(), source({ id: 'ds2', name: 'Two' })], behavior: hangs });
  const held = [1, 2, 3, 4].map(() => h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)'));
  await until(() => h.opened.length === 4);
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.busy);
  h.state.behavior = rows(1);
  const other = await h.svc.query(caller(), 'ds2', 'SELECT 1');
  assert.equal(other.kind, 'rows', 'another source is unaffected');
  h.opened[0].session.interrupt();
  await assert.rejects(held[0]);
  const next = await h.svc.query(caller(), 'ds1', 'SELECT 1');
  assert.equal(next.kind, 'rows', 'a freed slot is taken again');
  for (const x of h.opened.slice(1, 4)) x.session.interrupt();
  await Promise.allSettled(held);
});

test('AgentDb: the session is always closed', async () => {
  const h = harness({ behavior: rows(1) });
  await h.svc.query(caller(), 'ds1', 'SELECT 1');
  h.state.behavior = async () => { throw new Error('syntax'); };
  await assert.rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'));
  h.state.behavior = hangs;
  await assert.rejects(new AgentDbService({ ...(h.svc as unknown as { deps: AgentDbDeps }).deps, timeoutMs: 20 }).query(caller(), 'ds1', 'SELECT 1'));
  assert.equal(h.opened.length, 3);
  for (const { session } of h.opened) assert.ok(session.closed || session.destroyed);
});

test('AgentDb: closeAll destroys running agent sessions (G5)', async () => {
  let gateSignal: AbortSignal | undefined;
  const h = harness({ sources: [source(), prod()], behavior: hangs, gate: (_r, signal) => { gateSignal = signal; return new Promise(() => {}); } });
  const running = h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)');
  const waiting = h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.opened.length === 1 && h.gateCalls.length === 1);
  let closed = false;
  const closing = h.svc.closeAll().then(() => { closed = true; });
  await rejects(running, AGENT_MESSAGES.cancelled);
  await rejects(waiting, AGENT_MESSAGES.cancelled);
  await closing;
  assert.ok(closed);
  assert.equal(gateSignal!.aborted, true);
  assert.equal(h.opened.length, 1, 'the waiting write never ran');
  const s = h.opened[0].session;
  assert.ok(s.closed || s.destroyed);
  for (const k of h.killed) assert.equal(k[2], false, 'a close path never opens a pool');
  assert.ok(!h.history.some((e) => e.outcome === 'ok'));
});

test('AgentDb: closeForDataSource stops only that source', async () => {
  const h = harness({ sources: [source(), source({ id: 'ds2', name: 'Two' })], behavior: hangs });
  const a = h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)');
  const b = h.svc.query(caller(), 'ds2', 'SELECT SLEEP(30)');
  await until(() => h.opened.length === 2);
  h.setKill(async (id, t, m) => { h.killed.push([id, t, m]); h.opened[0].session.interrupt(); });
  await h.svc.closeForDataSource('ds1');
  assert.deepEqual(h.killed, [['ds1', 9, false]], 'a close path never opens a pool');
  await rejects(a, AGENT_MESSAGES.cancelled);
  assert.ok(h.opened[1].session.isOpen(), 'the other source keeps running');
  h.opened[1].session.interrupt();
  await assert.rejects(b);
});

test('AgentDb: sql goes with no params (G4)', async () => {
  const h = harness();
  await h.svc.query(caller(), 'ds1', "SELECT '?'");
  assert.deepEqual(h.opened[0].session.calls, [{ sql: "SELECT '?'", params: [] }]);
});

test('AgentDb: bad sql input', async () => {
  const h = harness();
  for (const sql of ['', '   \n']) await rejects(h.svc.query(caller(), 'ds1', sql), AGENT_MESSAGES.sqlRequired);
  await rejects(h.svc.query(caller(), 'ds1', 7 as unknown as string), AGENT_MESSAGES.sqlRequired);
  await rejects(h.svc.execute(caller(), 'ds1', undefined as unknown as string), AGENT_MESSAGES.sqlRequired);
  await rejects(h.svc.query(caller(), 'ds1', `SELECT '${'x'.repeat(50001)}'`), AGENT_MESSAGES.sqlTooLong);
  assert.equal(AGENT_MESSAGES.sqlTooLong, 'sql is longer than 50000 characters.');
  assert.equal(h.opened.length, 0);
});

// ---- history ----

test('AgentDb: a failing history write never changes the result', async () => {
  const h = harness({ behavior: ok(1) });
  h.state.historyFails = true;
  const r = await h.svc.execute(caller(), 'ds1', 'UPDATE t SET a = 1');
  assert.equal(r.kind, 'ok');
  h.state.behavior = async () => { throw new Error('syntax error'); };
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), 'syntax error');
});

test('AgentDb: no history for a source deleted while its statement ran', async () => {
  const h = harness({ behavior: hangs });
  const p = h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)');
  await until(() => h.opened.length === 1);
  h.state.sources = [];
  h.opened[0].session.interrupt();
  await assert.rejects(p);
  assert.deepEqual(h.history, []);
});

// ---- describe ----

test('AgentDb: describe levels', async () => {
  const h = harness();
  const schemas = await h.svc.describe(caller(), 'ds1');
  assert.deepEqual(schemas, { level: 'schemas', schemas: { items: [{ name: 'app', system: false }], offset: 0, hasMore: false } });
  const objects = await h.svc.describe(caller(), 'ds1', 'app');
  assert.deepEqual(objects, {
    level: 'objects', schema: 'app',
    tables: { items: [{ name: 't', kind: 'table' }], offset: 0, hasMore: false },
    views: { items: [{ name: 'v', kind: 'view' }], offset: 0, hasMore: false },
  });
  const table = await h.svc.describe(caller(), 'ds1', 'app', 't');
  assert.deepEqual(table, { level: 'table', schema: 'app', table: 't', detail: { columns: [], indexes: [], foreignKeys: [], engine: 'InnoDB' } });
  await rejects(h.svc.describe(caller(), 'ds1', 's', 'nope'), 'No table "s"."nope".');
  assert.deepEqual(h.introCalls, [
    ['listSchemas', 0], ['listObjects', 'app', 'table', 0], ['listObjects', 'app', 'view', 0], ['describeTable', 'app', 't'], ['describeTable', 's', 'nope'],
  ]);
  assert.deepEqual(h.used, ['ds1', 'ds1', 'ds1', 'ds1']);
  const long = 'x'.repeat(65);
  await rejects(h.svc.describe(caller(), 'ds1', long), AGENT_MESSAGES.badName);
  await rejects(h.svc.describe(caller(), 'ds1', 'app', long), AGENT_MESSAGES.badName);
  await rejects(h.svc.describe(caller(), 'ds1', '', 't'), AGENT_MESSAGES.badName);
  await rejects(h.svc.describe(caller(), 'ds1', undefined, 't'), AGENT_MESSAGES.tableNeedsSchema);
  assert.equal(h.used.length, 4);
});

test('AgentDb: describe maps connection errors to safe text (F4)', async () => {
  const h = harness();
  h.setUse(async () => { throw new DbConnectError(502, "Can't reach db.local:3306 (***)."); });
  await rejects(h.svc.describe(caller(), 'ds1'), "Can't reach db.local:3306 (***).");
  h.setUse(async () => { throw new DbConnectError(404, 'Data source not found.'); });
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.notFound);
  h.setUse(async () => { throw new Error('internal'); });
  await assert.rejects(h.svc.describe(caller(), 'ds1'), (e: unknown) => e instanceof AgentDbError);
});

// ---- re-checked after the session opens (TOCTOU) ----

/** A promise and its resolver. */
const held = () => { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; };

for (const [what, tool, sql, change, message] of [
  ['agent access lowered to read', 'execute', 'UPDATE t SET a = 1', (h: ReturnType<typeof harness>) => { h.state.sources = [source({ agentAccess: 'read' })]; }, AGENT_MESSAGES.changedWhileWaiting('Dev')],
  ['read only turned on', 'execute', 'UPDATE t SET a = 1', (h: ReturnType<typeof harness>) => { h.state.sources = [source({ readOnly: true })]; }, AGENT_MESSAGES.changedWhileWaiting('Dev')],
  ['recolored to prod (never approved)', 'execute', 'UPDATE t SET a = 1', (h: ReturnType<typeof harness>) => { h.state.sources = [source({ color: 'prod' })]; }, AGENT_MESSAGES.changedWhileWaiting('Dev')],
  ['the source deleted', 'execute', 'UPDATE t SET a = 1', (h: ReturnType<typeof harness>) => { h.state.sources = []; }, AGENT_MESSAGES.notFound],
  ['a read on a source turned off', 'query', 'SELECT 1', (h: ReturnType<typeof harness>) => { h.state.sources = [source({ agentAccess: 'off' })]; }, AGENT_MESSAGES.notFound],
  ['a read on a source deleted', 'query', 'SELECT 1', (h: ReturnType<typeof harness>) => { h.state.sources = []; }, AGENT_MESSAGES.notFound],
  ['the beta turned off', 'query', 'SELECT 1', (h: ReturnType<typeof harness>) => { h.state.enabled = false; }, AGENT_MESSAGES.disabled],
] as const) {
  test(`AgentDb: re-checked after the session opens: nothing runs (${what})`, async () => {
    const hold = held();
    const h = harness({ behavior: ok(1) });
    h.state.openHold = hold.p;
    const p = tool === 'query' ? h.svc.query(caller(), 'ds1', sql) : h.svc.execute(caller(), 'ds1', sql);
    await until(() => h.state.opening === 1);
    change(h);
    hold.release();
    await rejects(p, message);
    assert.equal(h.opened.length, 1);
    const s = h.opened[0].session;
    assert.deepEqual(s.calls, [], 'nothing ran');
    assert.ok(s.closed || s.destroyed, 'the session is closed');
    assert.ok(!h.history.some((e) => e.outcome === 'ok'));
    assert.deepEqual(h.activity, []);
  });
}

test('AgentDb: an approved prod write still runs when nothing changed while it opened', async () => {
  const hold = held();
  const h = harness({ sources: [prod()], gate: async () => ({ ok: true }), behavior: ok(1) });
  h.state.openHold = hold.p;
  const p = h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.state.opening === 1);
  hold.release();
  assert.equal((await p).kind, 'ok');
});

test('AgentDb: a console-only change while the session opens does not stop a read (G13 untouched)', async () => {
  const hold = held();
  const h = harness();
  h.state.openHold = hold.p;
  const p = h.svc.query(caller(), 'ds1', 'SELECT 1');
  await until(() => h.state.opening === 1);
  h.state.sources = [source({ name: 'Renamed', color: 'test' })];
  hold.release();
  assert.equal((await p).kind, 'rows');
});

// ---- an approved write that finds no free slot ----

test('AgentDb: an approved prod write with no free slot says so and is recorded', async () => {
  let approve!: (d: DbWriteDecision) => void;
  const h = harness({ sources: [prod()], behavior: hangs, gate: () => new Promise((r) => { approve = r; }) });
  const write = h.svc.execute(caller(), 'p1', 'UPDATE t SET a = 1');
  await until(() => h.gateCalls.length === 1);
  const heldRuns = [1, 2, 3, 4].map(() => h.svc.query(caller(), 'p1', 'SELECT SLEEP(30)'));
  await until(() => h.opened.length === 4);
  approve({ ok: true });
  await rejects(write, AGENT_MESSAGES.busyAfterApproval('Prod'));
  assert.equal(h.opened.length, 4, 'the write never opened a session');
  assert.deepEqual(h.history.map((e) => [e.kind, e.outcome, e.error]), [['write', 'error', AGENT_MESSAGES.busyAfterApproval('Prod')]]);
  assert.deepEqual(h.activity, [{ dataSourceName: 'Prod', sessionName: 'Fixer', notRun: NOT_RUN_REASONS.busy }]);
  for (const x of h.opened) x.session.interrupt();
  await Promise.allSettled(heldRuns);
});

// ---- describe is bounded too ----

test('AgentDb: describe takes the per-source slot', async () => {
  const hold = held();
  const h = harness({ behavior: hangs });
  const runs = [1, 2, 3].map(() => h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)'));
  await until(() => h.opened.length === 3);
  h.holdIntrospect(hold.p);
  const d = h.svc.describe(caller(), 'ds1');
  await until(() => h.introCalls.length === 1);
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.busy);
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.busy);
  hold.release();
  assert.equal((await d).level, 'schemas');
  h.holdIntrospect(null);
  assert.equal((await h.svc.describe(caller(), 'ds1')).level, 'schemas', 'the slot is given back');
  for (const x of h.opened) x.session.interrupt();
  await Promise.allSettled(runs);
});

test('AgentDb: describe honors the caller abort', async () => {
  const h = harness();
  const ac = new AbortController();
  ac.abort();
  await rejects(h.svc.describe(caller(ac.signal), 'ds1'), AGENT_MESSAGES.cancelled);
  assert.deepEqual(h.used, []);
  const hold = held();
  h.holdIntrospect(hold.p);
  const ac2 = new AbortController();
  const d = h.svc.describe(caller(ac2.signal), 'ds1');
  await until(() => h.introCalls.length === 1);
  ac2.abort();
  await rejects(d, AGENT_MESSAGES.cancelled);
  hold.release();
});

test('AgentDb: closeAll withdraws a running describe, and nothing starts while the beta is on after it (quit)', async () => {
  const h = harness();
  const hold = held();
  h.holdIntrospect(hold.p);
  const d = h.svc.describe(caller(), 'ds1');
  await until(() => h.introCalls.length === 1);
  const closing = h.svc.closeAll();
  await rejects(d, AGENT_MESSAGES.cancelled);
  await closing;
  hold.release();
  h.holdIntrospect(null);
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.cancelled);
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.cancelled);
});

test('AgentDb: a beta-off closeAll does not block calls once the beta is back on', async () => {
  const h = harness();
  h.state.enabled = false;
  await h.svc.closeAll();
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.disabled);
  h.state.enabled = true;
  assert.equal((await h.svc.describe(caller(), 'ds1')).level, 'schemas');
  assert.equal((await h.svc.query(caller(), 'ds1', 'SELECT 1')).kind, 'rows');
});

test('AgentDb: calls on a source being closed are refused until its close ends', async () => {
  const h = harness({ behavior: hangs });
  let releaseKill!: () => void;
  h.setKill((_id, _t, _m) => new Promise<void>((r) => { releaseKill = () => { r(); h.opened[0].session.interrupt(); }; }));
  const run = h.svc.query(caller(), 'ds1', 'SELECT SLEEP(30)');
  await until(() => h.opened.length === 1 && h.opened[0].session.calls.length === 1);
  const closing = h.svc.closeForDataSource('ds1');
  await until(() => typeof releaseKill === 'function');
  await rejects(h.svc.describe(caller(), 'ds1'), AGENT_MESSAGES.cancelled);
  await rejects(h.svc.query(caller(), 'ds1', 'SELECT 1'), AGENT_MESSAGES.cancelled);
  releaseKill();
  await closing;
  await rejects(run, AGENT_MESSAGES.cancelled);
  h.state.behavior = rows(1);
  assert.equal((await h.svc.query(caller(), 'ds1', 'SELECT 1')).kind, 'rows', 'open again once the close ended');
});
