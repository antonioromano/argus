import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DbTabStore } from '../../persistence/DbTabStore.js';
import { DbTabService } from './DbTabService.js';

function setup(t: any) {
  const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbts-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const file = path.join(d, 'dbtabs.json');
  let n = 0; let changes = 0;
  const mk = () => new DbTabService({ store: new DbTabStore(file), newId: () => `t${++n}`, now: () => 1000 + n, onChange: () => { changes++; } });
  return { svc: mk(), mk, file, changes: () => changes };
}
const tbl = (dataSourceId = 'ds1', table = 'users') => ({ dataSourceId, kind: 'table' as const, schema: 'app', table });
const con = (dataSourceId = 'ds1') => ({ dataSourceId, kind: 'console' as const });

test('opening the same table twice returns the existing tab', async (t) => {
  const { svc } = setup(t); await svc.ready();
  const a = await svc.open(tbl(), true);
  const b = await svc.open(tbl(), true);
  assert.ok(a.ok && b.ok);
  assert.equal(a.created, true); assert.equal(b.created, false);
  assert.equal(a.tab.id, b.tab.id);
  assert.equal(a.tab.title, 'users');
  assert.equal(svc.list().length, 1);
});

test('same table on another data source is a separate tab', async (t) => {
  const { svc } = setup(t); await svc.ready();
  await svc.open(tbl('ds1'), true); await svc.open(tbl('ds2'), true);
  assert.equal(svc.list().length, 2);
});

test('console tabs number per data source and reuse the lowest free number', async (t) => {
  const { svc } = setup(t); await svc.ready();
  const c1 = await svc.open(con(), true); const c2 = await svc.open(con(), true); const c3 = await svc.open(con(), true);
  const o1 = await svc.open(con('ds2'), true);
  assert.ok(c1.ok && c2.ok && c3.ok && o1.ok);
  assert.deepEqual([c1, c2, c3, o1].map((r) => r.ok && r.tab.title), ['Console 1', 'Console 2', 'Console 3', 'Console 1']);
  assert.ok(c1.created && c2.created);
  await svc.close(c2.tab.id);
  const c4 = await svc.open(con(), true);
  assert.ok(c4.ok); assert.equal(c4.tab.title, 'Console 2');
});

test('unknown data source is 404', async (t) => {
  const { svc } = setup(t); await svc.ready();
  assert.deepEqual(await svc.open(tbl(), false), { ok: false, status: 404, error: 'Data source not found.' });
});

test('invalid requests are 400', async (t) => {
  const { svc } = setup(t); await svc.ready();
  for (const req of [
    { dataSourceId: 'ds1', kind: 'table' }, { dataSourceId: 'ds1', kind: 'table', schema: 'a' },
    { dataSourceId: 'ds1', kind: 'table', table: 't' }, { dataSourceId: 'ds1', kind: 'table', schema: 'a', table: 'x'.repeat(65) },
    { dataSourceId: 'ds1', kind: 'weird' }, { dataSourceId: '', kind: 'console' },
  ]) {
    const r = await svc.open(req as any, true);
    assert.ok(!r.ok && r.status === 400, JSON.stringify(req));
  }
  assert.equal(svc.list().length, 0);
});

test('close unknown returns false; close known removes', async (t) => {
  const { svc } = setup(t); await svc.ready();
  assert.equal(await svc.close('nope'), false);
  const a = await svc.open(tbl(), true); assert.ok(a.ok);
  assert.equal(await svc.close(a.tab.id), true);
  assert.equal(svc.list().length, 0);
});

test('removeForDataSource drops only that source', async (t) => {
  const { svc } = setup(t); await svc.ready();
  await svc.open(tbl('ds1'), true); await svc.open(con('ds1'), true); await svc.open(tbl('ds2'), true);
  await svc.removeForDataSource('ds1');
  assert.deepEqual(svc.list().map((x) => x.dataSourceId), ['ds2']);
});

test('onChange fires after each persisted change, not on no-ops', async (t) => {
  const { svc, changes } = setup(t); await svc.ready();
  const a = await svc.open(tbl(), true); assert.ok(a.ok);
  assert.equal(changes(), 1);
  await svc.open(tbl(), true); assert.equal(changes(), 1);
  await svc.close('nope'); assert.equal(changes(), 1);
  await svc.close(a.tab.id); assert.equal(changes(), 2);
  await svc.removeForDataSource('none'); assert.equal(changes(), 2);
  await svc.open(con(), true); await svc.removeForDataSource('ds1');
  assert.equal(changes(), 4);
});

test('tabs persist across restart; concurrent opens serialize', async (t) => {
  const { svc, mk } = setup(t); await svc.ready();
  await Promise.all([svc.open(con(), true), svc.open(con(), true), svc.open(tbl(), true)]);
  assert.deepEqual(svc.list().map((x) => x.title).sort(), ['Console 1', 'Console 2', 'users']);
  const again = mk(); await again.ready();
  assert.equal(again.list().length, 3);
});
