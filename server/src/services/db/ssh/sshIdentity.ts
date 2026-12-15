import { createHash, generateKeyPairSync, randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import ssh2 from 'ssh2';
import { SshTunnelError, sshCopy } from './errors.js';

/** An OpenSSH SHA256 fingerprint: `SHA256:` + unpadded base64 of a 32-byte digest. */
export const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** The fingerprint `ssh-keygen -lf` prints for a host key blob (the wire-format public key). */
export function hostKeyFingerprint(keyBlob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
}

/** An SSH wire-format string: uint32 length, then the bytes. */
function sshString(b: Buffer | string): Buffer {
  const buf = typeof b === 'string' ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
}

function sshUint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/**
 * A new ed25519 key pair for an Argus-held SSH identity. `privateKey` is an unencrypted OpenSSH
 * PEM that only the Keychain may hold; `publicKey` is the `ssh-ed25519 AAAA… <comment>` line.
 *
 * Encoded here from node:crypto's raw key, not with ssh2's keygen: ssh2 strips every leading
 * zero byte from the public key, so about 1 in 256 of its ed25519 keys carry a 31-byte public
 * key that its own `parseKey` rejects ("Malformed OpenSSH private key").
 */
export function generateArgusKeyPair(comment: string): { privateKey: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url');
  if (pub.length !== 32 || seed.length !== 32) throw new Error('Unexpected ed25519 key size');

  const pubBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = randomBytes(4);
  let secret = Buffer.concat([
    check, check,
    sshString('ssh-ed25519'), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(comment),
  ]);
  // Pad to the cipher block size (8 for "none") with 1, 2, 3, …
  const padLen = (8 - (secret.length % 8)) % 8;
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: padLen }, (_, i) => i + 1))]);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    sshString('none'), sshString('none'), sshString(''),
    sshUint32(1), sshString(pubBlob), sshString(secret),
  ]);
  const b64 = body.toString('base64').replace(/.{1,70}/g, '$&\n');
  const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}-----END OPENSSH PRIVATE KEY-----\n`;
  const line = `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}`;
  assertSigningPair(pem, line);
  return { privateKey: pem, publicKey: line };
}

/** The encoding above must round-trip through ssh2: parse both halves, sign with one, verify with the other. */
function assertSigningPair(pem: string, line: string): void {
  const priv = ssh2.utils.parseKey(pem);
  const pub = ssh2.utils.parseKey(line);
  const data = randomBytes(32);
  if (priv instanceof Error || Array.isArray(priv) || !priv.isPrivateKey()
    || pub instanceof Error || Array.isArray(pub)
    || !priv.getPublicSSH().equals(pub.getPublicSSH())
    || pub.verify(data, priv.sign(data) as Buffer) !== true) {
    throw new Error("The generated SSH key pair doesn't round-trip");
  }
}

/** The largest private key file Argus reads. Real keys are a few KB. */
export const MAX_KEY_FILE_BYTES = 65536;

function readReason(err: unknown): string {
  switch ((err as NodeJS.ErrnoException)?.code) {
    case 'ENOENT': return "the file doesn't exist";
    case 'ENOTDIR': return "a folder in the path doesn't exist";
    case 'EACCES':
    case 'EPERM': return 'permission denied';
    case 'EISDIR': return "it's a folder, not a file";
    case 'ELOOP': return 'too many symbolic links';
    default: return (err as NodeJS.ErrnoException)?.code ?? 'unknown error';
  }
}

/**
 * Read a private key file. A leading `~/` expands to the home directory; the path must then be
 * absolute and name a regular file of at most 64 KB. Throws `SshTunnelError('SSH_KEY')`.
 */
export async function readPrivateKeyFile(keyPath: string): Promise<Buffer> {
  const full = keyPath.startsWith('~/') ? path.join(os.homedir(), keyPath.slice(2)) : keyPath;
  const fail = (reason: string) => new SshTunnelError('SSH_KEY', sshCopy.keyRead(full, reason));
  if (!path.isAbsolute(full)) throw fail('the path must be absolute');
  // stat before open: opening a FIFO for reading would block until a writer shows up.
  const check = async (stat: () => Promise<import('fs').Stats>) => {
    let st;
    try { st = await stat(); } catch (err) { throw fail(readReason(err)); }
    if (st.isDirectory()) throw fail("it's a folder, not a file");
    if (!st.isFile()) throw fail("it isn't a regular file");
    if (st.size > MAX_KEY_FILE_BYTES) throw fail('the file is larger than 64 KB');
  };
  await check(() => fs.stat(full));
  let fh: fs.FileHandle;
  try { fh = await fs.open(full, 'r'); } catch (err) { throw fail(readReason(err)); }
  try {
    await check(() => fh.stat());
    let buf: Buffer;
    try { buf = await fh.readFile(); } catch (err) { throw fail(readReason(err)); }
    if (buf.length > MAX_KEY_FILE_BYTES) throw fail('the file is larger than 64 KB');
    return buf;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** The content of a `.pub` file: `ssh-ed25519 AAAA…`, `ecdsa-sha2-nistp256 AAAA…`. */
const PUBLIC_KEY_LINE_RE = /^(ssh-|ecdsa-)\S+ [A-Za-z0-9+/=]+/;

/**
 * Throw `SshTunnelError('SSH_KEY')` unless `key` parses as a private key with `passphrase`.
 * The message is fixed copy: it never carries the key, the passphrase or the parser's text.
 */
export function assertUsableKey(key: string | Buffer, passphrase: string | null): void {
  const text = typeof key === 'string' ? key : key.toString('utf8');
  if (PUBLIC_KEY_LINE_RE.test(text.trimStart())) throw new SshTunnelError('SSH_KEY', sshCopy.keyPublic());
  let parsed: ReturnType<typeof ssh2.utils.parseKey>;
  try {
    parsed = ssh2.utils.parseKey(key, passphrase ?? undefined);
  } catch {
    throw new SshTunnelError('SSH_KEY', sshCopy.keyParse());
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || first instanceof Error) throw new SshTunnelError('SSH_KEY', sshCopy.keyParse());
  if (!first.isPrivateKey()) throw new SshTunnelError('SSH_KEY', sshCopy.keyPublic());
}
