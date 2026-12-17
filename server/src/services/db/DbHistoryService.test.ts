import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DbHistoryEntry } from '@argus/shared';
import { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import { DbHistoryService } from './DbHistoryService.js';
import { DB_HISTORY_ERROR_MAX_CHARS, DB_HISTORY_MAX_PER_SOURCE, DB_HISTORY_SQL_MAX_CHARS } from './limits.js';

const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbhs-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
type Input = Omit<DbHistoryEntry, 'id' | 'at'>;
const I = (over: Partial<Input> = {}): Input => ({
  dataSourceId: 'A', source: 'agent', sessionId: 's1', sessionName: 'Session 1', sql: 'SELECT 1', kind: 'read', outcome: 'ok', ...over,
});

function make(t: any) {
  const file = path.join(dir(t), 'dbhistory.json');
  let n = 0;
  let clock = 1000;
  const svc = new DbHistoryService({ store: new DbHistoryStore(file), newId: () => `h-${++n}`, now: () => ++clock });
  return { svc, file, reload: () => new DbHistoryService({ store: new DbHistoryStore(file) }) };
}

test('append caps per data source', async (t) => {
  const { svc, reload } = make(t);
  await svc.ready();
  for (let i = 0; i < 502; i++) await svc.append(I({ sql: `SELECT ${i}` }));
  await svc.append(I({ dataSourceId: 'B' }));
  const a = svc.list('A', 1000);
  assert.equal(a.length, DB_HISTORY_MAX_PER_SOURCE);
  assert.equal(a[0].sql, 'SELECT 501', 'newest first');
  assert.equal(a[a.length - 1].sql, 'SELECT 2', 'the two oldest went');
  assert.equal(svc.list('B').length, 1);
  const again = reload();
  await again.ready();
  assert.equal(again.list('A', 1000).length, DB_HISTORY_MAX_PER_SOURCE);
  assert.equal(again.list('B').length, 1);
});

test('list defaults to 200 entries and honours a smaller limit', async (t) => {
  const { svc } = make(t);
  await svc.ready();
  for (let i = 0; i < 205; i++) await svc.append(I({ sql: `SELECT ${i}` }));
  assert.equal(svc.list('A').length, 200);
  assert.deepEqual(svc.list('A', 2).map((e) => e.sql), ['SELECT 204', 'SELECT 203']);
  assert.deepEqual(svc.list('nobody'), []);
});

test('append stamps id and time', async (t) => {
  const { svc } = make(t);
  await svc.append(I());
  const [e] = svc.list('A');
  assert.equal(e.id, 'h-1');
  assert.equal(e.at, 1001);
});

test('append truncates sql and error', async (t) => {
  const { svc } = make(t);
  await svc.append(I({ sql: 'x'.repeat(DB_HISTORY_SQL_MAX_CHARS + 50), outcome: 'error', error: 'e'.repeat(DB_HISTORY_ERROR_MAX_CHARS + 50) }));
  const [e] = svc.list('A');
  assert.equal(e.sql.length, DB_HISTORY_SQL_MAX_CHARS);
  assert.equal(e.error?.length, DB_HISTORY_ERROR_MAX_CHARS);
  assert.equal(DB_HISTORY_ERROR_MAX_CHARS, 1000);
});

test('append redacts password literals', async (t) => {
  const { svc, file } = make(t);
  const cases: Array<[string, string]> = [
    ["CREATE USER u IDENTIFIED BY 'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
    ['ALTER USER u IDENTIFIED BY "p4ss"', "ALTER USER u IDENTIFIED BY '***'"],
    ["SET PASSWORD = PASSWORD('p4ss')", "SET PASSWORD = PASSWORD('***')"],
  ];
  for (const [sql] of cases) await svc.append(I({ sql }));
  assert.deepEqual(svc.list('A').map((e) => e.sql).reverse(), cases.map(([, out]) => out));
  assert.ok(!readFileSync(file, 'utf-8').includes('p4ss'));
});

test('append redacts the error text too', async (t) => {
  const { svc, file } = make(t);
  await svc.append(I({ sql: "CREATE USER u IDENTIFIED BY 'p4ss'", outcome: 'error', error: "near 'IDENTIFIED BY 'p4ss''" }));
  assert.ok(!readFileSync(file, 'utf-8').includes('p4ss'));
});

test('redaction runs before truncation: a cut never leaves half a secret', async (t) => {
  const { svc, file } = make(t);
  // The literal straddles the cut: redacted first, so nothing of it survives.
  const pad = 'x'.repeat(DB_HISTORY_SQL_MAX_CHARS - 30);
  await svc.append(I({ sql: `${pad} IDENTIFIED BY '${'p4ss'.repeat(20)}'` }));
  const [e] = svc.list('A');
  assert.ok(e.sql.length <= DB_HISTORY_SQL_MAX_CHARS);
  assert.ok(!readFileSync(file, 'utf-8').includes('p4ss'));
});

test('appends are serialized', async (t) => {
  const { svc, reload } = make(t);
  await Promise.all(Array.from({ length: 20 }, (_, i) => svc.append(I({ sql: `SELECT ${i}`, dataSourceId: i % 2 ? 'A' : 'B' }))));
  assert.equal(svc.list('A').length + svc.list('B').length, 20);
  const again = reload();
  await again.ready();
  const all = [...again.list('A'), ...again.list('B')].map((e) => e.sql).sort();
  assert.deepEqual(all, Array.from({ length: 20 }, (_, i) => `SELECT ${i}`).sort());
});

test('a failed save rejects that append but later ones still persist', async (t) => {
  const file = path.join(dir(t), 'h.json');
  const store = new DbHistoryStore(file);
  let fail = true;
  const real = store.save.bind(store);
  store.save = async (e) => { if (fail) { fail = false; throw new Error('disk full'); } return real(e); };
  const svc = new DbHistoryService({ store });
  await assert.rejects(svc.append(I({ sql: 'SELECT 1' })), /disk full/);
  await svc.append(I({ sql: 'SELECT 2' }));
  assert.deepEqual(svc.list('A').map((e) => e.sql), ['SELECT 2']);
});

test('removeForDataSource drops only that source', async (t) => {
  const { svc, reload } = make(t);
  await svc.append(I());
  await svc.append(I({ dataSourceId: 'B' }));
  await svc.append(I());
  await svc.removeForDataSource('A');
  assert.deepEqual(svc.list('A'), []);
  assert.equal(svc.list('B').length, 1);
  const again = reload();
  await again.ready();
  assert.deepEqual(again.list('A'), []);
  assert.equal(again.list('B').length, 1);
});

test('append keeps only the entry fields: extra keys never reach list()', async (t) => {
  const { svc, file } = make(t);
  await svc.append({ ...I({ rowCount: undefined }), password: 'hunter2', nested: { a: 1 } } as unknown as Parameters<DbHistoryService['append']>[0]);
  const [e] = svc.list('A');
  assert.deepEqual(Object.keys(e).sort(), ['at', 'dataSourceId', 'id', 'kind', 'outcome', 'sessionId', 'sessionName', 'source', 'sql']);
  assert.ok(!readFileSync(file, 'utf-8').includes('hunter2'));
});

test('ready re-applies the per-source cap and the sql and error limits to a loaded file', async (t) => {
  const file = path.join(dir(t), 'h.json');
  const raw = (i: number, ds = 'A', over: Record<string, unknown> = {}) => ({
    id: `e-${ds}-${i}`, dataSourceId: ds, at: i, source: 'agent', sessionId: 's', sessionName: 'S', sql: `SELECT ${i}`, kind: 'read', outcome: 'ok', ...over,
  });
  const entries = [
    ...Array.from({ length: DB_HISTORY_MAX_PER_SOURCE + 3 }, (_, i) => raw(i)),
    raw(0, 'B', { sql: 'y'.repeat(DB_HISTORY_SQL_MAX_CHARS + 10), outcome: 'error', error: 'z'.repeat(DB_HISTORY_ERROR_MAX_CHARS + 10) }),
  ];
  writeFileSync(file, JSON.stringify(entries));
  const svc = new DbHistoryService({ store: new DbHistoryStore(file) });
  await svc.ready();
  const a = svc.list('A', 10_000);
  assert.equal(a.length, DB_HISTORY_MAX_PER_SOURCE);
  assert.equal(a[0].sql, `SELECT ${DB_HISTORY_MAX_PER_SOURCE + 2}`, 'the newest are kept');
  const [b] = svc.list('B');
  assert.equal(b.sql.length, DB_HISTORY_SQL_MAX_CHARS);
  assert.equal(b.error?.length, DB_HISTORY_ERROR_MAX_CHARS);
});

test('prune drops the entries of sources that no longer exist, and writes only when it changed something', async (t) => {
  const file = path.join(dir(t), 'h.json');
  const store = new DbHistoryStore(file);
  let saves = 0;
  const real = store.save.bind(store);
  store.save = async (e) => { saves++; return real(e); };
  const svc = new DbHistoryService({ store });
  await svc.append(I());
  await svc.append(I({ dataSourceId: 'B' }));
  await svc.append(I({ dataSourceId: 'C' }));
  saves = 0;
  await svc.prune(['A', 'C']);
  assert.deepEqual(svc.list('B'), []);
  assert.equal(svc.list('A').length, 1);
  assert.equal(svc.list('C').length, 1);
  assert.equal(saves, 1);
  await svc.prune(['A', 'C', 'D']);
  assert.equal(saves, 1, 'nothing to prune → no write');
  const again = new DbHistoryService({ store: new DbHistoryStore(file) });
  await again.ready();
  assert.deepEqual(again.list('B'), []);
});
