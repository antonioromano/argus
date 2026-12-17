import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DbTab } from '@argus/shared';
import { DbTabStore } from './DbTabStore.js';

const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbt-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const T = (id: string, over: Record<string, unknown> = {}): DbTab => ({
  id, dataSourceId: 'ds-1', kind: 'table', title: 'users', schema: 'app', table: 'users', createdAt: 1, ...over,
} as DbTab);

test('missing file loads empty', async (t) => {
  assert.deepEqual(await new DbTabStore(path.join(dir(t), 't.json')).load(), []);
});

test('round-trips table and console tabs', async (t) => {
  const s = new DbTabStore(path.join(dir(t), 't.json'));
  const list = [T('a'), T('b', { kind: 'console', title: 'Console 1', schema: undefined, table: undefined })];
  await s.save(list);
  assert.deepEqual(await s.load(), [T('a'), { id: 'b', dataSourceId: 'ds-1', kind: 'console', title: 'Console 1', createdAt: 1 }]);
});

test('drops invalid entries and backs up', async (t) => {
  const f = path.join(dir(t), 't.json');
  writeFileSync(f, JSON.stringify([
    T('ok'), T('bad id!'), T('k', { kind: 'nope' }), T('ns', { schema: undefined }), T('nt', { table: undefined }),
    T('long', { title: 'x'.repeat(65) }), T('lt', { table: 'x'.repeat(65) }), T('ds', { dataSourceId: '' }), 42, null,
  ]));
  const s = new DbTabStore(f);
  assert.deepEqual((await s.load()).map((x) => x.id), ['ok']);
  assert.ok(existsSync(`${f}.bak`));
});

test('corrupt file is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 't.json');
  writeFileSync(f, '{nope');
  assert.deepEqual(await new DbTabStore(f).load(), []);
  assert.equal(readFileSync(`${f}.bak`, 'utf-8'), '{nope');
});

test('save strips unknown fields', async (t) => {
  const f = path.join(dir(t), 't.json');
  await new DbTabStore(f).save([T('a', { password: 'hunter2' })]);
  assert.ok(!readFileSync(f, 'utf-8').includes('hunter2'));
});
