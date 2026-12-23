import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createChatImageRoutes } from './chatImages.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);

async function withServer(fn: (base: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'argus-chatimg-'));
  const app = express();
  app.use('/api/sessions', createChatImageRoutes({ isChatSession: (id) => id === 'c1', dir, maxAgeMs: 60_000 }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions`;
  try {
    await fn(base, dir);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const post = (url: string, body: Buffer, type: string) => fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body });

test('saves a pasted PNG privately and returns its path', async () => {
  await withServer(async (base, dir) => {
    const res = await post(`${base}/c1/chat-image`, PNG, 'image/png');
    assert.equal(res.status, 200);
    const { path: file } = (await res.json()) as { path: string };
    assert.equal(path.dirname(file), dir);
    assert.ok(file.endsWith('.png'));
    assert.deepEqual(readFileSync(file), PNG);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

test('rejects unknown sessions, other types and bytes that are not the declared image', async () => {
  await withServer(async (base) => {
    assert.equal((await post(`${base}/nope/chat-image`, PNG, 'image/png')).status, 404);
    assert.equal((await post(`${base}/c1/chat-image`, Buffer.from('#!/bin/sh'), 'image/png')).status, 400);
    assert.equal((await post(`${base}/c1/chat-image`, PNG, 'text/plain')).status, 400);
    assert.equal((await post(`${base}/c1/chat-image`, PNG, 'image/jpeg')).status, 400);
  });
});

test('old images are swept on the next upload', async () => {
  await withServer(async (base, dir) => {
    const old = path.join(dir, 'old.png');
    writeFileSync(old, PNG);
    const past = new Date(Date.now() - 120_000);
    utimesSync(old, past, past);
    await post(`${base}/c1/chat-image`, PNG, 'image/png');
    assert.equal(existsSync(old), false);
  });
});

const postFile = (base: string, id: string, name: string, body: Buffer, type = 'application/octet-stream') =>
  fetch(`${base}/${id}/chat-file?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': type }, body });

test('chat-file saves a picked document under its own name, privately', async () => {
  await withServer(async (base, dir) => {
    const pdf = Buffer.from('%PDF-1.7\nrest');
    const res = await postFile(base, 'c1', 'Contratto affitto.pdf', pdf, 'application/pdf');
    assert.equal(res.status, 200);
    const { path: file } = (await res.json()) as { path: string };
    assert.equal(path.basename(file), 'Contratto affitto.pdf');
    assert.equal(path.dirname(path.dirname(file)), dir);
    assert.deepEqual(readFileSync(file), pdf);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  });
});

test('chat-file takes photos, text and Office files, and refuses the rest', async () => {
  await withServer(async (base) => {
    assert.equal((await postFile(base, 'c1', 'IMG_0001.png', PNG, 'image/png')).status, 200);
    assert.equal((await postFile(base, 'c1', 'notes.md', Buffer.from('# hi'))).status, 200);
    assert.equal((await postFile(base, 'c1', 'sheet.xlsx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]))).status, 200);
    assert.equal((await postFile(base, 'nope', 'notes.md', Buffer.from('# hi'))).status, 404);
    // Declared a PDF, is not one; text with a NUL; unknown type; no name.
    assert.equal((await postFile(base, 'c1', 'x.pdf', Buffer.from('#!/bin/sh'))).status, 400);
    assert.equal((await postFile(base, 'c1', 'x.txt', Buffer.from([0x61, 0x00, 0x62]))).status, 400);
    assert.equal((await postFile(base, 'c1', 'run.exe', Buffer.from('MZ'))).status, 400);
    assert.equal((await postFile(base, 'c1', '', Buffer.from('# hi'))).status, 400);
  });
});

test('chat-file never writes outside its folder', async () => {
  await withServer(async (base, dir) => {
    const res = await postFile(base, 'c1', '../../etc/evil.md', Buffer.from('# hi'));
    const { path: file } = (await res.json()) as { path: string };
    assert.equal(path.basename(file), 'evil.md');
    assert.equal(path.dirname(path.dirname(file)), dir);
  });
});

test('safeFileName strips folders, control characters and leading dots, and keeps the extension', async () => {
  const { safeFileName } = await import('./chatImages.js');
  assert.equal(safeFileName('a/b\\c.txt'), 'c.txt');
  assert.equal(safeFileName('..hidden.md'), 'hidden.md');
  assert.equal(safeFileName('bad\u0000name.md'), 'badname.md');
  assert.equal(safeFileName('...'), null);
  const long = safeFileName(`${'x'.repeat(150)}.pdf`)!;
  assert.equal(long.length, 100);
  assert.ok(long.endsWith('.pdf'));
});

test('old upload folders are swept too', async () => {
  await withServer(async (base, dir) => {
    const res = await postFile(base, 'c1', 'old.md', Buffer.from('# old'));
    const { path: file } = (await res.json()) as { path: string };
    const past = new Date(Date.now() - 120_000);
    utimesSync(path.dirname(file), past, past);
    await postFile(base, 'c1', 'new.md', Buffer.from('# new'));
    assert.equal(existsSync(path.dirname(file)), false);
  });
});
