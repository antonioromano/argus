import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { SessionManager } from './SessionManager.js';
import { createDbRendererGate } from '../middleware/dbRendererGate.js';

process.env.ARGUS_PTY_BACKEND = 'tmux';

const cfg = (defaultRunMode?: 'persistent' | 'direct') => ({
  load: async () => ({ defaultAgent: 'claude', customAgents: [], agentFlags: {}, ...(defaultRunMode ? { defaultRunMode } : {}) }),
  save: async () => {},
}) as any;

function fakeBackend(kind: string, persistent: boolean) {
  const log: string[] = [];
  const spawnOpts: any[] = [];
  const pty = () => ({
    pid: 1, cols: 120, rows: 30, process: 'x', handleFlowControl: false,
    onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
    write: (d: string) => log.push(`write:${d}`), resize() {}, clear() {}, kill() {}, pause() {}, resume() {},
  });
  return {
    log,
    spawnOpts,
    b: {
      kind, isPersistent: () => persistent,
      spawn: (o: any) => { log.push(`spawn:${o.sessionId}`); spawnOpts.push(o); return pty(); },
      seedMirror: () => {}, writeWheel: (id: string) => log.push(`wheel:${id}`),
      detach: () => log.push('detach'), stopSession: (id: string) => log.push(`stop:${id}`),
      stopAll: () => log.push('stopAll'), listSurvivors: async () => new Set<string>(),
      isSurvivorDead: () => true, reapOrphans: async () => {},
    },
  };
}

function withBackends(defaultRunMode?: 'persistent' | 'direct') {
  const sm = new SessionManager(os.tmpdir(), cfg(defaultRunMode));
  const persistent = fakeBackend('daemon', true);
  const direct = fakeBackend('direct', false);
  (sm as any).backend = persistent.b;
  (sm as any).directBackend = direct.b;
  (sm as any).persistSessions = async () => {};
  (sm as any).fileWatcher = { watch() {}, stop: async () => {}, stopAll: async () => {} };
  return { sm, persistent, direct };
}

test('a direct session spawns through the direct backend, a persistent one through the app backend', async () => {
  const { sm, persistent, direct } = withBackends();
  const d = await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  const p = await sm.createSession(os.tmpdir(), 'p', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'persistent');
  assert.equal(d.runMode, 'direct');
  assert.equal(p.runMode, 'persistent');
  assert.deepEqual(direct.log, [`spawn:${d.id}`]);
  assert.deepEqual(persistent.log, [`spawn:${p.id}`]);
});

test('with no run mode given, the config default decides', async () => {
  const { sm, direct } = withBackends('direct');
  const s = await sm.createSession(os.tmpdir(), 's', 'claude', []);
  assert.equal(s.runMode, 'direct');
  assert.deepEqual(direct.log, [`spawn:${s.id}`]);
});

test('an unknown run mode falls back to the config default', async () => {
  const { sm } = withBackends();
  const s = await sm.createSession(os.tmpdir(), 's', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'sometimes' as any);
  assert.equal(s.runMode, 'persistent');
});

test('destroy, wheel and restart each go through the session\'s own backend', async () => {
  const { sm, persistent, direct } = withBackends();
  const d = await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  direct.log.length = 0;
  sm.writeToSession(d.id, '\x1b[<64;1;1M');
  await sm.restartSession(d.id);
  await sm.destroySession(d.id);
  assert.ok(direct.log.includes(`wheel:${d.id}`), direct.log.join(','));
  assert.ok(direct.log.includes(`spawn:${d.id}`), direct.log.join(','));
  assert.ok(direct.log.includes(`stop:${d.id}`), direct.log.join(','));
  assert.deepEqual(persistent.log, []);
});

test('Quit & Stop All stops direct agents as well as persistent ones', async () => {
  const { sm, persistent, direct } = withBackends();
  await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  await sm.stopAllAndShutdown();
  assert.ok(persistent.log.includes('stopAll'));
  assert.ok(direct.log.includes('stopAll'));
});

test('a plain quit detaches every session through its own backend (direct agents die, persistent survive)', async () => {
  const { sm, persistent, direct } = withBackends();
  await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  await sm.createSession(os.tmpdir(), 'p', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'persistent');
  direct.log.length = 0; persistent.log.length = 0;
  await sm.shutdown();
  assert.deepEqual(direct.log, ['detach']);
  assert.deepEqual(persistent.log, ['detach']);
});

