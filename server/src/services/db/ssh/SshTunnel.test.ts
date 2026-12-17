import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import { EventEmitter, once } from 'events';
import type { Duplex } from 'stream';
import type { Client } from 'ssh2';
import { generateArgusKeyPair } from './sshIdentity.js';
import { SshTunnel, type SshTunnelConfig } from './SshTunnel.js';
import { SshTunnelError, type SshErrorCode } from './errors.js';
import { startTestSshServer, type TestSshServer } from './testSshServer.js';

// Generated in memory per run; nothing is written to disk.
// ssh2's own ed25519 keygen is not always parsable; generateArgusKeyPair is.
const asPair = (k: { privateKey: string; publicKey: string }) => ({ private: k.privateKey, public: k.publicKey });
const clientPair = asPair(generateArgusKeyPair('client'));
const otherPair = asPair(generateArgusKeyPair('other'));
const OTHER_FINGERPRINT = 'SHA256:' + 'A'.repeat(43);

let echo: net.Server;
let echoPort: number;
const echoSockets = new Set<net.Socket>();

before(async () => {
  echo = net.createServer((s) => {
    echoSockets.add(s);
    s.on('close', () => echoSockets.delete(s));
    s.on('error', () => {});
    s.pipe(s);
  });
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
  echoPort = (echo.address() as net.AddressInfo).port;
});

after(async () => {
  for (const s of echoSockets) s.destroy();
  await new Promise<void>((r) => echo.close(() => r()));
});

