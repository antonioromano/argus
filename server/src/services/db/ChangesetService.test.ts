import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbChangesetResponse, DbChangesetRequest, DbColumnInfo, DbRowChange, DbTableDetail } from '@argus/shared';
import { ChangesetService, CHANGESET_MESSAGES, type ChangesetOutcome } from './ChangesetService.js';
import { DbConnectError } from './ConnectionManager.js';
import type { PlannedChange } from './changeset.js';
import type { DbConnectOptions, DbRunOutcome, DbSession, DbSessionInit } from './drivers/types.js';

const PASSWORD = 'hunter2';
const opts: DbConnectOptions = { host: 'h', port: 3306, user: 'u', password: PASSWORD, tls: 'off', connectTimeoutMs: 1000 };
const col = (name: string, type: string, extra: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
  name, type, nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false, ...extra,
});
const detail: DbTableDetail = {
  columns: [col('id', 'int', { primaryKey: true, nullable: false }), col('name', 'varchar(20)')],
  indexes: [], foreignKeys: [], engine: 'InnoDB',
};
const upd = (id: number, name: string): DbRowChange => ({ op: 'update', key: { id }, set: { name }, original: { name: 'old' } });
const del = (id: number): DbRowChange => ({ op: 'delete', key: { id } });
const ins = (name: string): DbRowChange => ({ op: 'insert', values: { name } });
const req = (changes: DbRowChange[], over: Partial<DbChangesetRequest> = {}): DbChangesetRequest => ({ schema: 's', table: 't', changes, ...over });

type Script = (sql: string, params: unknown[]) => Promise<DbRunOutcome> | 'hang';
const ok1: DbRunOutcome = { kind: 'ok', affectedRows: 1, info: '', tx: { inTransaction: false, autocommit: true } };

/** A fake session recording each run; `script` decides each outcome (default: 1 row). */
type Into = (tabId: string, dataSourceId: string, plan: { statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } }) => Promise<DbChangesetResponse | null>;
function harness(over: { color?: 'prod' | 'none'; readOnly?: boolean; script?: Script; timeoutMs?: number; canKill?: boolean; openFails?: Error; into?: Into } = {}) {
  const runs: string[] = [];
  const inits: DbSessionInit[] = [];
  const kills: Array<[string, number]> = [];
  const state = { opened: 0, closed: 0, destroyed: 0 };
  let abort: ((e: Error) => void) | null = null;
  const session = (): DbSession => {
    let open = true;
    return {
      threadId: 42, canKill: over.canKill ?? true, serverVersion: () => '8.0', isOpen: () => open,
      probeTx: async () => ({ inTransaction: false, autocommit: true }),
      run: (sql, params) => {
        runs.push(params.length ? `${sql} ${JSON.stringify(params)}` : sql);
        const r = over.script?.(sql, params) ?? Promise.resolve(ok1);
        // A statement that never settles on its own, as a stalled server would.
        return r === 'hang' ? new Promise((_res, rej) => { abort = rej; }) : r;
      },
      close: async () => { open = false; state.closed++; },
      destroy: () => { open = false; state.destroyed++; abort?.(Object.assign(new Error('The session was closed.'), { fatal: true })); },
    };
  };
  const svc = new ChangesetService({
    driver: {
      openSession: async (o, init) => {
        assert.equal(o, opts);
        inits.push(init);
        state.opened++;
        if (over.openFails) throw over.openFails;
        return session();
      },
    },
    resolve: (id) => (id === 'ds1' ? opts : null),
    dataSource: (id) => (id === 'ds1' ? { id, name: 'Main', color: over.color ?? 'none', readOnly: over.readOnly ?? false } : undefined),
    describe: async (_id, _s, table) => (table === 't' ? detail : null),
    kill: async (id, threadId) => { kills.push([id, threadId]); },
    timeoutMs: over.timeoutMs,
    intoTransaction: over.into,
  });
  return { svc, runs, inits, kills, state };
}

const failed = (o: ChangesetOutcome) => {
  assert.equal(o.status, 200);
  if (o.status !== 200 || o.body.kind !== 'failed') assert.fail(`expected failed, got ${JSON.stringify(o)}`);
  return o.body;
};

