import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { FINGERPRINT_RE, assertUsableKey, generateArgusKeyPair, hostKeyFingerprint, readPrivateKeyFile } from './sshIdentity.js';
import { SshTunnelError } from './errors.js';
import { SshTunnel } from './SshTunnel.js';

// A throwaway ed25519 PUBLIC key made with `ssh-keygen -t ed25519`; the expected value is its
// `ssh-keygen -lf` output. Only the public half was ever kept.
const FIXTURE_BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIADWr9Y0RPmyLC864IOpizqawdHGoRqa+7Oo/Hqu28tv';
const FIXTURE_FINGERPRINT = 'SHA256:bYkOTJkRhRan65rALE5R7JM8EHGwJtWKAs0DMVoP+BA';

test('hostKeyFingerprint matches OpenSSH', () => {
  const fp = hostKeyFingerprint(Buffer.from(FIXTURE_BLOB, 'base64'));
  assert.equal(fp, FIXTURE_FINGERPRINT);
  assert.match(fp, FINGERPRINT_RE);
});

test('FINGERPRINT_RE takes only an OpenSSH SHA256 fingerprint', () => {
  for (const bad of ['md5:aa', 'SHA256:x', `${FIXTURE_FINGERPRINT}=`, `sha256:${FIXTURE_FINGERPRINT.slice(7)}`, ` ${FIXTURE_FINGERPRINT}`]) {
    assert.doesNotMatch(bad, FINGERPRINT_RE, bad);
  }
});

test('generateArgusKeyPair makes an ed25519 pair with the comment', () => {
  const { privateKey, publicKey } = generateArgusKeyPair('argus-x');
  assert.ok(publicKey.startsWith('ssh-ed25519 '));
  assert.ok(publicKey.endsWith(' argus-x'));
  assert.ok(privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));
  assert.ok(!(ssh2.utils.parseKey(privateKey) instanceof Error));
  assert.notEqual(generateArgusKeyPair('argus-x').publicKey, publicKey);
});

test('generateArgusKeyPair: every key parses and signs (3000 pairs)', () => {
  // ssh2's own ed25519 keygen strips leading zero bytes from the public key, so ~1 in 256
  // of its keys come out with a 31-byte key that parseKey rejects. Ours must never.
  const data = Buffer.from('argus');
  for (let i = 0; i < 3000; i++) {
    const { privateKey, publicKey } = generateArgusKeyPair('argus-x');
    const parsed = ssh2.utils.parseKey(privateKey);
    assert.ok(!(parsed instanceof Error), `pair ${i}: ${String(parsed)}`);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    assert.equal(key.type, 'ssh-ed25519');
    assert.ok(key.isPrivateKey());
    const blob = Buffer.from(publicKey.split(' ')[1], 'base64');
    assert.ok(key.getPublicSSH().equals(blob), `pair ${i}: public key mismatch`);
    const pub = ssh2.utils.parseKey(publicKey);
    assert.ok(!(pub instanceof Error) && !Array.isArray(pub));
    assert.equal(pub.verify(data, key.sign(data) as Buffer), true, `pair ${i}: sign/verify`);
  }
});

test('generateArgusKeyPair encodes a public key that starts with a zero byte', () => {
  // Force the case ssh2 gets wrong: find a pair whose raw public key starts with 0x00.
  for (let i = 0; i < 5000; i++) {
    const { privateKey, publicKey } = generateArgusKeyPair('z');
    const blob = Buffer.from(publicKey.split(' ')[1], 'base64');
    if (blob[4 + 11 + 4] !== 0x00) continue;
    assert.equal(blob.readUInt32BE(4 + 11), 32);
    assert.ok(!(ssh2.utils.parseKey(privateKey) instanceof Error));
    return;
  }
  assert.fail('no pair with a leading zero byte in 5000 tries');
});

// ---- key problems fail before connecting ----
// Every key here is generated in memory per run and written only to a fresh temp dir.

const PASSPHRASE = 'tunnel-pass-7f3e';
const WRONG_PASSPHRASE = 'not-it-9c1d';
const argusPair = generateArgusKeyPair('plain');
const plainPair = { private: argusPair.privateKey, public: argusPair.publicKey };
/** ssh2's keygen sometimes emits an unparsable ed25519 key (see generateArgusKeyPair): retry. */
const encryptedPair = (() => {
  for (;;) {
    const k = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr', rounds: 4 });
    if (!(ssh2.utils.parseKey(k.private, PASSPHRASE) instanceof Error)) return k;
  }
})();