function cfg(srv: { port: number; hostKeyFingerprint: string | null }, over: Partial<SshTunnelConfig> = {}): SshTunnelConfig {
  return {
    host: '127.0.0.1',
    port: srv.port,
    user: 'argus',
    privateKey: clientPair.private,
    passphrase: null,
    expectedFingerprint: srv.hostKeyFingerprint,
    timeoutMs: 1000,
    ...over,
  };
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function rejectsWith(p: Promise<unknown>, code: SshErrorCode): Promise<SshTunnelError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof SshTunnelError, `expected SshTunnelError, got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    return err;
  }
  assert.fail(`expected a ${code} rejection`);
}

async function ping(ch: Duplex): Promise<string> {
  ch.write('ping');
  const [d] = await once(ch, 'data');
  return (d as Buffer).toString();
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The tunnel's own timers are unref'd; with a fake client nothing else keeps the test process up. */
async function keptAlive<T>(p: Promise<T>): Promise<T> {
  const t = setInterval(() => {}, 1000);
  try {
    return await p;
  } finally {
    clearInterval(t);
  }
}

async function withServer(fn: (srv: TestSshServer) => Promise<void>): Promise<void> {
  const srv = await startTestSshServer({ clientPublicKey: clientPair.public });
  try {
    await fn(srv);
  } finally {
    await srv.close();
  }
}

test('SshTunnel tunnels to the DB', () => withServer(async (srv) => {
  const t = new SshTunnel(cfg(srv));
  try {
    const timing = await t.connect();
    assert.ok(timing.reachedMs >= 0);
    assert.ok(timing.reachedMs <= timing.authMs, JSON.stringify(timing));
    const ch = await t.openChannel('127.0.0.1', echoPort);
    assert.equal(await ping(ch), 'ping');
    ch.destroy();
    const s = t.stream('127.0.0.1', echoPort);
    assert.equal(await ping(s), 'ping');
    s.destroy();
  } finally {
    await t.close();
  }
}));

test('SshTunnel unknown host key', () => withServer(async (srv) => {
  const t = new SshTunnel(cfg(srv, { expectedFingerprint: null }));
  try {
    const err = await rejectsWith(t.connect(), 'SSH_HOST_KEY_UNKNOWN');
    assert.deepEqual(err.hostKey, { status: 'unknown', fingerprint: srv.hostKeyFingerprint });
    assert.equal(srv.authAttempts, 0);
  } finally {
    await t.close();
  }
}));

test('SshTunnel mismatched host key', () => withServer(async (srv) => {
  const t = new SshTunnel(cfg(srv, { expectedFingerprint: OTHER_FINGERPRINT }));
  try {
    const err = await rejectsWith(t.connect(), 'SSH_HOST_KEY_MISMATCH');
    assert.deepEqual(err.hostKey, { status: 'mismatch', fingerprint: srv.hostKeyFingerprint, expected: OTHER_FINGERPRINT });
    assert.ok(err.message.includes(OTHER_FINGERPRINT) && err.message.includes(srv.hostKeyFingerprint));
    assert.equal(srv.authAttempts, 0);
  } finally {
    await t.close();
  }
}));

test('SshTunnel wrong key', () => withServer(async (srv) => {
  const t = new SshTunnel(cfg(srv, { privateKey: otherPair.private }));
  try {
    const err = await rejectsWith(t.connect(), 'SSH_AUTH');
    assert.ok(err.message.includes('argus'));
  } finally {
    await t.close();
  }
}));

test('SshTunnel closed port', async () => {
  const port = await freePort();
  const t = new SshTunnel(cfg({ port, hostKeyFingerprint: OTHER_FINGERPRINT }));
  try {
    const err = await rejectsWith(t.connect(), 'SSH_UNREACHABLE');
    assert.ok(err.message.includes(`127.0.0.1:${port}`), err.message);
  } finally {
    await t.close();
  }
});

test('SshTunnel silent server', async () => {
  const sockets = new Set<net.Socket>();
  const silent = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); });
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const port = (silent.address() as net.AddressInfo).port;
  const t = new SshTunnel(cfg({ port, hostKeyFingerprint: OTHER_FINGERPRINT }, { timeoutMs: 500 }));
  try {
    const started = Date.now();
    await rejectsWith(t.connect(), 'SSH_UNREACHABLE');
    assert.ok(Date.now() - started <= 500 + 500, `took ${Date.now() - started} ms`);
  } finally {
    await t.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => silent.close(() => r()));
  }
});

test('SshTunnel connect has a hard deadline and destroys the client', async () => {
  const fake = new EventEmitter() as EventEmitter & { connect(): void; end(): void; destroy(): void; destroyed: number };
  fake.destroyed = 0;
  fake.connect = () => {};
  fake.end = () => {};
  fake.destroy = () => { fake.destroyed++; };
  const t = new SshTunnel(cfg({ port: 1, hostKeyFingerprint: OTHER_FINGERPRINT }, { timeoutMs: 100 }), {
    createClient: () => fake as unknown as Client,
  });
  const started = Date.now();
  await keptAlive(rejectsWith(t.connect(), 'SSH_UNREACHABLE'));
  const took = Date.now() - started;
  assert.ok(took >= 1000 && took <= 100 + 1000 + 500, `took ${took} ms`);
  assert.ok(fake.destroyed >= 1);
  await t.close();
});

test('SshTunnel forward refused', () => withServer(async (srv) => {
  const port = await freePort();
  const t = new SshTunnel(cfg(srv));
  try {
    await t.connect();
    const err = await rejectsWith(t.openChannel('127.0.0.1', port), 'SSH_FORWARD');
    assert.ok(err.message.includes(`127.0.0.1:${port}`), err.message);
  } finally {
    await t.close();
  }
}));

test('SshTunnel forward stalls', () => withServer(async (srv) => {
  srv.stallPorts.add(echoPort);
  const t = new SshTunnel(cfg(srv, { timeoutMs: 500 }));
  try {
    await t.connect();
    const started = Date.now();
    await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_FORWARD');
    assert.ok(Date.now() - started <= 500 + 500, `took ${Date.now() - started} ms`);
  } finally {
    await t.close();
  }
}));

test('SshTunnel drop then one reconnect', () => withServer(async (srv) => {
  let lost = 0;
  const t = new SshTunnel(cfg(srv), { onLost: () => { lost++; } });
  try {
    await t.connect();
    srv.dropAll();
    const ch = await t.openChannel('127.0.0.1', echoPort);
    assert.equal(await ping(ch), 'ping');
    ch.destroy();
    assert.equal(srv.connections, 2);
    // Success re-arms the retry for the next drop.
    srv.dropAll();
    await waitFor(() => srv.connections === 3);
    const ch2 = await t.openChannel('127.0.0.1', echoPort);
    assert.equal(await ping(ch2), 'ping');
    ch2.destroy();
    assert.equal(lost, 0);
  } finally {
    await t.close();
  }
}));

test('SshTunnel failed reconnect rejects pending channels', async () => {
  const srv = await startTestSshServer({ clientPublicKey: clientPair.public });
  const losses: SshTunnelError[] = [];
  const t = new SshTunnel(cfg(srv), { onLost: (e) => { losses.push(e); } });
  try {
    await t.connect();
    srv.dropAll();
    await srv.close();
    await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_LOST');
    await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_LOST');
    assert.equal(losses.length, 1);
    assert.equal(losses[0].code, 'SSH_LOST');
    assert.ok(losses[0].message.includes(`127.0.0.1:${srv.port}`));
  } finally {
    await t.close();
  }
  assert.equal(losses.length, 1);
});

test('SshTunnel close is final', () => withServer(async (srv) => {
  let lost = 0;
  const t = new SshTunnel(cfg(srv), { onLost: () => { lost++; } });
  await t.connect();
  await t.close();
  await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_CLOSED');
  await rejectsWith(t.connect(), 'SSH_CLOSED');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(srv.connections, 1);
  assert.equal(lost, 0);
}));

test('SshTunnel close during a reconnect wins', () => withServer(async (srv) => {
  let lost = 0;
  const t = new SshTunnel(cfg(srv), { onLost: () => { lost++; } });
  await t.connect();
  srv.holdNew = true;
  srv.dropAll();
  await waitFor(() => srv.connections === 2);
  const pending = t.openChannel('127.0.0.1', echoPort);
  const started = Date.now();
  await t.close();
  assert.ok(Date.now() - started < 1500);
  await rejectsWith(pending, 'SSH_CLOSED');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lost, 0);
  srv.dropAll();
}));

test('SshTunnel close destroys a client that will not end', async () => {
  const fake = new EventEmitter() as EventEmitter & { connect(): void; end(): void; destroy(): void; destroyed: number };
  fake.destroyed = 0;
  fake.connect = () => { process.nextTick(() => { fake.emit('handshake', {}); fake.emit('ready'); }); };
  fake.end = () => {};
  fake.destroy = () => { fake.destroyed++; process.nextTick(() => fake.emit('close')); };
  const t = new SshTunnel(cfg({ port: 1, hostKeyFingerprint: OTHER_FINGERPRINT }), {
    createClient: () => fake as unknown as Client,
  });
  await t.connect();
  const started = Date.now();
  await keptAlive(t.close());
  const took = Date.now() - started;
  assert.ok(took >= 900 && took < 1500, `took ${took} ms`);
  assert.equal(fake.destroyed, 1);
});

test('SshTunnel a host key that changes on reconnect is SSH_LOST carrying the mismatch', () => withServer(async (srv) => {
  const losses: SshTunnelError[] = [];
  const t = new SshTunnel(cfg(srv), { onLost: (e) => { losses.push(e); } });
  try {
    await t.connect();
    const trusted = srv.hostKeyFingerprint;
    srv.rotateHostKey();
    srv.dropAll();
    for (const err of [
      await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_LOST'),
      await rejectsWith(t.openChannel('127.0.0.1', echoPort), 'SSH_LOST'),
    ]) {
      assert.deepEqual(err.hostKey, { status: 'mismatch', fingerprint: srv.hostKeyFingerprint, expected: trusted });
      assert.ok(err.message.includes('has changed'), err.message);
    }
    assert.equal(losses.length, 1);
    assert.deepEqual(losses[0].hostKey, { status: 'mismatch', fingerprint: srv.hostKeyFingerprint, expected: trusted });
    assert.ok(losses[0].message.startsWith(`Lost the SSH connection to the bastion at 127.0.0.1:${srv.port}.`));
  } finally {
    await t.close();
  }
}));

type FakeClient = EventEmitter & { connect(): void; end(): void; destroy(): void; forwardOut(...a: unknown[]): void; destroyed: number };

function fakeClient(onConnect: (f: FakeClient) => void): FakeClient {
  const f = new EventEmitter() as FakeClient;
  f.destroyed = 0;
  f.connect = () => process.nextTick(() => onConnect(f));
  f.end = () => {};
  f.destroy = () => { f.destroyed++; };
  f.forwardOut = () => { throw new Error('Not connected'); };
  return f;
}

test('SshTunnel a client that never closes after a disconnect gives SSH_LOST and leaves no listener', async () => {
  const fake = fakeClient((f) => { f.emit('handshake', {}); f.emit('ready'); });
  const t = new SshTunnel(cfg({ port: 1, hostKeyFingerprint: OTHER_FINGERPRINT }, { timeoutMs: 200 }), {
    createClient: () => fake as unknown as Client,
  });
  await t.connect();
  const before = fake.listenerCount('close');
  const err = await keptAlive(rejectsWith(t.openChannel('127.0.0.1', 3306), 'SSH_LOST'));
  assert.ok(!err.message.includes('database'), err.message);
  assert.equal(fake.listenerCount('close'), before);
  await keptAlive(t.close());
});

test('SshTunnel a close right after ready does not leave a dead client marked ready', async () => {
  const fake = fakeClient((f) => { f.emit('handshake', {}); f.emit('ready'); f.emit('close'); });
  const t = new SshTunnel(cfg({ port: 1, hostKeyFingerprint: OTHER_FINGERPRINT }), {
    createClient: () => fake as unknown as Client,
  });
  await keptAlive(rejectsWith(t.connect(), 'SSH_UNREACHABLE'));
  assert.ok(fake.destroyed >= 1);
  await t.close();
});
