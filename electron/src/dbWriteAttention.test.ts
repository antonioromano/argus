import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PendingDbWriteView } from '@argus/shared';
import { dbWriteChanged } from './dbWriteAttention.js';

const VIEW: PendingDbWriteView = {
  id: '00000000-0000-4000-8000-000000000001', dataSourceName: 'Prod DB', target: 'app (db/app)',
  statement: 'DELETE FROM t', requestedBy: 'worker', receivedAt: 1,
};

function make(appFocused: boolean) {
  const log: string[] = [];
  const changed = dbWriteChanged({
    send: (w, hint) => log.push(`send:${w}:${JSON.stringify(hint ?? null)}`),
    appFocused: () => appFocused,
    requestAttention: () => log.push('attention'),
  });
  return { changed, log };
}

test('a new card in the background asks for attention and never takes focus', () => {
  const { changed, log } = make(false);
  changed('w1', 'added');
  assert.deepEqual(log, ['attention', 'send:w1:null']);
});

test('a new card while Argus is focused only refreshes the window', () => {
  const { changed, log } = make(true);
  changed('w1', 'added');
  assert.deepEqual(log, ['send:w1:null']);
});

test('an expiry carries who asked, so the window can say so', () => {
  const { changed, log } = make(false);
  changed('main', 'expired', VIEW);
  assert.deepEqual(log, [`send:main:${JSON.stringify({ expired: { id: VIEW.id, requestedBy: 'worker' } })}`]);
});

test('settled, withdrawn and rehomed cards only refresh', () => {
  const { changed, log } = make(false);
  changed('main', 'updated');
  assert.deepEqual(log, ['send:main:null']);
});

// Launch cards bring Argus forward (the user just clicked a link); DB write cards are agent-initiated
// and must not: main wires the gate's `changed` through dbWriteChanged, which cannot focus anything.
test('main wires DB write cards through dbWriteChanged, not bringLaunchWindowToFront', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts'), 'utf8');
  const start = src.indexOf('dbWriteGate = createDbWriteGate({');
  assert.ok(start > 0);
  const end = src.indexOf('\n  });', start);
  const block = src.slice(start, end);
  assert.match(block, /changed: dbWriteChanged\(/);
  assert.doesNotMatch(block, /bringLaunchWindowToFront|app\.focus|focusAppWindow\(w\)|showWindow\(/);
  // Any `.focus(` call except the notification's click handler (a user action) is banned.
  assert.doesNotMatch(block.replace(/\(\) => focusAppWindow\(dbWriteGate\?\.windowOf\(view\.id\) \?\? 'main'\)/, ''), /\.focus\(|focusAppWindow\(/);
});
