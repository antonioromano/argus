import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Duplex } from 'stream';
import { once } from 'events';
import { lazyStream } from './lazyStream.js';
import { SshTunnelError } from './errors.js';

/** A Duplex whose writes come back as reads, so data flows both ways through it. */
function echoDuplex(): Duplex {
  const p = new PassThrough();
  return p;
}

test('lazyStream buffers writes until open', async () => {
  let resolveOpen!: (d: Duplex) => void;
  const inner = echoDuplex();
  const s = lazyStream(() => new Promise<Duplex>((r) => { resolveOpen = r; }));
  s.write('a');
  s.write('b');
  s.write('c');
  const got: string[] = [];
  s.on('data', (d: Buffer) => got.push(d.toString()));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, []);
  resolveOpen(inner);
  s.end('d');
  await once(s, 'end');
  assert.equal(got.join(''), 'abcd');
  s.destroy();
});

test('lazyStream open rejection destroys with that error', async () => {
  const err = new SshTunnelError('SSH_FORWARD', 'nope');
  const s = lazyStream(() => Promise.reject(err));
  s.write('x');
  const [got] = await once(s, 'error');
  assert.equal(got, err);
  assert.ok(s.destroyed);
});

test('lazyStream destroy before open settles destroys the inner stream', async () => {
  let resolveOpen!: (d: Duplex) => void;
  const inner = echoDuplex();
  const s = lazyStream(() => new Promise<Duplex>((r) => { resolveOpen = r; }));
  s.destroy();
  resolveOpen(inner);
  await new Promise((r) => setImmediate(r));
  assert.ok(inner.destroyed);
});

test('lazyStream destroy after open destroys the inner stream', async () => {
  const inner = echoDuplex();
  const s = lazyStream(() => Promise.resolve(inner));
  s.write('x');
  await once(s, 'data');
  s.destroy();
  await new Promise((r) => setImmediate(r));
  assert.ok(inner.destroyed);
});

test('lazyStream inner error destroys the outer stream with it', async () => {
  const inner = echoDuplex();
  const s = lazyStream(() => Promise.resolve(inner));
  s.write('x');
  await once(s, 'data');
  const boom = new Error('boom');
  inner.destroy(boom);
  const [got] = await once(s, 'error');
  assert.equal(got, boom);
});
