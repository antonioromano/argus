import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbTab } from '@argus/shared';
import type { DbConsoleStore } from '../../persistence/DbConsoleStore.js';
import { ConsoleTextService, CONSOLE_TEXT_MESSAGES } from './ConsoleTextService.js';
import { CONSOLE_TEXT_MAX_BYTES } from './limits.js';

function setup(initial: Record<string, string> = {}) {
  let disk: Record<string, string> = { ...initial };
  const saves: Array<Record<string, string>> = [];
  let changes = 0;
  let failNext = false;
  const store = {
    load: async () => ({ ...disk }),
    save: async (t: Record<string, string>) => {
      if (failNext) { failNext = false; throw new Error('disk full'); }
      saves.push({ ...t }); disk = { ...t };
    },
  } as unknown as DbConsoleStore;
  const svc = new ConsoleTextService({ store, onChange: () => { changes++; } });
  return { svc, saves, disk: () => disk, changes: () => changes, failNextSave: () => { failNext = true; } };
}

test('console text: get returns stored text and no owner', async () => {
  const h = setup({ t1: 'SELECT 1' });
  await h.svc.ready();
  assert.deepEqual(h.svc.get('t1'), { text: 'SELECT 1', owner: null });
  assert.deepEqual(h.svc.get('t2'), { text: '', owner: null });
});

test('console text: first save claims the console and persists', async () => {
  const h = setup();
  await h.svc.ready();
  assert.deepEqual(await h.svc.save('t1', 'w1', 'SELECT 1'), { ok: true });
  assert.equal(h.svc.ownerOf('t1'), 'w1');
  assert.deepEqual(h.svc.owners(), { t1: 'w1' });
  assert.deepEqual(h.disk(), { t1: 'SELECT 1' });
  assert.equal(h.changes(), 1);
  // The owner saving again changes no ownership.
  await h.svc.save('t1', 'w1', 'SELECT 2');
  assert.equal(h.changes(), 1);
  assert.deepEqual(h.svc.get('t1'), { text: 'SELECT 2', owner: 'w1' });
});

test('console text: save from a non-owner is 409 and keeps the text', async () => {
  const h = setup();
  await h.svc.save('t1', 'w1', 'mine');
  assert.deepEqual(await h.svc.save('t1', 'w2', 'theirs'), { ok: false, status: 409, error: CONSOLE_TEXT_MESSAGES.otherWindow });
  assert.equal(CONSOLE_TEXT_MESSAGES.otherWindow, 'This console is open in another window.');
  assert.equal(h.svc.get('t1').text, 'mine');
});

test('console text: claim moves ownership and fires onChange only on a change', async () => {
  const h = setup();
  await h.svc.save('t1', 'w1', 'a');
  const before = h.changes();
  h.svc.claim('t1', 'w2');
  assert.equal(h.svc.ownerOf('t1'), 'w2');
  assert.equal(h.changes(), before + 1);
  h.svc.claim('t1', 'w2');
  assert.equal(h.changes(), before + 1);
  assert.deepEqual(await h.svc.save('t1', 'w1', 'late'), { ok: false, status: 409, error: CONSOLE_TEXT_MESSAGES.otherWindow });
  assert.deepEqual(await h.svc.save('t1', 'w2', 'b'), { ok: true });
});

test('console text: a claim made while a save waits wins (ownership checked inside the queue)', async () => {
  const h = setup();
  await h.svc.save('t1', 'w1', 'a');
  const p = h.svc.save('t1', 'w1', 'stale');
  h.svc.claim('t1', 'w2');
  assert.deepEqual(await p, { ok: false, status: 409, error: CONSOLE_TEXT_MESSAGES.otherWindow });
  assert.equal(h.svc.get('t1').text, 'a');
});

test('console text: 413 at CONSOLE_TEXT_MAX_BYTES + 1, and no claim', async () => {
  const h = setup();
  assert.deepEqual(await h.svc.save('t1', 'w1', 'x'.repeat(CONSOLE_TEXT_MAX_BYTES + 1)),
    { ok: false, status: 413, error: CONSOLE_TEXT_MESSAGES.tooLong });
  assert.equal(CONSOLE_TEXT_MESSAGES.tooLong, 'This console is too long to save (256 KB at most).');
  assert.equal(h.svc.ownerOf('t1'), undefined);
  assert.equal(h.saves.length, 0);
  assert.deepEqual(await h.svc.save('t1', 'w1', 'x'.repeat(CONSOLE_TEXT_MAX_BYTES)), { ok: true });
});

