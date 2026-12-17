import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createIntroRoutes } from './intro.js';

let open: Set<string>;
let server: Server;
let base: string;

beforeEach(async () => {
  open = new Set(['main', 'w2', 'w3']);
  const app = express();
  app.use(express.json());
  app.use('/intro', createIntroRoutes({ isWindowOpen: (id) => open.has(id) }));
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/intro`;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

test('the first window to claim gets the sheet; the others do not', async () => {
  assert.deepEqual((await post('claim', { windowId: 'w2' })).body, { granted: true });
  assert.deepEqual((await post('claim', { windowId: 'main' })).body, { granted: false });
  assert.deepEqual((await post('claim', { windowId: 'w3' })).body, { granted: false });
});

test('the owner asking again (a reload) keeps it', async () => {
  await post('claim', { windowId: 'w2' });
  assert.deepEqual((await post('claim', { windowId: 'w2' })).body, { granted: true });
});

test('a claim held by a closed window passes to the next window that asks', async () => {
  await post('claim', { windowId: 'w2' });
  open.delete('w2');
  assert.deepEqual((await post('claim', { windowId: 'main' })).body, { granted: true });
  assert.deepEqual((await post('claim', { windowId: 'w3' })).body, { granted: false });
});

test('release frees it, but only for the owner', async () => {
  await post('claim', { windowId: 'w2' });
  await post('release', { windowId: 'w3' });
  assert.deepEqual((await post('claim', { windowId: 'w3' })).body, { granted: false });
  await post('release', { windowId: 'w2' });
  assert.deepEqual((await post('claim', { windowId: 'w3' })).body, { granted: true });
});

test('a claim without a window id is refused', async () => {
  assert.equal((await post('claim', {})).status, 400);
});
