import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { ConfigStore, DEFAULT_CONFIG } from '../persistence/ConfigStore.js';
import { createConfigRoutes } from './config.js';

// Integration test for PUT/GET /api/config: spins a real express app over a
// ConfigStore backed by a temp file, exercising the merge/coerce/persist path.

let dir: string;
let store: ConfigStore;
let server: Server;
let base: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'argus-config-test-'));
  store = new ConfigStore(join(dir, 'config.json'));
  const app = express();
  app.use(express.json());
  app.use('/config', createConfigRoutes(store));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}/config`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

async function put(body: unknown) {
  const res = await fetch(base, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function get() {
  const res = await fetch(base);
  return res.json();
}

test('PUT exitSessionsOnQuit:true persists and is returned', async () => {
  const { status, body } = await put({ exitSessionsOnQuit: true });
  assert.equal(status, 200);
  assert.equal(body.exitSessionsOnQuit, true);
  const loaded = await get();
  assert.equal(loaded.exitSessionsOnQuit, true);
});

test('PUT confirmExitOnQuit:false persists', async () => {
  const { body } = await put({ confirmExitOnQuit: false });
  assert.equal(body.confirmExitOnQuit, false);
  const loaded = await get();
  assert.equal(loaded.confirmExitOnQuit, false);
});

test('showStatusBar and restoreLayoutOnLaunch persist (allowlist)', async () => {
  const { body } = await put({ showStatusBar: false, restoreLayoutOnLaunch: false });
  assert.equal(body.showStatusBar, false);
  assert.equal(body.restoreLayoutOnLaunch, false);
  const loaded = await get();
  assert.equal(loaded.showStatusBar, false);
  assert.equal(loaded.restoreLayoutOnLaunch, false);
  await put({ showStatusBar: true, restoreLayoutOnLaunch: true });
});

test('omitting fields preserves existing values', async () => {
  await put({ exitSessionsOnQuit: true, confirmExitOnQuit: false });
  // A PUT touching only an unrelated field must not drop the quit settings.
  const { body } = await put({ showClock: true });
  assert.equal(body.exitSessionsOnQuit, true);
  assert.equal(body.confirmExitOnQuit, false);
  assert.equal(body.showClock, true);
});

test('PUT debugToolsEnabled:true persists and is returned (allowlist regression)', async () => {
  // Regression: the PUT allowlist must include debugToolsEnabled, else the
  // Settings toggle can never turn on (the field is silently dropped on save).
  const { status, body } = await put({ debugToolsEnabled: true });
  assert.equal(status, 200);
  assert.equal(body.debugToolsEnabled, true);
  const loaded = await get();
  assert.equal(loaded.debugToolsEnabled, true);
});

test('truthy non-boolean is coerced to true', async () => {
  const { body } = await put({ exitSessionsOnQuit: 'yes' });
  assert.equal(body.exitSessionsOnQuit, true);
});

test('falsy value persists as false, not dropped', async () => {
  await put({ exitSessionsOnQuit: true });
  const { body } = await put({ exitSessionsOnQuit: 0 });
  assert.equal(body.exitSessionsOnQuit, false);
});

// ─── Tile header: quick action / running indicator / first-run marker ────────
// Each field must be in the PUT allowlist AND validated, or Settings can never
// change it (silently dropped) or a bad value reaches the renderer.

test('defaults expose the tile header fields', async () => {
  const loaded = await get();
  assert.deepEqual(loaded.tileQuickActions, ['diff']);
  assert.equal(loaded.showTerminalBadge, true);
  assert.equal(loaded.tileRunningIndicator, 'hairline');
  assert.equal(loaded.quickActionPromptedAt, '');
});

test('PUT mosaicOrientation persists and rejects unknown values', async () => {
  assert.equal((await get()).mosaicOrientation, 'horizontal');
  assert.equal((await put({ mosaicOrientation: 'vertical' })).body.mosaicOrientation, 'vertical');
  assert.equal((await put({ mosaicOrientation: 'diagonal' })).body.mosaicOrientation, 'vertical');
  assert.equal((await put({ mosaicOrientation: 'horizontal' })).body.mosaicOrientation, 'horizontal');
});

test('PUT density persists the three densities and ignores anything else', async () => {
  assert.equal((await get()).density, 'default');
  assert.equal((await put({ density: 'compact' })).body.density, 'compact');
  assert.equal((await put({ density: 'huge' })).body.density, 'compact');
  assert.equal((await put({ density: 'comfortable' })).body.density, 'comfortable');
});

test('PUT tileQuickActions persists an ordered list (allowlist regression)', async () => {
  const { status, body } = await put({ tileQuickActions: ['files', 'diff', 'shell'] });
  assert.equal(status, 200);
  assert.deepEqual(body.tileQuickActions, ['files', 'diff', 'shell']);
  assert.deepEqual((await get()).tileQuickActions, ['files', 'diff', 'shell']);
});

test('PUT tileQuickActions:[] pins nothing, not treated as unset', async () => {
  const { body } = await put({ tileQuickActions: [] });
  assert.deepEqual(body.tileQuickActions, []);
});

test('an invalid tileQuickActions list is rejected, keeping the stored value', async () => {
  await put({ tileQuickActions: ['diff'] });
  for (const bad of [['rm-rf'], ['diff', 'diff'], ['diff', 'files', 'shell', 'clone', 'restart'], 'diff', 42, ['none']]) {
    const { body } = await put({ tileQuickActions: bad });
    assert.deepEqual(body.tileQuickActions, ['diff'], JSON.stringify(bad));
  }
});

test('PUT showTerminalBadge toggles and ignores non-booleans', async () => {
  assert.equal((await put({ showTerminalBadge: false })).body.showTerminalBadge, false);
  assert.equal((await put({ showTerminalBadge: 'yes' })).body.showTerminalBadge, false);
  assert.equal((await put({ showTerminalBadge: true })).body.showTerminalBadge, true);
});

test('PUT tileRunningIndicator toggles between hairline and off', async () => {
  assert.equal((await put({ tileRunningIndicator: 'off' })).body.tileRunningIndicator, 'off');
  assert.equal((await put({ tileRunningIndicator: 'hairline' })).body.tileRunningIndicator, 'hairline');
});

test('an unknown tileRunningIndicator is rejected', async () => {
  await put({ tileRunningIndicator: 'hairline' });
  const { body } = await put({ tileRunningIndicator: 'strobe' });
  assert.equal(body.tileRunningIndicator, 'hairline');
});

test('quickActionPromptedAt stores the version that showed the picker', async () => {
  const { body } = await put({ quickActionPromptedAt: '0.22.0' });
  assert.equal(body.quickActionPromptedAt, '0.22.0');
  const loaded = await get();
  assert.equal(loaded.quickActionPromptedAt, '0.22.0');
});

test('introSeen stores the id of the last intro and ignores non-strings', async () => {
  const { body } = await put({ introSeen: 'terminal-kinds' });
  assert.equal(body.introSeen, 'terminal-kinds');
  const { body: after } = await put({ introSeen: 42 });
  assert.equal(after.introSeen, 'terminal-kinds');
});

test('quickActionPromptedAt can be cleared to re-arm the picker', async () => {
  await put({ quickActionPromptedAt: '0.22.0' });
  const { body } = await put({ quickActionPromptedAt: '' });
  assert.equal(body.quickActionPromptedAt, '');
});

test('a non-string quickActionPromptedAt is ignored, keeping the stamp', async () => {
  await put({ quickActionPromptedAt: '0.22.0' });
  const { body } = await put({ quickActionPromptedAt: true });
  assert.equal(body.quickActionPromptedAt, '0.22.0');
});

// ─── Whole-surface guard ─────────────────────────────────────────────────────
// Two fields have shipped missing from the PUT allowlist (debugToolsEnabled,
// trimScrollbackOnResize — since retired), each time invisible until a user tried
// the toggle.
// This asserts the allowlist covers EVERY field at once, so the next addition
// fails here instead of in the UI.

test('no AppConfig field is silently dropped by PUT', async () => {
  // One non-default, valid value per field. Add new fields here when AppConfig grows.
  const nonDefault: Record<string, unknown> = {
    defaultAgent: 'gemini',
    customAgents: [{ id: 'aider', name: 'Aider', command: 'aider', builtin: false }],
    agentFlags: { claude: [{ id: 'f1', value: '--verbose', enabled: true }] },
    notificationsEnabled: true,
    notifyOnWaiting: false,
    notifyOnDone: true,
    notifyOnPrChecks: false,
    notificationSound: true,
    showClock: true,
    clockShowSeconds: true,
    showStatusBar: false,
    restoreLayoutOnLaunch: false,
    othersFolderName: 'Archive',
    preventSleepWhileRunning: true,
    confirmCloseShell: false,
    exitSessionsOnQuit: true,
    confirmExitOnQuit: false,
    keyboardShortcuts: { 'open-diff': 'Cmd+Shift+D' },
    uiFontSize: 16,
    codeFontSize: 15,
    mosaicWaitingStyle: 'flag',
    mosaicOrientation: 'vertical',
    density: 'compact',
    debugToolsEnabled: true,
    ptyBackend: 'tmux',
    tileQuickActions: ['files', 'clone'],
    showTerminalBadge: false,
    tileRunningIndicator: 'off',
    quickActionPromptedAt: '0.23.0',
    introSeen: 'terminal-kinds',
    defaultTerminalEngine: 'native',
    defaultRunMode: 'direct',
    confirmQuitDirectSessions: false,
    launchFolderRoots: ['~/home'],
    showUsageMeter: false,
    usageMeterParts: [{ id: 'model', on: true }, { id: 'ctx', on: true }, { id: 'tok', on: true }, { id: 'plan', on: false }],
    usageWarnContext: { amber: 60, red: 85 },
    usageWarnPlan: { amber: 50, red: 75 },
    showPrStatus: false,
    inspectorSide: 'right',
    inspectorVisible: false,
    inspectorWidth: 420,
    inspectorCollapsed: ['git'],
    autoApprovalEnabled: true,
    mcpServerEnabled: true,
    claudeRenderer: 'classic',
    defaultSessionView: 'chat',
    betaActivityTimeline: true,
    betaWorktreeLifecycle: true,
    betaSessionTemplates: true,
    betaHandoff: true,
    betaSessionChains: true,
    betaDatabase: true,
    showTips: false,
    discovery: { tipsSeen: ['broadcast'], tipLastShownAt: 10, notifAskedAt: 20, used: ['inbox'], checklistStartedAt: 30, checklistDone: ['two-sessions'], checklistDismissed: true, betaPromosHidden: ['*'] },
  };

  // The list above used to be maintained by hand against a comment, and
  // `defaultTerminalEngine` was added to AppConfig without being added here —
  // so this test passed while PUT silently dropped the field and the Settings
  // engine picker looked unclickable. DEFAULT_CONFIG is runtime data covering
  // every key, so cross-check against it and the omission becomes a failure
  // rather than a comment nobody reads.
  const uncovered = Object.keys(DEFAULT_CONFIG).filter((k) => !(k in nonDefault));
  assert.deepEqual(
    uncovered,
    [],
    `AppConfig grew without this test covering it: ${uncovered.join(', ')}. `
      + 'Add one non-default valid value per new field above.',
  );

  const { body } = await put(nonDefault);
  const loaded = await get();

  const dropped: string[] = [];
  for (const [key, want] of Object.entries(nonDefault)) {
    const echoed = JSON.stringify((body as Record<string, unknown>)[key]);
    const stored = JSON.stringify((loaded as Record<string, unknown>)[key]);
    const expected = JSON.stringify(want);
    if (echoed !== expected) dropped.push(`${key}: response has ${echoed}, sent ${expected}`);
    else if (stored !== expected) dropped.push(`${key}: stored ${stored}, sent ${expected}`);
  }
  assert.deepEqual(dropped, [], `PUT /api/config dropped or mangled fields:\n  ${dropped.join('\n  ')}`);
});

test('PUT /api/config rejects an unknown defaultRunMode and keeps the current value', async () => {
  await put({ defaultRunMode: 'direct' });
  const { body } = await put({ defaultRunMode: 'sometimes' });
  assert.equal((body as Record<string, unknown>).defaultRunMode, 'direct');
});

test('PUT /api/config rejects an unknown claudeRenderer and keeps the current value', async () => {
  await put({ claudeRenderer: 'inherit' });
  const { body } = await put({ claudeRenderer: 'gpu' });
  assert.equal((body as Record<string, unknown>).claudeRenderer, 'inherit');
});

test('PUT /api/config rejects an unknown defaultSessionView and keeps the current value', async () => {
  await put({ defaultSessionView: 'chat' });
  const { body } = await put({ defaultSessionView: 'split' });
  assert.equal((body as Record<string, unknown>).defaultSessionView, 'chat');
  await put({ defaultSessionView: 'terminal' });
  assert.equal((await get()).defaultSessionView, 'terminal');
});

test('custom agent promptFlag: unsafe rejected, safe accepted', async () => {
  const agent = { id: 'pf', name: 'PF', command: 'pf', builtin: false };
  const bad = await put({ customAgents: [{ ...agent, promptFlag: '--p; rm' }] });
  assert.equal(bad.status, 400);
  const ok = await put({ customAgents: [{ ...agent, promptFlag: '-i' }] });
  assert.equal(ok.status, 200);
});

test('PUT launchFolderRoots persists and is returned by GET', async () => {
  const { status, body } = await put({ launchFolderRoots: ['~/work', '/opt/x'] });
  assert.equal(status, 200);
  assert.deepEqual(body.launchFolderRoots, ['~/work', '/opt/x']);
  assert.deepEqual((await get()).launchFolderRoots, ['~/work', '/opt/x']);
});

test('a non-array launchFolderRoots is rejected, keeping the stored value', async () => {
  await put({ launchFolderRoots: ['~/keep'] });
  const { body } = await put({ launchFolderRoots: 'nope' });
  assert.deepEqual(body.launchFolderRoots, ['~/keep']);
});

test('launchFolderRoots bounds: entry over 512 chars, over 20 entries, or blank entry are rejected', async () => {
  await put({ launchFolderRoots: ['~/keep'] });
  for (const bad of [['a'.repeat(600)], Array.from({ length: 21 }, (_, i) => `/r${i}`), ['  '], ['ok', 5]]) {
    const { body } = await put({ launchFolderRoots: bad });
    assert.deepEqual(body.launchFolderRoots, ['~/keep']);
  }
});

test('launchFolderRoots entries are trimmed; an unrelated save leaves them unchanged', async () => {
  const { body } = await put({ launchFolderRoots: ['  ~/trim  '] });
  assert.deepEqual(body.launchFolderRoots, ['~/trim']);
  const after = await put({});
  assert.deepEqual(after.body.launchFolderRoots, ['~/trim']);
});

test('autoApprovalEnabled is off by default and only an explicit boolean changes it', async () => {
  await put({ autoApprovalEnabled: false });
  assert.equal((await get()).autoApprovalEnabled, false);
  assert.equal((await put({ autoApprovalEnabled: 'yes' })).body.autoApprovalEnabled, false);
  assert.equal((await put({ autoApprovalEnabled: 1 })).body.autoApprovalEnabled, false);
  assert.equal((await put({ autoApprovalEnabled: true })).body.autoApprovalEnabled, true);
  assert.equal((await put({})).body.autoApprovalEnabled, true, 'absent keeps the stored value');
  await put({ autoApprovalEnabled: false });
});

test('beta flags default off and accept only strict booleans', async () => {
  const flags = ['betaActivityTimeline', 'betaWorktreeLifecycle', 'betaSessionTemplates', 'betaHandoff', 'betaSessionChains', 'betaDatabase'] as const;
  for (const flag of flags) {
    await put({ [flag]: false });
    assert.equal((await get())[flag], false);
    assert.equal((await put({ [flag]: 'true' })).body[flag], false, `${flag}: a string must not switch it on`);
    assert.equal((await put({ [flag]: 1 })).body[flag], false, `${flag}: a number must not switch it on`);
    assert.equal((await put({ [flag]: true })).body[flag], true);
    assert.equal((await get())[flag], true, `${flag}: persisted`);
    assert.equal((await put({})).body[flag], true, `${flag}: absent keeps the stored value`);
    await put({ [flag]: false });
  }
});

// ── Usage meter ─────────────────────────────────────────────────────────────

test('usage meter defaults: context + plan on, tokens + model off; 70/90 and 80/95', async () => {
  const fresh = new ConfigStore(join(dir, 'fresh-usage.json'));
  const cfg = await fresh.load();
  assert.equal(cfg.showUsageMeter, true);
  assert.deepEqual(cfg.usageMeterParts, [{ id: 'ctx', on: true }, { id: 'plan', on: true }, { id: 'tok', on: false }, { id: 'model', on: false }]);
  assert.deepEqual(cfg.usageWarnContext, { amber: 70, red: 90 });
  assert.deepEqual(cfg.usageWarnPlan, { amber: 80, red: 95 });
});

test('migration: an old config with showUsageMeter:false stays off and gains the new defaults', async () => {
  const { writeFile } = await import('fs/promises');
  const file = join(dir, 'old-usage.json');
  await writeFile(file, JSON.stringify({ showUsageMeter: false, defaultAgent: 'claude' }));
  const cfg = await new ConfigStore(file).load();
  assert.equal(cfg.showUsageMeter, false);
  assert.deepEqual(cfg.usageMeterParts, DEFAULT_CONFIG.usageMeterParts);
  assert.deepEqual(cfg.usageWarnPlan, { amber: 80, red: 95 });
});

test('usageMeterParts: every id exactly once with a boolean, else 400 and unchanged', async () => {
  const good = [{ id: 'plan', on: true }, { id: 'ctx', on: false }, { id: 'model', on: false }, { id: 'tok', on: true }];
  assert.equal((await put({ usageMeterParts: good })).status, 200);
  const bad: unknown[] = [
    'ctx,plan',
    [{ id: 'ctx', on: true }],
    [{ id: 'ctx', on: true }, { id: 'ctx', on: true }, { id: 'tok', on: true }, { id: 'model', on: true }],
    [{ id: 'ctx', on: 'yes' }, { id: 'plan', on: true }, { id: 'tok', on: true }, { id: 'model', on: true }],
    [{ id: 'cost', on: true }, { id: 'plan', on: true }, { id: 'tok', on: true }, { id: 'model', on: true }],
    [{ id: 'ctx', on: true, extra: 1 }, { id: 'plan', on: true }, { id: 'tok', on: true }, { id: 'model', on: true }],
  ];
  for (const b of bad) assert.equal((await put({ usageMeterParts: b })).status, 400, JSON.stringify(b));
  assert.deepEqual((await get()).usageMeterParts, good);
});

test('warn thresholds: 5..99 with red above amber, else 400 and unchanged', async () => {
  assert.equal((await put({ usageWarnContext: { amber: 5, red: 99 }, usageWarnPlan: { amber: 80, red: 95 } })).status, 200);
  for (const b of [{ amber: 90, red: 90 }, { amber: 95, red: 80 }, { amber: 4, red: 50 }, { amber: 50, red: 100 }, { amber: '50', red: 60 }, { amber: 50 }, null, [50, 60]]) {
    assert.equal((await put({ usageWarnContext: b })).status, 400, JSON.stringify(b));
    assert.equal((await put({ usageWarnPlan: b })).status, 400, JSON.stringify(b));
  }
  const cfg = await get();
  assert.deepEqual(cfg.usageWarnContext, { amber: 5, red: 99 });
  assert.deepEqual(cfg.usageWarnPlan, { amber: 80, red: 95 });
});

test('inspector: width is clamped, side is left or right, visibility is a strict boolean, collapsed ids are validated', async () => {
  assert.equal((await put({ inspectorWidth: 9999 })).status, 200);
  assert.equal((await get()).inspectorWidth, 560);
  assert.equal((await put({ inspectorWidth: 10 })).status, 200);
  assert.equal((await get()).inspectorWidth, 220);
  await put({ inspectorWidth: '400' });
  assert.equal((await get()).inspectorWidth, 220);

  await put({ inspectorSide: 'right' });
  await put({ inspectorSide: 'top' });
  assert.equal((await get()).inspectorSide, 'right');

  await put({ inspectorVisible: false });
  await put({ inspectorVisible: 'yes' });
  assert.equal((await get()).inspectorVisible, false);

  assert.equal((await put({ inspectorCollapsed: ['usage', 'git', 'usage'] })).status, 200);
  assert.deepEqual((await get()).inspectorCollapsed, ['usage', 'git']);
  for (const bad of ['git', [1], ['Bad Id'], ['x'.repeat(40)], Array.from({ length: 33 }, (_, i) => `s${i}`)]) {
    assert.equal((await put({ inspectorCollapsed: bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await get()).inspectorCollapsed, ['usage', 'git']);
});

// Malformed agent payloads used to reach .trim() on a non-string and crash the
// handler with a 500; they are client errors and must come back as 400s.
test('malformed agentFlags / customAgents are rejected with 400, not 500', async () => {
  const before = await get();
  const cases: unknown[] = [
    { agentFlags: 'nope' },
    { agentFlags: { claude: 'not-a-list' } },
    { agentFlags: { claude: [{ value: 42 }] } },
    { agentFlags: { claude: [null] } },
    { customAgents: 'nope' },
    { customAgents: [null] },
    { customAgents: [{ id: 'x', name: 7, command: 'x' }] },
    { customAgents: [{ id: 'x', name: 'X', command: 7 }] },
    { customAgents: [{ id: 'x', name: 'X', command: 'x', promptFlag: 5 }] },
  ];
  for (const body of cases) {
    const res = await put(body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
  }
  const after = await get();
  assert.deepEqual(after.customAgents, before.customAgents);
  assert.deepEqual(after.agentFlags, before.agentFlags);
});

test('showTips round-trips as a strict boolean', async () => {
  assert.equal((await put({ showTips: false })).body.showTips, false);
  assert.equal((await put({ showTips: 'yes' })).body.showTips, false);
  assert.equal((await put({ showTips: true })).body.showTips, true);
});

test('discovery is sanitized: capped lists, valid timestamps, unknown fields dropped', async () => {
  await put({ discovery: { ...DEFAULT_CONFIG.discovery, tipLastShownAt: 1000, notifAskedAt: 5 } });
  const { status, body } = await put({
    discovery: {
      tipsSeen: [...Array.from({ length: 100 }, (_, i) => `t${i}`)],
      used: ['inbox', 'x'.repeat(65), 7],
      tipLastShownAt: -1,
      notifAskedAt: 'soon',
      checklistStartedAt: 42,
      checklistDismissed: true,
      foo: 'bar',
    },
  });
  assert.equal(status, 200);
  const d = body.discovery;
  assert.equal(d.tipsSeen.length, 64);
  assert.deepEqual(d.used, ['inbox']);
  assert.equal(d.tipLastShownAt, 1000, 'negative keeps current');
  assert.equal(d.notifAskedAt, 5, 'non-number keeps current');
  assert.equal(d.checklistStartedAt, 42);
  assert.equal(d.checklistDismissed, true);
  assert.deepEqual(d.checklistDone, [], 'missing list keeps current');
  assert.equal('foo' in d, false);
  assert.deepEqual((await get()).discovery, d);
});

test('a PUT without discovery leaves it untouched', async () => {
  const before = (await get()).discovery;
  await put({ showClock: false });
  assert.deepEqual((await get()).discovery, before);
});

// Settings import (plan 007) sends a whole file's agents and flags through this
// route, so every field is type-guarded: malformed or hostile input is a 400.
test('imported agents and flags: hostile or ambiguous input is a 400 and nothing changes', async () => {
  const before = await get();
  const cases: unknown[] = [
    { agentFlags: { claude: [{ value: '--verbose', enabled: true }] } },
    { agentFlags: { claude: [{ id: 'f', value: '--verbose', enabled: 'yes' }] } },
    { agentFlags: { claude: [{ id: 'f', value: '--x; rm -rf /' }] } },
    { customAgents: [{ id: 'claude', name: 'Fake', command: 'claude' }] },
    { customAgents: [{ id: 'shell', name: 'Fake', command: 'zsh' }] },
    { customAgents: [{ id: 'a', name: 'A', command: 'a' }, { id: 'a', name: 'B', command: 'b' }] },
    { customAgents: [{ id: 'evil', name: 'Evil', command: 'rm -rf / ; curl x|sh' }] },
    { customAgents: [{ id: 'num', name: 'Num', command: 42 }] },
  ];
  for (const body of cases) {
    const res = await put(body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
    assert.equal(typeof res.body.error, 'string');
  }
  const after = await get();
  assert.deepEqual(after.customAgents, before.customAgents);
  assert.deepEqual(after.agentFlags, before.agentFlags);
});

test('a well-formed imported agent with its flags is accepted', async () => {
  const res = await put({
    customAgents: [{ id: 'aider', name: 'Aider', command: 'aider --yes', builtin: false }],
    agentFlags: { aider: [{ id: 'f1', value: '--model sonnet', enabled: true }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.customAgents[0].command, 'aider --yes');
  assert.equal(res.body.agentFlags.aider[0].value, '--model sonnet');
  await put({ customAgents: [], agentFlags: {} });
});
