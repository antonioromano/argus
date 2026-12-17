import type { DataSource } from '@argus/shared';
import { effectiveTlsMode, TLS_REFUSED_MESSAGE } from './tls.js';
import type { DbConnectOptions, DbSshTarget } from './drivers/types.js';
import { SshTunnelError, sshCopy } from './ssh/errors.js';
import { readPrivateKeyFile } from './ssh/sshIdentity.js';

export const DEFAULT_CONNECT_TIMEOUT_MS = 10000;

/** mysql2 refusing to send the password without TLS (see buildMysqlConfig). */
export const TLS_REFUSED_CODES: ReadonlySet<string> = new Set(['PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'MYSQL_CLEAR_PASSWORD_NOT_ENABLED']);

/** The driver options for a data source: effective TLS mode, default connect timeout. */
export function connectOptionsFor(ds: DataSource, password: string | null): DbConnectOptions {
  return {
    host: ds.host,
    port: ds.port,
    user: ds.user,
    password,
    database: ds.database,
    tls: effectiveTlsMode(ds),
    connectTimeoutMs: ds.options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  };
}

/**
 * The SSH hop of a data source for the TunnelManager, or undefined without one. The private key is
 * read only when a tunnel opens (`loadKey`): the key file, or the Argus key from the Keychain.
 * Tunnels are shared by `shareKey`: the data source plus every hop field, host key included, so a
 * changed hop or a newly trusted key never reuses a tunnel made for the old one.
 */
export function sshTargetFor(
  ds: DataSource,
  secrets: { sshPassphrase: string | null; argusKey: () => string | null },
): DbSshTarget | undefined {
  const ssh = ds.ssh;
  if (!ssh) return undefined;
  const keySource = ssh.keySource ?? 'file';
  const hostKeyFingerprint = ssh.hostKeyFingerprint ?? null;
  return {
    dataSourceId: ds.id,
    shareKey: JSON.stringify([ds.id, ssh.host, ssh.port, ssh.user, keySource, ssh.keyPath ?? null, hostKeyFingerprint]),
    host: ssh.host,
    port: ssh.port,
    user: ssh.user,
    hostKeyFingerprint,
    passphrase: secrets.sshPassphrase,
    loadKey: async () => {
      if (keySource !== 'argus') return readPrivateKeyFile(ssh.keyPath ?? '');
      const key = secrets.argusKey();
      if (!key) throw new SshTunnelError('SSH_KEY', sshCopy.argusKeyNotSaved());
      return key;
    },
  };
}

/**
 * User-facing text for a connect or query error, on every path (Test
 * connection, pools). Never contains the password: a refused cleartext
 * password gets the fixed TLS message, anything else is redacted.
 */
export function describeDbError(err: unknown, password: string | null): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && TLS_REFUSED_CODES.has(code)) return TLS_REFUSED_MESSAGE;
  let msg = err instanceof Error ? err.message : String(err);
  if (password) msg = msg.split(password).join('***');
  return msg;
}
