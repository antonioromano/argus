import type { DataSource, DataSourceSsh, TestConnectionResult, TestConnectionStep } from '@argus/shared';
import { withDeadline } from './deadline.js';
import { connectOptionsFor, describeDbError, TLS_REFUSED_CODES } from './connectOptions.js';
import type { DbConnection, DbConnectOptions, DbDriver } from './drivers/types.js';
import { SshTunnel, type SshTunnelConfig } from './ssh/SshTunnel.js';
import { SshTunnelError } from './ssh/errors.js';
import { readPrivateKeyFile } from './ssh/sshIdentity.js';

const AUTH_CODES = new Set(['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR']);

/** The `ssh` step error when the source uses the Argus key and none is saved for it yet. */
export const ARGUS_KEY_NOT_SAVED = 'Save the data source to create its key, then add the public key to the bastion.';

export interface TestSecrets {
  password: string | null;
  sshPassphrase?: string | null;
  /** Argus key, or null when none is saved for this target. */
  sshKey?: string | null;
}

const newTunnel = (cfg: SshTunnelConfig): SshTunnel => new SshTunnel(cfg);

/**
 * mysql2 folds TCP connect, handshake and authentication into one
 * `createConnection` promise, so the phases cannot be timed separately.
 * We split by error code instead: auth-denied errors mean the server was
 * reached (connect ok, login failed); anything else (ECONNREFUSED, ETIMEDOUT,
 * ENOTFOUND, handshake errors, unknown) is a connect failure. The `ms` of the
 * connect and login steps is the one combined measured span, not a per-phase split.
 */
async function runDbPhases(
  opts: DbConnectOptions,
  password: string | null,
  driver: Pick<DbDriver, 'connect'>,
  steps: TestConnectionStep[],
): Promise<TestConnectionResult> {
  const t0 = Date.now();
  const timeoutMs = opts.connectTimeoutMs;
  let conn: DbConnection;
  try {
    conn = await driver.connect(opts);
  } catch (err) {
    const ms = Date.now() - t0;
    const code = (err as { code?: string })?.code ?? '';
    const error = describeDbError(err, password);
    // The server was reached: auth denied, or it wants the password without TLS.
    if (AUTH_CODES.has(code) || TLS_REFUSED_CODES.has(code)) {
      steps.push({ id: 'connect', ok: true, ms }, { id: 'login', ok: false, ms, error });
    } else {
      steps.push({ id: 'connect', ok: false, ms, error });
    }
    // A bastion refusing its key on a channel retry (SSH_LOST) still names the host key.
    const hostKey = err instanceof SshTunnelError ? err.hostKey : undefined;
    return hostKey ? { ok: false, steps, hostKey } : { ok: false, steps };
  }

  try {
    const connectMs = Date.now() - t0;
    steps.push({ id: 'connect', ok: true, ms: connectMs }, { id: 'login', ok: true, ms: connectMs });
    const q0 = Date.now();
    try {
      await withDeadline(conn.query('SELECT 1'), timeoutMs, `Query timed out after ${timeoutMs} ms`);
      steps.push({ id: 'query', ok: true, ms: Date.now() - q0 });
    } catch (err) {
      conn.destroy?.(); // a stalled server must not keep the socket (or close()) hanging
      steps.push({ id: 'query', ok: false, ms: Date.now() - q0, error: describeDbError(err, password) });
      return { ok: false, steps };
    }
    return { ok: true, steps, serverVersion: conn.serverVersion() };
  } finally {
    await withDeadline(conn.close(), 1000, 'close timed out').catch(() => {});
  }
}

/**
 * Test connection, one step per hop. Without `ds.ssh`: connect, login, query. With it, the
 * bastion hops come first: `ssh` (reached it, host key trusted) and `sshAuth` (key accepted),
 * then the DB phases through a short-lived tunnel of this test's own (never the shared
 * TunnelManager), closed before returning. `host` stays the real DB host (TLS reads it).
 */
export async function testConnection(
  ds: DataSource,
  secrets: TestSecrets,
  driver: Pick<DbDriver, 'connect'>,
  openTunnel: (cfg: SshTunnelConfig) => SshTunnel = newTunnel,
): Promise<TestConnectionResult> {
  const steps: TestConnectionStep[] = [];
  const opts = connectOptionsFor(ds, secrets.password);
  if (!ds.ssh) return runDbPhases(opts, secrets.password, driver, steps);

  const t0 = Date.now();
  const sshFailed = (err: unknown): TestConnectionResult => {
    steps.push({ id: 'ssh', ok: false, ms: Date.now() - t0, error: sshErrorText(err, secrets) });
    const hostKey = err instanceof SshTunnelError ? err.hostKey : undefined;
    return hostKey ? { ok: false, steps, hostKey } : { ok: false, steps };
  };

  let privateKey: string | Buffer;
  try {
    privateKey = await loadKey(ds.ssh, secrets);
  } catch (err) {
    return sshFailed(err);
  }

  const tunnel = openTunnel({
    host: ds.ssh.host,
    port: ds.ssh.port,
    user: ds.ssh.user,
    privateKey,
    passphrase: secrets.sshPassphrase ?? null,
    expectedFingerprint: ds.ssh.hostKeyFingerprint ?? null,
    timeoutMs: opts.connectTimeoutMs,
  });
  try {
    try {
      const { reachedMs, authMs } = await tunnel.connect();
      steps.push({ id: 'ssh', ok: true, ms: reachedMs }, { id: 'sshAuth', ok: true, ms: Math.max(0, authMs - reachedMs) });
    } catch (err) {
      if (!(err instanceof SshTunnelError) || err.code !== 'SSH_AUTH') return sshFailed(err);
      // Reached and verified, then the key was refused. The error carries no split, so both
      // steps show the one measured span.
      const ms = Date.now() - t0;
      steps.push({ id: 'ssh', ok: true, ms }, { id: 'sshAuth', ok: false, ms, error: err.message });
      return { ok: false, steps };
    }
    return await runDbPhases(
      { ...opts, stream: () => tunnel.stream(ds.host, ds.port) },
      secrets.password, driver, steps,
    );
  } finally {
    await tunnel.close();
  }
}

/** The private key: the file at `keyPath` (`~/` allowed), or the saved Argus key. */
async function loadKey(ssh: DataSourceSsh, secrets: TestSecrets): Promise<string | Buffer> {
  if (ssh.keySource === 'argus') {
    if (!secrets.sshKey) throw new SshTunnelError('SSH_KEY', ARGUS_KEY_NOT_SAVED);
    return secrets.sshKey;
  }
  return readPrivateKeyFile(ssh.keyPath ?? '');
}

/**
 * SshTunnelError copy never carries key material. Anything else is unexpected: redact the
 * password and passphrase from it all the same.
 */
function sshErrorText(err: unknown, secrets: TestSecrets): string {
  if (err instanceof SshTunnelError) return err.message;
  let msg = describeDbError(err, secrets.password);
  if (secrets.sshPassphrase) msg = msg.split(secrets.sshPassphrase).join('***');
  return msg;
}