test('changeset: statements run in order inside START TRANSACTION / COMMIT on a fresh writable session', async () => {
  const h = harness();
  const r = await h.svc.submit('ds1', req([ins('c'), upd(1, 'a'), del(2)]));
  assert.deepEqual(r, { status: 200, body: { kind: 'applied', updated: 1, inserted: 1, deleted: 1 } });
  assert.deepEqual(h.runs, [
    'SET SESSION innodb_lock_wait_timeout = 15',
    'SET SESSION lock_wait_timeout = 15',
    'START TRANSACTION',
    'DELETE FROM `s`.`t` WHERE `id` = ? ["2"]',
    'UPDATE `s`.`t` SET `name` = ? WHERE `id` = ? AND `name` <=> ? ["a","1","old"]',
    'INSERT INTO `s`.`t` (`name`) VALUES (?) ["c"]',
    'COMMIT',
  ]);
  assert.deepEqual(h.inits, [{ maxExecutionMs: 60000, readOnly: false }]);
  assert.deepEqual(h.state, { opened: 1, closed: 1, destroyed: 0 });
});

test('changeset: the lock wait setting failing (an old server) does not stop the submit', async () => {
  const h = harness({ script: (sql) => (sql.startsWith('SET SESSION') ? Promise.reject(new Error('Unknown system variable')) : Promise.resolve(ok1)) });
  assert.equal((await h.svc.submit('ds1', req([upd(1, 'a')]))).status, 200);
  assert.ok(h.runs.includes('COMMIT'));
});

for (const affected of [0, 2]) {
  test(`changeset: a row changed since it loaded rolls everything back (${affected} rows)`, async () => {
    let n = 0;
    const h = harness({ script: (sql) => (/^(UPDATE|DELETE)/.test(sql) && ++n === 2 ? Promise.resolve({ kind: 'ok', affectedRows: affected, info: '', tx: { inTransaction: false, autocommit: true } }) : Promise.resolve(ok1)) });
    // Request order: update 1 (index 0), update 3 (index 1), update 5 (index 2).
    const body = failed(await h.svc.submit('ds1', req([upd(1, 'a'), upd(3, 'b'), upd(5, 'c')])));
    assert.deepEqual(body, { kind: 'failed', change: 1, error: CHANGESET_MESSAGES.changed });
    assert.equal(body.error, 'This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.');
    assert.deepEqual(h.runs.slice(-2).map((s) => s.split(' ')[0]), ['UPDATE', 'ROLLBACK']);
    assert.equal(h.runs.filter((s) => s.startsWith('UPDATE')).length, 2, 'no third statement');
    assert.ok(!h.runs.includes('COMMIT'));
    assert.equal(h.state.closed, 1);
  });
}

test('changeset: an insert that adds no row rolls back with its own copy', async () => {
  const h = harness({ script: (sql) => Promise.resolve(sql.startsWith('INSERT') ? { kind: 'ok', affectedRows: 0, info: '', tx: { inTransaction: false, autocommit: true } } : ok1) });
  const body = failed(await h.svc.submit('ds1', req([upd(1, 'a'), ins('x')])));
  assert.deepEqual(body, { kind: 'failed', change: 1, error: 'The row wasn’t inserted, so nothing was saved.' });
  assert.equal(h.runs.at(-1), 'ROLLBACK');
});

test('changeset: a DB error mid-way rolls back, and its message has no password', async () => {
  const h = harness({
    script: (sql) => (sql.startsWith('INSERT')
      ? Promise.reject(Object.assign(new Error(`Duplicate entry 'x' for key 'name' (user u:${PASSWORD})`), { errno: 1062 }))
      : Promise.resolve(ok1)),
  });
  const body = failed(await h.svc.submit('ds1', req([ins('x'), del(4)])));
  assert.equal(body.change, 0);
  assert.ok(!body.error.includes(PASSWORD), body.error);
  assert.match(body.error, /^Duplicate entry 'x'/);
  assert.equal(h.runs.at(-1), 'ROLLBACK');
  assert.equal(h.state.closed, 1);
});

test('changeset: a session that cannot open is failed with no change and a redacted message', async () => {
  const h = harness({ openFails: new Error(`Access denied (using password: ${PASSWORD})`) });
  const body = failed(await h.svc.submit('ds1', req([upd(1, 'a')])));
  assert.equal(body.change, null);
  assert.ok(!body.error.includes(PASSWORD));
});

