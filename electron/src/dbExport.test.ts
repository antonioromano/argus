import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDialogQueue, dbExportDialogOptions, dialogParent, sshKeyDialogOptions } from './dbExport.js';

test('dbExportDialogOptions: titled Export Data, defaults into Documents, one filter for the extension', () => {
  assert.deepEqual(dbExportDialogOptions('users.csv', 'csv', '/Users/me/Documents'), {
    title: 'Export Data',
    defaultPath: '/Users/me/Documents/users.csv',
    filters: [{ name: 'CSV', extensions: ['csv'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  assert.deepEqual(dbExportDialogOptions('r.md', 'md', '/D').filters, [{ name: 'Markdown', extensions: ['md'] }]);
  assert.deepEqual(dbExportDialogOptions('r.xlsx', 'xlsx', '/D').filters, [{ name: 'Excel Workbook', extensions: ['xlsx'] }]);
  assert.deepEqual(dbExportDialogOptions('r.jsonl', 'jsonl', '/D').filters, [{ name: 'JSON Lines', extensions: ['jsonl'] }]);
});

test('dbExportDialogOptions keeps only the base name of the suggestion', () => {
  assert.equal(dbExportDialogOptions('../../etc/passwd.csv', 'csv', '/Users/me/Documents').defaultPath, '/Users/me/Documents/passwd.csv');
});

test('createDialogQueue opens one dialog at a time, each with its own answer', async () => {
  const run = createDialogQueue();
  const log: string[] = [];
  let release!: () => void;
  const first = run(() => new Promise<string>((r) => { log.push('open 1'); release = () => { log.push('close 1'); r('a'); }; }));
  const second = run(async () => { log.push('open 2'); return 'b'; });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['open 1']);
  release();
  assert.equal(await first, 'a');
  assert.equal(await second, 'b');
  assert.deepEqual(log, ['open 1', 'close 1', 'open 2']);
  // A failed dialog does not block the next one.
  await assert.rejects(run(async () => { throw new Error('boom'); }));
  assert.equal(await run(async () => 'c'), 'c');
});

test('dialogParent: the requesting window, else the focused one, else none', () => {
  const a = { id: 'a' };
  const f = { id: 'focused' };
  const lookup = (id: string) => (id === 'main' ? a : null);
  assert.equal(dialogParent('main', lookup, () => f), a);
  assert.equal(dialogParent('gone', lookup, () => f), f, 'closed since: the focused window');
  assert.equal(dialogParent(undefined, lookup, () => f), f);
  assert.equal(dialogParent(undefined, lookup, () => null), null);
});

test('sshKeyDialogOptions: one file, dotfiles shown, opens in ~/.ssh', () => {
  assert.deepEqual(sshKeyDialogOptions('/Users/me'), {
    title: 'Choose Private Key File',
    defaultPath: '/Users/me/.ssh',
    properties: ['openFile', 'showHiddenFiles'],
  });
});
