import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DbHistoryEntry } from '@argus/shared';
import { DbHistoryStore } from '../../persistence/DbHistoryStore.js';
import { DbHistoryService, redactSqlSecrets } from './DbHistoryService.js';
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

test('redactSqlSecrets: each pattern, escaped quotes, other strings untouched', () => {
  const cases: Array<[string, string]> = [
    ["CREATE USER u IDENTIFIED BY 'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
    ['ALTER USER u IDENTIFIED BY "p4ss"', "ALTER USER u IDENTIFIED BY '***'"],
    ["create user u identified with caching_sha2_password by 'p4ss'", "create user u identified with caching_sha2_password by '***'"],
    ["SET PASSWORD = PASSWORD('p4ss')", "SET PASSWORD = PASSWORD('***')"],
    ["SET PASSWORD = 'p4ss'", "SET PASSWORD = '***'"],
    ["SET PASSWORD FOR 'u'@'%' = 'p4ss'", "SET PASSWORD FOR 'u'@'%' = '***'"],
    ["set password for u = \"p4ss\"", "set password for u = '***'"],
    ["CHANGE MASTER TO MASTER_USER='r', MASTER_PASSWORD='p4ss'", "CHANGE MASTER TO MASTER_USER='r', MASTER_PASSWORD='***'"],
    ["CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD = 'p4ss'", "CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD = '***'"],
    ["ALTER USER u IDENTIFIED BY 'new' REPLACE 'p4ss'", "ALTER USER u IDENTIFIED BY '***' REPLACE '***'"],
    // Escaped quotes inside the literal: nothing after the escape leaks.
    ["CREATE USER u IDENTIFIED BY 'a\\'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
    ["CREATE USER u IDENTIFIED BY 'a''p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
    ['ALTER USER u IDENTIFIED BY "a""p4ss"', "ALTER USER u IDENTIFIED BY '***'"],
    ["SET PASSWORD = 'a''p4ss'", "SET PASSWORD = '***'"],
    ["SET PASSWORD = PASSWORD('a\\'p4ss')", "SET PASSWORD = PASSWORD('***')"],
    // Other quoted strings stay as they are.
    ["SELECT 'hello', \"world\" FROM t WHERE name = 'bob'", "SELECT 'hello', \"world\" FROM t WHERE name = 'bob'"],
    ["CREATE USER u IDENTIFIED BY 'p4ss'; SELECT 'keep'", "CREATE USER u IDENTIFIED BY '***'; SELECT 'keep'"],
  ];
  for (const [sql, out] of cases) {
    const got = redactSqlSecrets(sql);
    assert.equal(got, out, sql);
    assert.ok(!got.includes('p4ss'), sql);
  }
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