test('changeset: a timeout destroys the session and nothing was saved', async () => {
  const h = harness({ timeoutMs: 20, script: (sql) => (sql.startsWith('UPDATE') ? 'hang' : Promise.resolve(ok1)) });
  const body = failed(await h.svc.submit('ds1', req([upd(1, 'a')])));
  assert.deepEqual(body, { kind: 'failed', change: null, error: 'Stopped after 60 s, so nothing was saved.' });
  assert.equal(h.state.destroyed, 1);
  assert.equal(h.state.closed, 0);
  assert.deepEqual(h.kills, [['ds1', 42]], 'KILL QUERY first, over the side connection');
  assert.ok(!h.runs.includes('COMMIT'));
});

test('changeset: a timeout on a session that cannot be killed by id only destroys it', async () => {
  const h = harness({ timeoutMs: 20, canKill: false, script: (sql) => (sql.startsWith('UPDATE') ? 'hang' : Promise.resolve(ok1)) });
  failed(await h.svc.submit('ds1', req([upd(1, 'a')])));
  assert.deepEqual(h.kills, []);
  assert.equal(h.state.destroyed, 1);
});

test('changeset: a COMMIT that never settles says the connection dropped while saving', async () => {
  const h = harness({ timeoutMs: 20, script: (sql) => (sql === 'COMMIT' ? 'hang' : Promise.resolve(ok1)) });
  const body = failed(await h.svc.submit('ds1', req([upd(1, 'a')])));
  assert.deepEqual(body, { kind: 'failed', change: null, error: 'The connection dropped while saving. Reload to see what was saved.' });
  assert.equal(h.state.destroyed, 1);
});

test('changeset: a COMMIT whose connection is lost says the connection dropped while saving', async () => {
  const h = harness({ script: (sql) => (sql === 'COMMIT' ? Promise.reject(Object.assign(new Error('Connection lost'), { fatal: true })) : Promise.resolve(ok1)) });
  const body = failed(await h.svc.submit('ds1', req([upd(1, 'a')])));
  assert.equal(body.error, CHANGESET_MESSAGES.dropped);
});

test('changeset: a read-only data source is 409 and opens no session', async () => {
  const h = harness({ readOnly: true });
  assert.deepEqual(await h.svc.submit('ds1', req([upd(1, 'a')])), { status: 409, error: 'This data source is read-only, so its rows can’t be edited.' });
  assert.equal(h.state.opened, 0);
});

test('changeset: unknown data source and table are 404; a plan refusal keeps its status', async () => {
  const h = harness();
  assert.deepEqual(await h.svc.submit('nope', req([upd(1, 'a')])), { status: 404, error: 'Data source not found.' });
  assert.deepEqual(await h.svc.submit('ds1', req([upd(1, 'a')], { table: 'gone' })), { status: 404, error: 'Table not found.' });
  assert.deepEqual(await h.svc.submit('ds1', req([])), { status: 400, error: 'There are no changes to submit.' });
  assert.equal(h.state.opened, 0);
});

test('changeset: prod without confirmed asks first and opens no session', async () => {
  const h = harness({ color: 'prod' });
  assert.deepEqual(await h.svc.submit('ds1', req([upd(1, 'a'), ins('b')])), {
    status: 200, body: { kind: 'confirm', target: 'Main', updates: 1, inserts: 1, deletes: 0 },
  });
  assert.equal(h.state.opened, 0);
  assert.equal((await h.svc.submit('ds1', req([upd(1, 'a')], { confirmed: true }))).status, 200);
  assert.equal(h.state.opened, 1);
});

test('changeset: dryRun previews the statements (even on prod) and opens no session', async () => {
  const h = harness({ color: 'prod' });
  assert.deepEqual(await h.svc.submit('ds1', req([upd(1, "it's"), del(2)], { dryRun: true })), {
    status: 200,
    body: { kind: 'preview', statements: ["DELETE FROM `s`.`t` WHERE `id` = '2'", "UPDATE `s`.`t` SET `name` = 'it\\'s' WHERE `id` = '1' AND `name` <=> 'old'"] },
  });
  assert.equal(h.state.opened, 0);
});

