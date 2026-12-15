import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quitTxPrompt, windowCloseTxPrompt, type OpenDbTx } from './dbTxPrompt.js';

const tx = (dataSourceName: string, windowId: string | null = 'main'): OpenDbTx => ({ dataSourceName, windowId });

test('quit: no open transaction → no dialog', () => {
  assert.equal(quitTxPrompt([]), null);
});

test('quit: one open transaction', () => {
  assert.deepEqual(quitTxPrompt([tx('Local')]), {
    type: 'warning',
    message: 'Quit with 1 open transaction?',
    detail: 'Quitting closes their connections, so MySQL rolls them back:\n\n• Local\n\nCancel to commit them first.',
    buttons: ['Cancel', 'Roll Back and Quit'],
    defaultId: 0,
    cancelId: 0,
  });
});

test('quit: three open transactions, every window counted', () => {
  const p = quitTxPrompt([tx('A'), tx('B', 'w1'), tx('C', null)]);
  assert.equal(p?.message, 'Quit with 3 open transactions?');
  assert.equal(p?.detail, 'Quitting closes their connections, so MySQL rolls them back:\n\n• A\n• B\n• C\n\nCancel to commit them first.');
});

test('quit: twelve open transactions list ten names, then "…and 2 more"', () => {
  const open = Array.from({ length: 12 }, (_, i) => tx(`db${i + 1}`));
  const p = quitTxPrompt(open);
  assert.equal(p?.message, 'Quit with 12 open transactions?');
  const names = open.slice(0, 10).map((o) => `• ${o.dataSourceName}`).join('\n');
  assert.equal(p?.detail, `Quitting closes their connections, so MySQL rolls them back:\n\n${names}\n…and 2 more\n\nCancel to commit them first.`);
});

test('window close: counts only that window\'s transactions', () => {
  const open = [tx('A', 'w1'), tx('B', 'w2'), tx('C', 'w1'), tx('D', null)];
  assert.deepEqual(windowCloseTxPrompt(open, 'w1'), {
    type: 'warning',
    message: 'Close this window with 2 open transactions?',
    detail: 'They stay open, holding their locks, until you commit or roll them back from their console:\n\n• A\n• C',
    buttons: ['Cancel', 'Close Window'],
    defaultId: 0,
    cancelId: 0,
  });
  assert.equal(windowCloseTxPrompt(open, 'w2')?.message, 'Close this window with 1 open transaction?');
});

test('window close: the main window also counts the unowned ones', () => {
  const p = windowCloseTxPrompt([tx('A', 'main'), tx('B', 'w1'), tx('C', null)], 'main');
  assert.equal(p?.message, 'Close this window with 2 open transactions?');
  assert.equal(p?.detail, 'They stay open, holding their locks, until you commit or roll them back from their console:\n\n• A\n• C');
});

test('window close: none for that window → no dialog', () => {
  assert.equal(windowCloseTxPrompt([], 'main'), null);
  assert.equal(windowCloseTxPrompt([tx('A', 'w1'), tx('B', null)], 'w2'), null);
});

test('window close: more than ten list ten names, then the rest as a count', () => {
  const open = Array.from({ length: 11 }, (_, i) => tx(`db${i + 1}`, 'w1'));
  assert.match(windowCloseTxPrompt(open, 'w1')?.detail ?? '', /• db10\n…and 1 more$/);
});
