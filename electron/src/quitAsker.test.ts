import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MessageBoxReturnValue } from 'electron';
import { createQuitAsker } from './quitAsker.js';

function harness(answer: () => Promise<MessageBoxReturnValue>, reminderUp = false) {
  const calls = { resets: 0, parentless: [] as boolean[] };
  const asker = createQuitAsker({
    show: (_opts, parentless) => { calls.parentless.push(parentless); return answer(); },
    closeReminderUp: () => reminderUp,
    resetQuit: () => { calls.resets++; },
  });
  return { asker, calls };
}
const reply = (response: number, checkboxChecked = false) => async (): Promise<MessageBoxReturnValue> => ({ response, checkboxChecked });

test('Cancel resets the quit flags and does not go on', async () => {
  const { asker, calls } = harness(reply(0));
  assert.deepEqual(await asker.ask({ message: 'm' }), { go: false, checkboxChecked: false });
  assert.equal(calls.resets, 1);
  assert.equal(asker.asking, false);
});

test('the second button goes on, keeps the flags, and passes the checkbox through', async () => {
  const { asker, calls } = harness(reply(1, true));
  assert.deepEqual(await asker.ask({ message: 'm' }), { go: true, checkboxChecked: true });
  assert.equal(calls.resets, 0);
});

test('asking is set while the dialog is up and cleared after', async () => {
  let release!: (r: MessageBoxReturnValue) => void;
  const { asker } = harness(() => new Promise((r) => { release = r; }));
  const pending = asker.ask({ message: 'm' });
  assert.equal(asker.asking, true);
  release({ response: 1, checkboxChecked: false });
  await pending;
  assert.equal(asker.asking, false);
});

test('a failing dialog lets quit go on and never strands asking', async () => {
  const { asker, calls } = harness(async () => { throw new Error('boom'); });
  const orig = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await asker.ask({ message: 'm' }), { go: true, checkboxChecked: false });
  } finally {
    console.error = orig;
  }
  assert.equal(asker.asking, false);
  assert.equal(calls.resets, 0);
});

test('with a window-close reminder up the quit dialog is shown without a parent window', async () => {
  const up = harness(reply(1), true);
  await up.asker.ask({ message: 'm' });
  const down = harness(reply(1), false);
  await down.asker.ask({ message: 'm' });
  assert.deepEqual([up.calls.parentless, down.calls.parentless], [[true], [false]]);
});