test('changeset: a describe failure (DbConnectError) reaches the caller', async () => {
  const svc = new ChangesetService({
    driver: { openSession: async () => assert.fail('no session') },
    resolve: () => opts,
    dataSource: (id) => ({ id, name: 'x', color: 'none', readOnly: false }),
    describe: async () => { throw new DbConnectError(502, 'Connection refused.'); },
  });
  await assert.rejects(svc.submit('ds1', req([upd(1, 'a')])), (e: unknown) => e instanceof DbConnectError && e.status === 502);
});

test('changeset: closeAll destroys an in-flight session and its submit resolves failed', async () => {
  const h = harness({ script: (sql) => (sql.startsWith('UPDATE') ? 'hang' : Promise.resolve(ok1)) });
  const pending = h.svc.submit('ds1', req([upd(1, 'a')]));
  for (let i = 0; i < 20 && !h.runs.some((s) => s.startsWith('UPDATE')); i++) await new Promise((r) => setImmediate(r));
  await h.svc.closeAll();
  assert.equal(h.state.destroyed, 1, 'destroyed by the time closeAll settles');
  const body = failed(await pending);
  assert.deepEqual(body, { kind: 'failed', change: null, error: 'The connection was closed, so nothing was saved.' });
  assert.deepEqual(h.kills, [['ds1', 42]]);
  assert.ok(!h.runs.includes('COMMIT'));
});

test('changeset: closeForDataSource stops only that data source; one closed before the session opens never opens it', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let opened = 0;
  const svc = new ChangesetService({
    driver: { openSession: async () => { opened++; throw new Error('never'); } },
    resolve: () => opts,
    dataSource: (id) => ({ id, name: 'x', color: 'none', readOnly: false }),
    describe: async () => { await gate; return detail; },
  });
  const a = svc.submit('ds1', req([upd(1, 'a')]));
  const b = svc.submit('ds2', req([upd(1, 'a')]));
  await new Promise((r) => setImmediate(r));
  await svc.closeForDataSource('ds1');
  release();
  assert.deepEqual(failed(await a), { kind: 'failed', change: null, error: CHANGESET_MESSAGES.closed });
  assert.equal(failed(await b).error, 'never', 'ds2 went on to open its session');
  assert.equal(opened, 1);
});

test('changeset: one save per table at a time; a second submit is 409 until the first settles', async () => {
  let release!: (o: DbRunOutcome) => void;
  const h = harness({ script: (sql) => (sql.startsWith('UPDATE') ? new Promise<DbRunOutcome>((r) => { release = r; }) : Promise.resolve(ok1)) });
  const first = h.svc.submit('ds1', req([upd(1, 'a')]));
  for (let i = 0; i < 20 && !h.runs.some((s) => s.startsWith('UPDATE')); i++) await new Promise((r) => setImmediate(r));
  const busy = { status: 409, error: 'A save is already running for this table.' };
  assert.deepEqual(await h.svc.submit('ds1', req([ins('dup')])), busy);
  // A preview and another table are not blocked.
  assert.equal((await h.svc.submit('ds1', req([upd(1, 'a')], { dryRun: true }))).status, 200);
  assert.equal(h.state.opened, 1, 'the refused submit opened no session');
  release(ok1);
  assert.deepEqual(await first, { status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });
  assert.equal((await h.svc.submit('ds1', req([ins('next')]))).status, 200, 'released after success');
});

test('changeset: the table is released after a failure, a timeout and a close', async () => {
  const failing = harness({ script: (sql) => Promise.resolve(sql.startsWith('UPDATE') ? { kind: 'ok', affectedRows: 0, info: '', tx: { inTransaction: false, autocommit: true } } : ok1) });
  failed(await failing.svc.submit('ds1', req([upd(1, 'a')])));
  failed(await failing.svc.submit('ds1', req([upd(1, 'a')])));

  const slow = harness({ timeoutMs: 20, script: (sql) => (sql.startsWith('UPDATE') ? 'hang' : Promise.resolve(ok1)) });
  failed(await slow.svc.submit('ds1', req([upd(1, 'a')])));
  assert.equal(failed(await slow.svc.submit('ds1', req([upd(1, 'a')]))).error, CHANGESET_MESSAGES.timeout, 'not a 409');

  const closing = harness({ script: (sql) => (sql.startsWith('UPDATE') ? 'hang' : Promise.resolve(ok1)) });
  const pending = closing.svc.submit('ds1', req([upd(1, 'a')]));
  for (let i = 0; i < 20 && !closing.runs.some((s) => s.startsWith('UPDATE')); i++) await new Promise((r) => setImmediate(r));
  await closing.svc.closeAll();
  failed(await pending);
  const again = closing.svc.submit('ds1', req([upd(1, 'a')]));
  for (let i = 0; i < 20 && closing.runs.filter((s) => s.startsWith('UPDATE')).length < 2; i++) await new Promise((r) => setImmediate(r));
  assert.equal(closing.runs.filter((s) => s.startsWith('UPDATE')).length, 2, 'the second submit ran');
  await closing.svc.closeAll();
  failed(await again);
});

