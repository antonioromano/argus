import { createHash } from 'crypto';
import ssh2 from 'ssh2';

/** An OpenSSH SHA256 fingerprint: `SHA256:` + unpadded base64 of a 32-byte digest. */
export const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** The fingerprint `ssh-keygen -lf` prints for a host key blob (the wire-format public key). */
export function hostKeyFingerprint(keyBlob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
}

/**
 * A new ed25519 key pair for an Argus-held SSH identity. `privateKey` is an unencrypted OpenSSH
 * PEM that only the Keychain may hold; `publicKey` is the `ssh-ed25519 AAAA… <comment>` line.
 */
export function generateArgusKeyPair(comment: string): { privateKey: string; publicKey: string } {
  const r = ssh2.utils.generateKeyPairSync('ed25519', { comment });
  return { privateKey: r.private, publicKey: r.public };
}
