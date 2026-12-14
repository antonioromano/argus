import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DbConsoleStore } from './DbConsoleStore.js';
import { CONSOLE_TEXT_MAX_BYTES } from '../services/db/limits.js';

const dir = (t: any) => { const d = mkdtempSync(path.join(os.tmpdir(), 'argus-dbc-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test('console store: missing file loads empty', async (t) => {
  assert.deepEqual(await new DbConsoleStore(path.join(dir(t), 'c.json')).load(), {});
});

test('console store: round-trips texts, empty and multi-line included', async (t) => {
  const s = new DbConsoleStore(path.join(dir(t), 'c.json'));
  const texts = { a: 'SELECT 1;\nSELECT 2;', b: '', 'tab-3': 'é 🙂' };
  await s.save(texts);
  assert.deepEqual(await s.load(), texts);
});

test('console store: drops non-string, over-cap and bad-id entries and backs up', async (t) => {
  const f = path.join(dir(t), 'c.json');
  writeFileSync(f, JSON.stringify({
    ok: 'SELECT 1', num: 42, nil: null, obj: { a: 1 }, 'bad id!': 'x',
    big: 'x'.repeat(CONSOLE_TEXT_MAX_BYTES + 1), edge: 'y'.repeat(CONSOLE_TEXT_MAX_BYTES),
  }));
  const loaded = await new DbConsoleStore(f).load();
  assert.deepEqual(Object.keys(loaded).sort(), ['edge', 'ok']);
  assert.ok(existsSync(`${f}.bak`));
});

test('console store: a non-object file is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 'c.json');
  writeFileSync(f, '["a"]');
  assert.deepEqual(await new DbConsoleStore(f).load(), {});
  assert.equal(readFileSync(`${f}.bak`, 'utf-8'), '["a"]');
});

test('console store: a corrupt file is backed up and loads empty', async (t) => {
  const f = path.join(dir(t), 'c.json');
  writeFileSync(f, '{nope');
  assert.deepEqual(await new DbConsoleStore(f).load(), {});
  assert.equal(readFileSync(`${f}.bak`, 'utf-8'), '{nope');
});

test('console store: text saved under the old character cap still loads (bytes are checked on save)', async (t) => {
  const f = path.join(dir(t), 'c.json');
  const old = '語'.repeat(CONSOLE_TEXT_MAX_BYTES);
  writeFileSync(f, JSON.stringify({ old }));
  assert.deepEqual(await new DbConsoleStore(f).load(), { old });
});