test('changeset: a Submit naming a console tab with an open transaction goes into it (no own session)', async () => {
  const calls: unknown[][] = [];
  const answer: DbChangesetResponse = { kind: 'applied', updated: 1, inserted: 0, deleted: 1, inTransaction: true };
  const h = harness({ into: async (tabId, id, plan) => { calls.push([tabId, id, plan.statements.map((s) => s.op), plan.counts]); return answer; } });
  const r = await h.svc.submit('ds1', req([upd(1, 'a'), del(2)], { tabId: 'c1' }));
  assert.deepEqual(r, { status: 200, body: answer });
  assert.deepEqual(calls, [['c1', 'ds1', ['delete', 'update'], { updates: 1, inserts: 0, deletes: 1 }]]);
  assert.deepEqual(h.runs, [], 'no START TRANSACTION, no COMMIT');
  assert.equal(h.state.opened, 0, 'no new session');
});

test('changeset: a Submit naming a tab whose transaction is not open (closed, or its session gone) runs nothing and fails', async () => {
  let called = 0;
  const h = harness({ into: async () => { called++; return null; } });
  const r = await h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1' }));
  assert.deepEqual(failed(r), { kind: 'failed', change: null, error: CHANGESET_MESSAGES.txNotOpen });
  assert.equal(CHANGESET_MESSAGES.txNotOpen, 'The console’s transaction is no longer open, so nothing was saved.');
  assert.equal(called, 1);
  assert.deepEqual(h.runs, [], 'no START TRANSACTION, no COMMIT: never an autocommit fallback');
  assert.equal(h.state.opened, 0, 'no session of its own');
  // The table is free again, and without a tabId the Submit runs its own transaction, as before.
  const own = await h.svc.submit('ds1', req([upd(1, 'a')]));
  assert.deepEqual(own, { status: 200, body: { kind: 'applied', updated: 1, inserted: 0, deleted: 0 } });
  assert.equal(called, 1, 'without a tabId the console is never asked');
  assert.ok(h.runs.includes('START TRANSACTION') && h.runs.includes('COMMIT'));
});

test('changeset: a tabId with no transaction wiring at all fails the same way, never commits', async () => {
  const h = harness();
  const r = await h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1' }));
  assert.deepEqual(failed(r), { kind: 'failed', change: null, error: CHANGESET_MESSAGES.txNotOpen });
  assert.deepEqual(h.runs, []);
  assert.equal(h.state.opened, 0);
});

test('changeset: a preview naming a tab is unaffected by its transaction', async () => {
  let called = 0;
  const h = harness({ into: async () => { called++; return null; } });
  const r = await h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1', dryRun: true }));
  assert.equal(r.status, 200);
  assert.equal(r.status === 200 && r.body.kind, 'preview');
  assert.equal(called, 0);
});

test('changeset: prod without confirmed still answers confirm before going into a transaction; preview too', async () => {
  let called = 0;
  const h = harness({ color: 'prod', into: async () => { called++; return null; } });
  const r = await h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1' }));
  assert.deepEqual(r, { status: 200, body: { kind: 'confirm', target: 'Main', updates: 1, inserts: 0, deletes: 0 } });
  assert.equal((await h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1', dryRun: true }))).status, 200);
  assert.equal(called, 0);
});

test('changeset: a Submit into a transaction holds the table, like its own', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness({ into: async () => { await gate; return { kind: 'applied', updated: 1, inserted: 0, deleted: 0, inTransaction: true }; } });
  const first = h.svc.submit('ds1', req([upd(1, 'a')], { tabId: 'c1' }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await h.svc.submit('ds1', req([upd(1, 'a')])), { status: 409, error: CHANGESET_MESSAGES.busy });
  release();
  assert.equal((await first).status, 200);
});
