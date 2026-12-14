import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mintDbRendererSecret, answerDbRendererSecret } from './dbRendererSecret.js';
import { isTrustedSender, type IpcSenderLike } from './ipcGuards.js';

const ORIGIN = 'http://127.0.0.1:5757';
const trusted = (e: IpcSenderLike) => isTrustedSender(e, ORIGIN);
const mainFrame = { url: `${ORIGIN}/?windowId=main` };
const ev = (senderFrame: { url: string } | null, main: unknown = mainFrame): IpcSenderLike => ({ senderFrame, sender: { mainFrame: main } });

test('mintDbRendererSecret: 43 base64url chars, fresh per call', () => {
  const a = mintDbRendererSecret();
  const b = mintDbRendererSecret();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.match(b, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
});

test('answerDbRendererSecret: only our trusted main frame gets the secret', () => {
  const s = mintDbRendererSecret();
  assert.equal(answerDbRendererSecret(ev(mainFrame), trusted, s), s);
  // A subframe of our page.
  assert.equal(answerDbRendererSecret(ev({ url: `${ORIGIN}/x` }), trusted, s), null);
  // A main frame on a foreign origin.
  const evil = { url: 'https://evil.example/' };
  assert.equal(answerDbRendererSecret(ev(evil, evil), trusted, s), null);
  assert.equal(answerDbRendererSecret(ev(null), trusted, s), null);
  // A throwing check never hands the secret out.
  assert.equal(answerDbRendererSecret(ev(mainFrame), () => { throw new Error('x'); }, s), null);
});

test('main.ts hands the secret to the server and nowhere else', () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const main = readFileSync(join(srcDir, 'main.ts'), 'utf8');
  assert.match(main, /setDbRendererSecret\(dbRendererSecret\)/);
  assert.match(main, /ipcMain\.on\('db:renderer-secret'/);
  for (const f of ['main.ts', 'window.ts']) {
    const lines = readFileSync(join(srcDir, f), 'utf8').split('\n');
    for (const [i, line] of lines.entries()) {
      if (!line.includes('dbRendererSecret')) continue;
      const where = `${f}:${i + 1}: ${line.trim()}`;
      assert.doesNotMatch(line, /process\.env/, where);
      assert.doesNotMatch(line, /\b(url|URL|loadURL|searchParams|query|additionalArguments)\b/, where);
      assert.doesNotMatch(line, /console\.|log\(/, where);
    }
  }
});
