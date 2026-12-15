import { test } from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { FINGERPRINT_RE, generateArgusKeyPair, hostKeyFingerprint } from './sshIdentity.js';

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
