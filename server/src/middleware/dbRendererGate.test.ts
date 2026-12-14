import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDbRendererGate, DB_SECRET_HEADER, RENDERER_ONLY } from './dbRendererGate.js';

const S = 'k2V9xQ7mL0pR4tY8wB1nC5fH3jD6gA2sE9uI0oP7zXc';

test('renderer gate: the wire values', () => {
  assert.equal(DB_SECRET_HEADER, 'x-argus-db-secret');
  assert.equal(RENDERER_ONLY, 'Databases only answer the Argus app window.');
});

test('renderer gate: embedded with no secret set refuses everything (fail closed)', () => {
  const g = createDbRendererGate({ embedded: true });
  assert.equal(g.allows('anything'), false);
  assert.equal(g.allows(undefined), false);
  assert.equal(g.allows(S), false);
});

test('renderer gate: plain node with no secret set lets everything through (dev:web residual)', () => {
  const g = createDbRendererGate({ embedded: false });
  assert.equal(g.allows('anything'), true);
  assert.equal(g.allows(undefined), true);
});

test('renderer gate: once set, only the exact secret passes', () => {
  for (const embedded of [true, false]) {
    const g = createDbRendererGate({ embedded });
    g.setSecret(S);
    assert.equal(g.allows(S), true);
    const wrongSameLength = S.slice(0, -1) + (S.endsWith('c') ? 'd' : 'c');
    for (const bad of [undefined, null, '', ['S'], [S], {}, 42, wrongSameLength, S + 'x', S.slice(1)]) {
      assert.doesNotThrow(() => g.allows(bad));
      assert.equal(g.allows(bad), false, `${embedded} ${JSON.stringify(bad)}`);
    }
  }
});

test('renderer gate: setSecret twice throws, and a short secret throws', () => {
  const g = createDbRendererGate({ embedded: true });
  g.setSecret(S);
  assert.throws(() => g.setSecret(S));
  assert.equal(g.allows(S), true, 'the first secret stays');
  assert.throws(() => createDbRendererGate({ embedded: true }).setSecret('short'));
  assert.throws(() => createDbRendererGate({ embedded: true }).setSecret('x'.repeat(31)));
  assert.throws(() => createDbRendererGate({ embedded: true }).setSecret(42 as unknown as string));
});

test('the secret never reaches process.env', () => {
  const g = createDbRendererGate({ embedded: true });
  const before = Object.values(process.env).some((v) => typeof v === 'string' && v.includes(S));
  assert.equal(before, false);
  g.setSecret(S);
  for (const [k, v] of Object.entries(process.env)) {
    assert.ok(typeof v !== 'string' || !v.includes(S), `process.env.${k}`);
  }
});