/** The base64 body lines of a PEM, and the blob of a `type blob comment` public line. */
function secretFragments(): string[] {
  const body = (pem: string) => pem.split('\n').filter((l) => l && !l.startsWith('-----')).map((l) => l.trim());
  return [
    ...body(plainPair.private),
    ...body(encryptedPair.private),
    plainPair.public.split(' ')[1],
    PASSPHRASE,
    WRONG_PASSPHRASE,
  ];
}

function assertNoSecret(message: string): void {
  for (const f of secretFragments()) assert.ok(!message.includes(f), `message leaks key material: ${message}`);
}

async function keyErr(p: Promise<unknown> | (() => unknown)): Promise<SshTunnelError> {
  try {
    if (typeof p === 'function') p(); else await p;
  } catch (err) {
    assert.ok(err instanceof SshTunnelError, String(err));
    assert.equal(err.code, 'SSH_KEY');
    assertNoSecret(err.message);
    return err;
  }
  assert.fail('expected SSH_KEY');
}

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'argus-ssh-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const PARSE_COPY = "Can't use the private key: the passphrase is wrong or the key format isn't supported.";
const PUBLIC_COPY = 'That file is a public key. Choose the private key (the file without .pub).';

test('readPrivateKeyFile: a missing file gives SSH_KEY with the path', () => withTmp(async (dir) => {
  const p = path.join(dir, 'id_missing');
  const err = await keyErr(readPrivateKeyFile(p));
  assert.ok(err.message.startsWith(`Can't read the private key file ${p}: `), err.message);
}));

test('readPrivateKeyFile: a directory gives SSH_KEY', () => withTmp(async (dir) => {
  const err = await keyErr(readPrivateKeyFile(dir));
  assert.ok(err.message.includes(dir));
}));

test('readPrivateKeyFile: a 70000-byte file gives SSH_KEY', () => withTmp(async (dir) => {
  const p = path.join(dir, 'big.bin');
  await fs.writeFile(p, Buffer.alloc(70000, 0x41));
  await keyErr(readPrivateKeyFile(p));
}));

test('readPrivateKeyFile: a relative path gives SSH_KEY', async () => {
  await keyErr(readPrivateKeyFile('id_test'));
});

test('readPrivateKeyFile: ~/ expands to the home directory', async () => {
  const name = `argus-missing-${process.pid}-${Date.now()}`;
  const err = await keyErr(readPrivateKeyFile(`~/${name}`));
  assert.ok(err.message.includes(path.join(os.homedir(), name)), err.message);
});

test('readPrivateKeyFile reads a key file', () => withTmp(async (dir) => {
  const p = path.join(dir, 'id_test');
  await fs.writeFile(p, plainPair.private, { mode: 0o600 });
  const buf = await readPrivateKeyFile(p);
  assert.equal(buf.toString(), plainPair.private);
  assertUsableKey(buf, null);
}));

test('assertUsableKey: an encrypted key with the wrong passphrase or none gives the parse copy', () => withTmp(async (dir) => {
  const p = path.join(dir, 'id_test');
  await fs.writeFile(p, encryptedPair.private, { mode: 0o600 });
  const buf = await readPrivateKeyFile(p);
  assert.equal((await keyErr(() => assertUsableKey(buf, WRONG_PASSPHRASE))).message, PARSE_COPY);
  assert.equal((await keyErr(() => assertUsableKey(buf, null))).message, PARSE_COPY);
  assertUsableKey(buf, PASSPHRASE);
}));

test("assertUsableKey: a .pub file's content gives the public-key copy", () => withTmp(async (dir) => {
  const p = path.join(dir, 'id_test.pub');
  await fs.writeFile(p, plainPair.public + '\n');
  const buf = await readPrivateKeyFile(p);
  assert.equal((await keyErr(() => assertUsableKey(buf, null))).message, PUBLIC_COPY);
  assert.equal((await keyErr(() => assertUsableKey(plainPair.public, PASSPHRASE))).message, PUBLIC_COPY);
}));

test('assertUsableKey: garbage gives the parse copy', async () => {
  assert.equal((await keyErr(() => assertUsableKey('not a key', null))).message, PARSE_COPY);
});

test('key problems fail before connecting', async () => {
  let created = 0;
  const createClient = () => { created++; throw new Error('must not connect'); };
  const base = { host: '127.0.0.1', port: 22, user: 'argus', expectedFingerprint: null, timeoutMs: 1000 };
  for (const [privateKey, passphrase, copy] of [
    [encryptedPair.private, WRONG_PASSPHRASE, PARSE_COPY],
    [encryptedPair.private, null, PARSE_COPY],
    [plainPair.public, null, PUBLIC_COPY],
  ] as const) {
    const t = new SshTunnel({ ...base, privateKey, passphrase }, { createClient });
    const err = await keyErr(t.connect());
    assert.equal(err.message, copy);
    await t.close();
  }
  assert.equal(created, 0);
});
