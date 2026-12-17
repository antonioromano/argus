import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createJsonBodyParser, parsesOwnBody } from './bodyParsers.js';
import { errorHandler } from './errorHandler.js';
import { createFilesystemRoutes } from '../routes/filesystem.js';
import { createAgentSignalRoutes } from '../routes/agentSignals.js';
import type { SessionManager } from '../services/SessionManager.js';

/** Mounted the way index.ts mounts it: app-wide parser, then the real routers. */
async function serve() {
  const app = express();
  app.set('case sensitive routing', true);
  app.use(createJsonBodyParser());
  const manager = { getSession: () => undefined } as unknown as SessionManager;
  app.use('/api/agent-signals', createAgentSignalRoutes(manager, () => 'secret'));
  app.use('/api/fs', createFilesystemRoutes(manager));
  app.post('/api/echo', (req, res) => { res.json({ got: typeof req.body?.blob === 'string' }); });
  // Stands in for the databases router's own 32 MB parser on POST /:id/exports.
  app.post('/api/databases/:id/exports', express.json({ limit: '32mb' }), (req, res) => { res.json({ got: typeof req.body?.blob === 'string' }); });
  // Stands in for the databases router's own 32 MB parser on POST /:id/changes.
  app.post('/api/databases/:id/changes', express.json({ limit: '32mb' }), (req, res) => { res.json({ got: typeof req.body?.blob === 'string' }); });
  app.post('/api/databases/:id/cell', (req, res) => { res.json({ got: typeof req.body?.blob === 'string' }); });
  app.use(errorHandler);
  const server = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const { port } = server.address() as AddressInfo;
  const send = (method: string, path: string, bytes: number) => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(path === '/api/echo' || path.startsWith('/api/databases/') ? { blob: 'x'.repeat(bytes) } : { sessionId: 'nope', path: 'a.txt', content: 'x'.repeat(bytes) }),
  });
  return { send, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const MB = 1024 * 1024;

// S13: the app-wide 10 MB parser ran first, so the fs route's 2 MB limit (and
// the agent-signal route's 16 KB one) never applied.
test('PUT /api/fs/file enforces its own 2 MB limit', async () => {
  const { send, close } = await serve();
  try {
    assert.equal((await send('PUT', '/api/fs/file', 3 * MB)).status, 413);
    // Under the limit the body parses and the route runs (404: no such session).
    assert.equal((await send('PUT', '/api/fs/file', 1.5 * MB)).status, 404);
  } finally {
    await close();
  }
});

test('agent-signals enforces its own 16 KB limit', async () => {
  const { send, close } = await serve();
  try {
    assert.equal((await send('POST', '/api/agent-signals/s1', 64 * 1024)).status, 413);
  } finally {
    await close();
  }
});

test('every other route gets the 1 MB default', async () => {
  const { send, close } = await serve();
  try {
    assert.equal((await send('POST', '/api/echo', 2 * MB)).status, 413);
    const ok = await send('POST', '/api/echo', 512 * 1024);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { got: true });
  } finally {
    await close();
  }
});

test('POST /api/databases/:id/exports takes a 2 MB body; other database routes keep 1 MB', async () => {
  const { send, close } = await serve();
  try {
    const ok = await send('POST', '/api/databases/abc-1/exports', 2 * MB);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { got: true });
    assert.equal((await send('POST', '/api/databases/abc-1/cell', 2 * MB)).status, 413);
  } finally {
    await close();
  }
});

test('POST /api/databases/:id/changes takes a 2 MB body; other database routes keep 1 MB', async () => {
  const { send, close } = await serve();
  try {
    const ok = await send('POST', '/api/databases/abc-1/changes', 2 * MB);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { got: true });
    assert.equal((await send('POST', '/api/databases/abc-1/cell', 2 * MB)).status, 413);
  } finally {
    await close();
  }
});

test('parsesOwnBody: the changes pattern matches only POST /api/databases/<id>/changes', () => {
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/abc-1/changes' }), true);
  assert.equal(parsesOwnBody({ method: 'GET', path: '/api/databases/abc-1/changes' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/abc-1/changes/x' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/a/b/changes' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/changes' }), false);
});

test('parsesOwnBody: the exports pattern matches only POST /api/databases/<id>/exports', () => {
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/abc-1/exports' }), true);
  assert.equal(parsesOwnBody({ method: 'GET', path: '/api/databases/abc-1/exports' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/abc-1/exports/x' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/a/b/exports' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/abc-1/cell' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/databases/exports/e1/reveal' }), false);
});

test('parsesOwnBody matches exactly, method-aware', () => {
  assert.equal(parsesOwnBody({ method: 'PUT', path: '/api/fs/file' }), true);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/fs/file' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/agent-signals/abc' }), true);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/agent-signalsX' }), false);
  assert.equal(parsesOwnBody({ method: 'POST', path: '/api/sessions' }), false);
});

// The typed-error errorHandler must keep body-parser's own 4xx statuses and
// their plain bodies (no `code`: they are not a fixable failure class).
test('malformed JSON stays a code-less 400 and too-large a code-less 413', async () => {
  const { send, close } = await serve();
  try {
    const big = await send('POST', '/api/echo', 2 * MB);
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), { error: 'Request body too large' });
  } finally {
    await close();
  }
  const app = express();
  app.use(createJsonBodyParser());
  app.post('/api/echo', (_req, res) => { res.json({ ok: true }); });
  app.use(errorHandler);
  const server = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/echo`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Bad request' });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
