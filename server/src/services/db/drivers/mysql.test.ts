import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createConnection } from 'mysql2/promise';
import type { DbConnectOptions } from './types.js';
import { buildMysqlConfig, mysqlDriver } from './mysql.js';

const opts = (over: Partial<DbConnectOptions> = {}): DbConnectOptions => ({
  host: 'db.example.com', port: 3306, user: 'u', password: 'hunter2-pw', tls: 'off', connectTimeoutMs: 2000, ...over,
});

test('buildMysqlConfig never enables a cleartext password plugin', () => {
  for (const tls of ['verify', 'encrypt', 'off'] as const) {
    for (const host of ['db.example.com', 'localhost']) {
      const c = buildMysqlConfig(opts({ tls, host }));
      assert.equal(c.enableCleartextPlugin, false, `${tls} ${host}`);
      assert.ok(!c.authPlugins || !Object.prototype.hasOwnProperty.call(c.authPlugins, 'mysql_clear_password'));
    }
  }
});

test('buildMysqlConfig off + remote host: no TLS, no RSA public key retrieval', () => {
  const c = buildMysqlConfig(opts({ tls: 'off' }));
  assert.equal(c.ssl, undefined);
  assert.equal(c.allowPublicKeyRetrieval, false);
});

test('buildMysqlConfig off + loopback host: public key retrieval allowed (local dev MySQL)', () => {
  for (const host of ['localhost', '127.0.0.1', '::1']) {
    assert.equal(buildMysqlConfig(opts({ tls: 'off', host })).allowPublicKeyRetrieval, true, host);
  }
});

test('buildMysqlConfig verify: chain and host name checked; encrypt: no checks', () => {
  assert.deepEqual(buildMysqlConfig(opts({ tls: 'verify' })).ssl, { rejectUnauthorized: true, verifyIdentity: true });
  assert.deepEqual(buildMysqlConfig(opts({ tls: 'encrypt' })).ssl, { rejectUnauthorized: false });
  assert.equal(buildMysqlConfig(opts({ tls: 'verify' })).allowPublicKeyRetrieval, false);
});

// ---- A fake MySQL server: just enough handshake to reach the auth step. ----

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const packet = (seq: number, payload: Buffer) => {
  const h = Buffer.alloc(4);
  h.writeUIntLE(payload.length, 0, 3);
  h[3] = seq;
  return Buffer.concat([h, payload]);
};
function greeting(plugin: string): Buffer {
  // PROTOCOL_41 | SECURE_CONNECTION | PLUGIN_AUTH and friends; no CLIENT_SSL.
  const caps = 0x1 | 0x2 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x20000 | 0x80000 | 0x200000;
  return Buffer.concat([
    Buffer.from([10]), Buffer.from('8.0.99-fake\0'), u32(7), Buffer.alloc(8, 0x61), Buffer.from([0]),
    u16(caps & 0xffff), Buffer.from([45]), u16(2), u16(caps >>> 16), Buffer.from([21]), Buffer.alloc(10),
    Buffer.alloc(12, 0x62), Buffer.from([0]), Buffer.from(`${plugin}\0`),
  ]);
}

type Scenario = 'full-auth' | 'clear-password';
async function fakeServer(scenario: Scenario) {
  const received: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const len = buf.readUIntLE(0, 3);
        if (buf.length < 4 + len) break;
        const seq = buf[3];
        received.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
        if (received.length === 1) {
          // Answer the handshake response with the auth step under test.
          const reply = scenario === 'full-auth'
            ? Buffer.from([0x01, 0x04]) // AuthMoreData: perform full authentication
            : Buffer.concat([Buffer.from([0xfe]), Buffer.from('mysql_clear_password\0')]);
          s.write(packet(seq + 1, reply));
        } else {
          s.destroy();
        }
      }
    });
    s.write(packet(0, greeting('caching_sha2_password')));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: async () => { sockets.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)); },
  };
}

/** Connect with the driver's config for a remote host, but aimed at the local fake server. */
async function connectRemoteConfig(port: number) {
  const cfg = { ...buildMysqlConfig(opts({ tls: 'off' })), host: '127.0.0.1', port };
  return createConnection(cfg).then((c) => { c.destroy(); return null; }, (e: { code?: string }) => e);
}

test('TLS off, remote host: full auth refuses to fetch the RSA public key', async () => {
  const srv = await fakeServer('full-auth');
  try {
    const err = await connectRemoteConfig(srv.port);
    assert.equal(err?.code, 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED');
    // Only the handshake response went out: no key request (0x02), no password.
    assert.equal(srv.received.length, 1);
    assert.ok(!srv.received[0].includes(Buffer.from('hunter2-pw')));
  } finally {
    await srv.close();
  }
});

test('TLS off: a server switching to mysql_clear_password is refused', async () => {
  const srv = await fakeServer('clear-password');
  try {
    const err = await connectRemoteConfig(srv.port);
    assert.equal(err?.code, 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED');
    assert.ok(!Buffer.concat(srv.received).includes(Buffer.from('hunter2-pw')));
  } finally {
    await srv.close();
  }
});

test('TLS off, loopback host: the driver may fetch the RSA public key', async () => {
  const srv = await fakeServer('full-auth');
  try {
    await mysqlDriver.connect(opts({ host: '127.0.0.1', port: srv.port, tls: 'off' })).then(
      (c) => c.destroy?.(),
      () => {},
    );
    assert.equal(srv.received.length, 2);
    assert.deepEqual([...srv.received[1]], [0x02]); // request public key
  } finally {
    await srv.close();
  }
});