test('runMode is persisted', async () => {
  const { sm } = withBackends();
  let saved: any[] = [];
  (sm as any).store = { save: async (d: any[]) => { saved = d; }, load: async () => [] };
  delete (sm as any).persistSessions; // use the real one against the fake store
  await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  assert.equal(saved[0].runMode, 'direct');
});

async function restoreWith(records: any[]) {
  const ctx = withBackends();
  (ctx.sm as any).store = { load: async () => records, save: async () => {} };
  await ctx.sm.restoreSessions();
  return ctx;
}

const rec = (over: any) => ({
  id: 'r1', name: 'Rebrandly', folderPath: os.tmpdir(), createdAt: '2026-09-01T00:00:00.000Z',
  agentType: 'claude', flags: ['--x'], terminalEngine: 'native', ...over,
});

test('a restored direct session comes back exited, with its metadata, and is not spawned', async () => {
  const { sm, direct, persistent } = await restoreWith([rec({ runMode: 'direct' })]);
  const s = sm.getAllSessions().find((x) => x.id === 'r1')!;
  assert.equal(s.status, 'exited');
  assert.equal(s.runMode, 'direct');
  assert.equal(s.name, 'Rebrandly');
  assert.equal(s.terminalEngine, 'native');
  assert.deepEqual(s.flags, ['--x']);
  assert.deepEqual(direct.log, []);
  assert.deepEqual(persistent.log, []);
});

test('Restart of a restored placeholder spawns through the direct backend', async () => {
  const { sm, direct, persistent } = await restoreWith([rec({ runMode: 'direct' })]);
  await sm.restartSession('r1');
  assert.ok(direct.log.includes('spawn:r1'), direct.log.join(','));
  assert.deepEqual(persistent.log.filter((l) => l.startsWith('spawn')), []);
});

test('input and resize to a restored placeholder are harmless', async () => {
  const { sm, direct, persistent } = await restoreWith([rec({ runMode: 'direct' })]);
  assert.doesNotThrow(() => sm.writeToSession('r1', 'hello'));
  assert.doesNotThrow(() => sm.resizeSession('r1', 90, 30));
  assert.doesNotThrow(() => sm.writeToSession('r1', '\x1b[<64;1;1M')); // wheel report
  assert.deepEqual(direct.log, []);
  assert.deepEqual(persistent.log, []);
  const s = sm.getAllSessions().find((x) => x.id === 'r1')!;
  assert.equal(s.status, 'exited');
});

test('a record without runMode restores as persistent, exactly as before', async () => {
  const { sm, persistent } = await restoreWith([rec({})]);
  const s = sm.getAllSessions().find((x) => x.id === 'r1')!;
  assert.equal(s.runMode, 'persistent');
  assert.ok(persistent.log.includes('spawn:r1'), persistent.log.join(','));
});

test('resizing a restored placeholder before Restart makes the fresh agent spawn at that grid', async () => {
  const { sm, direct } = await restoreWith([rec({ runMode: 'direct' })]);
  sm.resizeSession('r1', 90, 30);
  await sm.restartSession('r1');
  const spawned = direct.spawnOpts.find((o: any) => o.sessionId === 'r1');
  assert.ok(spawned, direct.log.join(','));
  assert.equal(spawned.cols, 90);
  assert.equal(spawned.rows, 30);
});

test('the secret never reaches a session\'s env', async () => {
  const S = 'runmode-renderer-secret-0123456789-abcdefghij';
  const hasS = (v: unknown) => typeof v === 'string' && v.includes(S);
  assert.ok(!Object.values(process.env).some(hasS), 'process.env before');
  const gate = createDbRendererGate({ embedded: true });
  gate.setSecret(S);
  const { sm, persistent, direct } = withBackends();
  await sm.createSession(os.tmpdir(), 'p', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'persistent');
  await sm.createSession(os.tmpdir(), 'd', 'claude', [], undefined, undefined, undefined, undefined, false, undefined, 'direct');
  const spawned = [...persistent.spawnOpts, ...direct.spawnOpts];
  assert.equal(spawned.length, 2);
  for (const o of spawned) {
    for (const v of Object.values(o.extraEnv ?? {})) assert.ok(!hasS(v), 'extraEnv');
    assert.ok(!JSON.stringify(o).includes(S), 'spawn options');
  }
  for (const [k, v] of Object.entries(process.env)) assert.ok(!hasS(v), `process.env.${k} after`);
  assert.equal(gate.allows(S), true);
});
