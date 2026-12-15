import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbWriteApprovalRequest, DbWriteDecision } from '@argus/shared';
import { createDbWriteGate, DB_WRITE_LIMITS, START_DELAY_MS, type DbWriteGateDeps } from './dbWriteGate.js';

const REQ = (over: Partial<DbWriteApprovalRequest> = {}): DbWriteApprovalRequest => ({
  dataSourceId: 'ds-1', dataSourceName: 'Prod DB', target: 'app (db.example.com/app)',
  statement: 'DELETE FROM t WHERE id = 1',
  requester: { sessionId: 'sess-1', name: 'worker' },
  ...over,
});

function make(over: Partial<DbWriteGateDeps> = {}) {
  let t = 1_000_000; let n = 0;
  const log: string[] = [];
  let target = 'main';
  const deps: DbWriteGateDeps = {
    now: () => t,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    targetWindow: () => target,
    changed: (w, reason, v) => log.push(`changed:${w}:${reason}${v ? `:${v.requestedBy}` : ''}`),
    notifyIfBackground: (v, w) => log.push(`notify:${w}:${v.id}`),
    ...over,
  };
  const gate = createDbWriteGate(deps);
  return { gate, log, advance: (ms: number) => { t += ms; }, setTarget: (w: string) => { target = w; } };
}

/** Settles the promise into a box so a test can tell pending from settled. */
function track(p: Promise<DbWriteDecision>) {
  const box: { value?: DbWriteDecision } = {};
  void p.then((v) => { box.value = v; });
  return box;
}
const flush = () => new Promise((r) => setImmediate(r));

test('a request shows a card and waits', async () => {
  const { gate, log } = make();
  const box = track(gate.request(REQ()));
  await flush();
  const views = gate.list('main');
  assert.equal(views.length, 1);
  const [v] = views;
  assert.equal(v.requestedBy, 'worker');
  assert.equal(v.dataSourceName, 'Prod DB');
  assert.equal(v.target, 'app (db.example.com/app)');
  assert.equal(v.statement, 'DELETE FROM t WHERE id = 1');
  assert.equal(v.receivedAt, 1_000_000);
  assert.deepEqual(Object.keys(v).sort(), ['dataSourceName', 'id', 'receivedAt', 'requestedBy', 'statement', 'target']);
  assert.equal(box.value, undefined);
  assert.ok(log.includes('changed:main:added'));
  assert.ok(log.includes(`notify:main:${v.id}`));
  assert.equal(gate.windowOf(v.id), 'main');
  assert.deepEqual(gate.list('other'), []);
});

test('list returns copies, not the live views', async () => {
  const { gate } = make();
  void gate.request(REQ());
  const [v] = gate.list('main');
  v.statement = 'DROP TABLE t';
  assert.equal(gate.list('main')[0].statement, 'DELETE FROM t WHERE id = 1');
});

test('approve resolves ok and removes the card', async () => {
  const { gate, log, advance } = make();
  const p = gate.request(REQ());
  const id = gate.list('main')[0].id;
  advance(START_DELAY_MS);
  assert.deepEqual(gate.approve(id), { ok: true });
  assert.deepEqual(await p, { ok: true });
  assert.deepEqual(gate.list('main'), []);
  assert.equal(gate.windowOf(id), undefined);
  assert.ok(log.includes('changed:main:updated'));
  assert.deepEqual(gate.approve(id), { ok: false, error: 'No such pending write' });
});

test('deny resolves with the denial text', async () => {
  const { gate, log } = make();
  const p = gate.request(REQ());
  const id = gate.list('main')[0].id;
  gate.deny(id);
  assert.deepEqual(await p, { ok: false, error: 'The user denied this statement in Argus.' });
  assert.deepEqual(gate.list('main'), []);
  assert.ok(log.includes('changed:main:updated'));
  gate.deny(id); // unknown id: no-op
  assert.deepEqual(gate.approve(id), { ok: false, error: 'No such pending write' });
});

test('abort withdraws the card', async () => {
  const { gate, log } = make();
  const ac = new AbortController();
  const p = gate.request(REQ(), ac.signal);
  const id = gate.list('main')[0].id;
  ac.abort();
  assert.deepEqual(await p, { ok: false, error: 'Cancelled.' });
  assert.deepEqual(gate.list('main'), []);
  assert.equal(log.filter((l) => l === 'changed:main:updated').length, 1);
  assert.deepEqual(gate.approve(id), { ok: false, error: 'No such pending write' });
});

test('an already-aborted signal resolves at once with no card', async () => {
  const { gate, log } = make();
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await gate.request(REQ(), ac.signal), { ok: false, error: 'Cancelled.' });
  assert.deepEqual(gate.list('main'), []);
  assert.deepEqual(log, []);
});

