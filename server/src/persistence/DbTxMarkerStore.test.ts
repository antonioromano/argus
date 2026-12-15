import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DbTxMarkerStore, type DbTxMarker } from './DbTxMarkerStore.js';

const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbtx-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const M = (tabId: string, over: Partial<DbTxMarker> = {}): DbTxMarker => ({ tabId, dataSourceName: 'Shop', since: 1000, ...over });

test('DbTxMarkerStore: a missing file loads empty', (t) => {
  assert.deepEqual(new DbTxMarkerStore(path.join(dir(t), 'dbtx.json')).load(), []);
});

test('DbTxMarkerStore: markers round-trip', async (t) => {
  const s = new DbTxMarkerStore(path.join(dir(t), 'dbtx.json'));
  await s.save([M('a'), M('b', { dataSourceName: 'Prod', since: 2000 })]);
  assert.deepEqual(s.load(), [M('a'), M('b', { dataSourceName: 'Prod', since: 2000 })]);
  await s.save([]);
  assert.deepEqual(s.load(), []);
});

test('DbTxMarkerStore: a corrupt or non-array file loads empty', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const f = path.join(dir(t), 'dbtx.json');
  writeFileSync(f, '{not json');
  assert.deepEqual(new DbTxMarkerStore(f).load(), []);
  assert.equal(warn.mock.callCount(), 1);
  writeFileSync(f, JSON.stringify({ tabId: 'a' }));
  assert.deepEqual(new DbTxMarkerStore(f).load(), []);
});

test('DbTxMarkerStore: invalid entries are dropped, and only the marker keys reach disk', async (t) => {
  const f = path.join(dir(t), 'dbtx.json');
  writeFileSync(f, JSON.stringify([M('ok'), M('', {}), M('n', { dataSourceName: 42 as never }), M('s', { since: 'x' as never }), null, 7]));
  assert.deepEqual(new DbTxMarkerStore(f).load(), [M('ok')]);
  const s = new DbTxMarkerStore(f);
  await s.save([{ ...M('a'), sql: 'UPDATE t SET x = 1' } as DbTxMarker]);
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf-8')), [M('a')]);
});
