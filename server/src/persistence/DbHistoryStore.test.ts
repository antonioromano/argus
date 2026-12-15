import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DbHistoryEntry } from '@argus/shared';
import { DbHistoryStore } from './DbHistoryStore.js';

const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbh-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const E = (id: string, over: Record<string, unknown> = {}): DbHistoryEntry => ({
  id, dataSourceId: 'ds-1', at: 1, source: 'agent', sessionId: 's1', sessionName: 'Session 1',
  sql: 'SELECT 1', kind: 'read', outcome: 'ok', rowCount: 1, ...over,
} as DbHistoryEntry);

test('missing file loads empty', async (t) => {
  assert.deepEqual(await new DbHistoryStore(path.join(dir(t), 'h.json')).load(), []);
});

test('round-trips entries with their optional fields', async (t) => {
  const s = new DbHistoryStore(path.join(dir(t), 'h.json'));
  const list = [E('a'), E('b', { kind: 'write', outcome: 'error', rowCount: undefined, affectedRows: 3, error: 'boom' })];
  await s.save(list);
  assert.deepEqual(await s.load(), [
    E('a'),
    { id: 'b', dataSourceId: 'ds-1', at: 1, source: 'agent', sessionId: 's1', sessionName: 'Session 1', sql: 'SELECT 1', kind: 'write', outcome: 'error', affectedRows: 3, error: 'boom' },
  ]);
});

test('invalid entries are dropped and the file is backed up', async (t) => {
  const f = path.join(dir(t), 'h.json');
  writeFileSync(f, JSON.stringify([
    E('ok'), E('bad id!'), E('ds', { dataSourceId: '' }), E('at', { at: 'x' }), E('src', { source: 'console' }),
    E('k', { kind: 'nope' }), E('o', { outcome: 'maybe' }), E('sql', { sql: 42 }), E('rc', { rowCount: 'x' }),
    E('ar', { affectedRows: Infinity }), E('er', { error: 7 }), E('sn', { sessionName: null }), 42, null,
  ]));
  const s = new DbHistoryStore(f);
  assert.deepEqual((await s.load()).map((x) => x.id), ['ok']);
  assert.ok(existsSync(`${f}.bak`));
});

test('corrupt file is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 'h.json');
  writeFileSync(f, '{nope');
  assert.deepEqual(await new DbHistoryStore(f).load(), []);
  assert.equal(readFileSync(`${f}.bak`, 'utf-8'), '{nope');
});

test('a file that is not an array is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 'h.json');
  writeFileSync(f, '{"a":1}');
  assert.deepEqual(await new DbHistoryStore(f).load(), []);
  assert.ok(existsSync(`${f}.bak`));
});

test('save strips unknown fields', async (t) => {
  const f = path.join(dir(t), 'h.json');
  await new DbHistoryStore(f).save([E('a', { password: 'hunter2' })]);
  assert.ok(!readFileSync(f, 'utf-8').includes('hunter2'));
});