test('abort after approve changes nothing', async () => {
  const { gate, log, advance } = make();
  const ac = new AbortController();
  const p = gate.request(REQ(), ac.signal);
  advance(START_DELAY_MS);
  gate.approve(gate.list('main')[0].id);
  const before = log.length;
  ac.abort();
  assert.deepEqual(await p, { ok: true });
  assert.equal(log.length, before);
});

test('expiry: tick removes the card and refuses', async () => {
  const { gate, log, advance } = make();
  const p = gate.request(REQ());
  const box = track(p);
  advance(DB_WRITE_LIMITS.expiryMs);
  gate.tick();
  await flush();
  assert.equal(box.value, undefined, 'not expired at exactly the limit');
  assert.equal(gate.list('main').length, 1);
  advance(1);
  gate.tick();
  assert.deepEqual(await p, { ok: false, error: 'Nobody approved this statement in time.' });
  assert.deepEqual(gate.list('main'), []);
  // The renderer toasts an expiry, so main says which card expired and who asked.
  assert.ok(log.includes('changed:main:expired:worker'));
  assert.ok(!log.includes('changed:main:updated'));
});

test('approve before the card has been up START_DELAY_MS is refused and the card stays', async () => {
  const { gate, log, advance } = make();
  const box = track(gate.request(REQ()));
  const id = gate.list('main')[0].id;
  advance(START_DELAY_MS - 1);
  const before = log.length;
  assert.deepEqual(gate.approve(id), { ok: false, error: 'Too soon to approve: the request just arrived.' });
  await flush();
  assert.equal(box.value, undefined, 'the waiter is not answered');
  assert.equal(gate.list('main').length, 1);
  assert.equal(log.length, before, 'nothing changed');
  advance(1);
  assert.deepEqual(gate.approve(id), { ok: true });
  await flush();
  assert.deepEqual(box.value, { ok: true });
});

test('deny, abort and an approve past expiry are not reported as expired', async () => {
  const { gate, log, advance } = make();
  void gate.request(REQ());
  gate.deny(gate.list('main')[0].id);
  const ac = new AbortController();
  void gate.request(REQ(), ac.signal);
  ac.abort();
  void gate.request(REQ());
  advance(DB_WRITE_LIMITS.expiryMs + 1);
  gate.approve(gate.list('main')[0].id);
  await flush();
  assert.equal(log.filter((l) => l.includes(':expired')).length, 0);
});

test('expiry: approve after the expiry time but before tick refuses and resolves the waiter', async () => {
  const { gate, advance } = make();
  const p = gate.request(REQ());
  const id = gate.list('main')[0].id;
  advance(600_001);
  assert.deepEqual(gate.approve(id), { ok: false, error: 'Nobody approved this statement in time.' });
  assert.deepEqual(await p, { ok: false, error: 'Nobody approved this statement in time.' });
  assert.deepEqual(gate.list('main'), []);
  assert.deepEqual(gate.approve(id), { ok: false, error: 'No such pending write' });
});

test('no dedupe and a cap of 3 across all sources', async () => {
  const { gate, log } = make();
  const a = track(gate.request(REQ()));
  const b = track(gate.request(REQ()));
  assert.equal(gate.list('main').length, 2, 'identical requests are two cards');
  const c = track(gate.request(REQ({ dataSourceId: 'ds-2', dataSourceName: 'Other' })));
  assert.equal(gate.list('main').length, 3);
  const added = log.filter((l) => l === 'changed:main:added').length;
  assert.deepEqual(await gate.request(REQ({ dataSourceId: 'ds-3' })), {
    ok: false, error: 'Too many database writes are waiting for approval in Argus.',
  });
  assert.equal(gate.list('main').length, 3);
  assert.equal(log.filter((l) => l === 'changed:main:added').length, added, 'no card for the refused one');
  await flush();
  assert.equal(a.value ?? b.value ?? c.value, undefined);
  // A settled card frees a slot.
  gate.deny(gate.list('main')[0].id);
  void gate.request(REQ());
  assert.equal(gate.list('main').length, 3);
});

test('the cap counts cards in every window', async () => {
  const { gate, setTarget } = make();
  void gate.request(REQ());
  setTarget('w2');
  void gate.request(REQ());
  void gate.request(REQ());
  assert.equal(gate.list('main').length, 1);
  assert.equal(gate.list('w2').length, 2);
  assert.equal((await gate.request(REQ())).ok, false);
});

test('rehome moves cards of a closed window to main', async () => {
  const { gate, log, setTarget } = make();
  setTarget('w2');
  void gate.request(REQ());
  const id = gate.list('w2')[0].id;
  assert.ok(log.includes('changed:w2:added'));
  gate.rehome('w2');
  assert.deepEqual(gate.list('w2'), []);
  assert.equal(gate.list('main').length, 1);
  assert.equal(gate.windowOf(id), 'main');
  assert.ok(log.includes('changed:main:updated'));
  const n = log.length;
  gate.rehome('w3'); // nothing there: no event
  assert.equal(log.length, n);
});