test('console text: writes are serialized in call order', async () => {
  const h = setup();
  await Promise.all([h.svc.save('t1', 'w1', '1'), h.svc.save('t1', 'w1', '2'), h.svc.save('t2', 'w1', '3')]);
  assert.deepEqual(h.saves.map((s) => s.t1), ['1', '2', '2']);
  assert.deepEqual(h.disk(), { t1: '2', t2: '3' });
});

test('console text: a failed write rejects, keeps memory as it was, and does not block the next', async () => {
  const h = setup();
  await h.svc.save('t1', 'w1', 'a');
  h.failNextSave();
  await assert.rejects(h.svc.save('t1', 'w1', 'b'), /disk full/);
  assert.equal(h.svc.get('t1').text, 'a');
  assert.deepEqual(await h.svc.save('t1', 'w1', 'c'), { ok: true });
});

test('console text: remove drops the text and the owner', async () => {
  const h = setup({ t1: 'a', t2: 'b' });
  await h.svc.save('t1', 'w1', 'a2');
  const before = h.changes();
  await h.svc.remove('t1');
  assert.deepEqual(h.svc.get('t1'), { text: '', owner: null });
  assert.deepEqual(h.svc.owners(), {});
  assert.deepEqual(h.disk(), { t2: 'b' });
  assert.equal(h.changes(), before + 1);
  const saves = h.saves.length;
  await h.svc.remove('nope');
  assert.equal(h.saves.length, saves);
});

test('console text: owners() is a copy', async () => {
  const h = setup();
  h.svc.claim('t1', 'w1');
  const o = h.svc.owners();
  o.t1 = 'evil';
  assert.equal(h.svc.ownerOf('t1'), 'w1');
});

test('console text: the cap counts UTF-8 bytes, not characters', async () => {
  const h = setup();
  const third = Math.floor(CONSOLE_TEXT_MAX_BYTES / 3);
  assert.deepEqual(await h.svc.save('t1', 'w1', '€'.repeat(third + 1)), { ok: false, status: 413, error: CONSOLE_TEXT_MESSAGES.tooLong });
  assert.deepEqual(await h.svc.save('t1', 'w1', '€'.repeat(third)), { ok: true });
});

/** A ConsoleTextService that knows the open tabs (as the wiring builds it). */
function withTabs(initial: Record<string, string>, consoles: string[]) {
  let disk: Record<string, string> = { ...initial };
  let live: DbTab[] = consoles.map((id) => ({ id, dataSourceId: 'ds', kind: 'console', title: id, createdAt: 0 }));
  let gate: Promise<void> | null = null;
  const store = {
    load: async () => ({ ...disk }),
    save: async (t: Record<string, string>) => { if (gate) await gate; disk = { ...t }; },
  } as unknown as DbConsoleStore;
  const svc = new ConsoleTextService({ store, tabs: { ready: async () => {}, list: () => live } });
  return {
    svc,
    disk: () => disk,
    setTabs: (ids: string[]) => { live = live.filter((t) => ids.includes(t.id)); },
    hold: () => { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; },
  };
}

test('console text: ready() drops text of consoles that are no longer open', async () => {
  const h = withTabs({ t1: 'SELECT 1', gone: 'SELECT 2' }, ['t1']);
  await h.svc.ready();
  assert.deepEqual(h.svc.get('gone'), { text: '', owner: null });
  assert.deepEqual(h.disk(), { t1: 'SELECT 1' });
});

test('console text: sweep() drops the text and owner of every closed console', async () => {
  const h = withTabs({}, ['t1', 't2']);
  await h.svc.save('t1', 'w1', 'A');
  await h.svc.save('t2', 'w1', 'B');
  h.setTabs(['t2']);
  await h.svc.sweep();
  assert.deepEqual(h.disk(), { t2: 'B' });
  assert.deepEqual(h.svc.owners(), { t2: 'w1' });
});

test('console text: a save queued behind a tab close does not bring its text back', async () => {
  const h = withTabs({}, ['t1']);
  await h.svc.ready();
  const release = h.hold();
  const first = h.svc.save('t1', 'w1', 'A');
  const late = h.svc.save('t1', 'w1', 'B'); // the PUT passed its route check before the DELETE
  h.setTabs([]);
  const removed = h.svc.remove('t1');
  release();
  await first;
  assert.deepEqual(await late, { ok: false, status: 404, error: CONSOLE_TEXT_MESSAGES.notFound });
  await removed;
  assert.deepEqual(h.disk(), {});
  assert.deepEqual(h.svc.owners(), {});
});
