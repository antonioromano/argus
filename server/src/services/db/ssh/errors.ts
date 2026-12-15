import type { SshHostKeyCheck } from '@argus/shared';

export type SshErrorCode = 'SSH_KEY' | 'SSH_UNREACHABLE' | 'SSH_HOST_KEY_UNKNOWN' | 'SSH_HOST_KEY_MISMATCH'
  | 'SSH_AUTH' | 'SSH_FORWARD' | 'SSH_LOST' | 'SSH_CLOSED';

/** An SSH tunnel failure. The message is user-facing copy and never carries key material. */
export class SshTunnelError extends Error {
  constructor(readonly code: SshErrorCode, message: string, readonly hostKey?: SshHostKeyCheck) {
    super(message);
    this.name = 'SshTunnelError';
  }
}

/** A reason sits before the copy's own full stop, so drop any it brings. */
const bare = (reason: string): string => reason.trim().replace(/\.+$/, '');

export const sshCopy = {
  keyRead: (path: string, reason: string) => `Can't read the private key file ${path}: ${bare(reason)}.`,
  keyLoad: (reason: string) => `Can't read the SSH private key: ${bare(reason)}.`,
  keyParse: () => "Can't use the private key: the passphrase is wrong or the key format isn't supported.",
  keyPublic: () => 'That file is a public key. Choose the private key (the file without .pub).',
  unreachable: (host: string, port: number, reason: string) => `Can't reach the SSH bastion at ${host}:${port}: ${bare(reason)}.`,
  hostKeyUnknown: () => "Confirm the bastion's host key first: edit the data source and run Test connection.",
  hostKeyMismatch: (host: string, expected: string, actual: string) =>
    `The host key of ${host} has changed (expected ${expected}, got ${actual}). Someone could be intercepting the connection. If the bastion's key was replaced on purpose, edit the data source and trust the new key.`,
  auth: (user: string) => `The SSH bastion rejected the key for user ${user}.`,
  forward: (dbHost: string, dbPort: number, reason: string) =>
    `The SSH bastion couldn't reach the database at ${dbHost}:${dbPort}: ${bare(reason)}.`,
  lost: (host: string, port: number) => `Lost the SSH connection to the bastion at ${host}:${port}.`,
  closed: () => 'The SSH tunnel was closed.',
  /** The source uses the Argus key and none is saved for it yet. */
  argusKeyNotSaved: () => 'Save the data source to create its key, then add the public key to the bastion.',
};
