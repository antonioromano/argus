import ssh2 from 'ssh2';
import type { Client } from 'ssh2';
import type { Duplex } from 'stream';
import type { SshHostKeyCheck } from '@argus/shared';
import { withDeadline } from '../deadline.js';
import { SshTunnelError, sshCopy } from './errors.js';
import { lazyStream } from './lazyStream.js';
import { assertUsableKey, hostKeyFingerprint } from './sshIdentity.js';

export interface SshTunnelConfig {
  host: string; port: number; user: string;
  privateKey: string | Buffer; passphrase: string | null;
  /** null → refuse after reading the key (unknown host key). */
  expectedFingerprint: string | null;
  timeoutMs: number;
  keepaliveIntervalMs?: number; // default 15000
}

export interface SshConnectTiming { reachedMs: number; authMs: number }

export interface SshTunnelDeps {
  createClient?: () => Client;
  /** The bastion went away and the one reconnect failed. Called at most once per tunnel. */
  onLost?: (err: SshTunnelError) => void;
}

const DEFAULT_KEEPALIVE_MS = 15000;
const KEEPALIVE_COUNT_MAX = 3;
/** How long `close` lets the client end politely before destroying it. */
const CLOSE_GRACE_MS = 1000;
/** On top of `readyTimeout`, a hard bound on a whole connect attempt. */
const CONNECT_SLACK_MS = 1000;

/**
 * - `idle`: not connected yet (or the first connect failed).
 * - `connecting`: the first connect is in flight.
 * - `ready`: connected.
 * - `reconnecting`: the bastion dropped after ready; the one retry is in flight.
 * - `failed`: that retry failed. Every channel gets SSH_LOST.
 * - `closed`: `close()` was called. Every call gets SSH_CLOSED.
 */
type State = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'failed' | 'closed';

type Ssh2Error = Error & { level?: string };

/** ssh2's own words for "the connection is gone", as opposed to the bastion refusing a channel. */
const DISCONNECTED = new Set(['Not connected', 'No response from server']);

/**
 * One SSH client to a bastion, verified against a trusted host-key fingerprint and authenticated
 * with a private key only (no password, no agent). Channels are `direct-tcpip` forwards.
 *
 * After ready, a drop starts exactly one reconnect; channel requests made meanwhile wait for it.
 * A successful reconnect re-arms the retry for the next drop. A failed one fails the tunnel:
 * every pending and later channel gets SSH_LOST and `onLost` fires once. `close()` is final and
 * wins over a reconnect in flight.
 */
export class SshTunnel {
  private state: State = 'idle';
  private client: Client | null = null;
  private firstConnect: Promise<SshConnectTiming> | null = null;
  private reconnect: Promise<void> | null = null;
  /** Rejects the dial in flight; `close()` uses it so a pending connect fails now. */
  private abortDial: ((err: SshTunnelError) => void) | null = null;
  private closing: Promise<void> | null = null;
  private lostReported = false;
  /** Why the reconnect failed, when that reason must reach the user (a changed host key). */
  private lostCause: SshTunnelError | null = null;
  private readonly createClient: () => Client;
  private readonly onLost?: (err: SshTunnelError) => void;

  constructor(private readonly cfg: SshTunnelConfig, deps: SshTunnelDeps = {}) {
    this.createClient = deps.createClient ?? (() => new ssh2.Client());
    this.onLost = deps.onLost;
  }

  /** Check the key, reach the bastion, verify its host key, authenticate. Rejects SshTunnelError. */
  connect(): Promise<SshConnectTiming> {
    if (this.state === 'closed') return Promise.reject(this.closedError());
    if (this.firstConnect) return this.firstConnect;
    try {
      assertUsableKey(this.cfg.privateKey, this.cfg.passphrase);
    } catch (err) {
      return Promise.reject(err);
    }
    this.state = 'connecting';
    const p = this.dial().then(
      (timing) => {
        if (this.state === 'closed') throw this.closedError();
        this.state = 'ready';
        return timing;
      },
      (err: unknown) => {
        if (this.state !== 'closed') this.state = 'idle';
        this.firstConnect = null;
        throw err;
      },
    );
    this.firstConnect = p;
    return p;
  }

  /** A `direct-tcpip` channel to `dstHost:dstPort` as the bastion sees it, under `timeoutMs`. */
  async openChannel(dstHost: string, dstPort: number): Promise<Duplex> {
    let client = await this.usableClient();
    try {
      return await this.forward(client, dstHost, dstPort);
    } catch (err) {
      if (!DISCONNECTED.has((err as Error).message)) throw this.forwardError(dstHost, dstPort, err);
    }
    // The bastion went away under this request. Once the client has noticed, the reconnect
    // decides: retry on it once, or fail with SSH_LOST / SSH_CLOSED.
    await this.clientGone(client);
    // The bastion connection is wedged, not the database route: say so.
    if (this.client === client) throw this.lostError();
    client = await this.usableClient();
    try {
      return await this.forward(client, dstHost, dstPort);
    } catch (err) {
      throw this.forwardError(dstHost, dstPort, err);
    }
  }

  /** A Duplex usable synchronously (mysql2 `stream`): lazyStream over openChannel. */
  stream(dstHost: string, dstPort: number): Duplex {
    return lazyStream(() => this.openChannel(dstHost, dstPort));
  }

  /** Final. Ends the client, destroys it after 1000 ms if it hasn't closed. Never rejects. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state = 'closed';
    this.abortDial?.(this.closedError());
    const client = this.client;
    this.client = null;
    this.closing = client ? endClient(client) : Promise.resolve();
    return this.closing;
  }

  private async usableClient(): Promise<Client> {
    for (;;) {
      switch (this.state) {
        case 'closed': throw this.closedError();
        case 'failed': throw this.lostError();
        case 'ready': return this.client as Client;
        case 'reconnecting': await this.reconnect; break;
        case 'idle':
        case 'connecting': await this.connect(); break;
      }
    }
  }

  /** One connect attempt: a new client, bounded by readyTimeout and a hard deadline. */
  private dial(): Promise<SshConnectTiming> {
    const { host, port, user, privateKey, passphrase, expectedFingerprint, timeoutMs } = this.cfg;
    const client = this.createClient();
    const started = Date.now();
    let reachedMs = -1;
    let hostKey: SshHostKeyCheck | undefined;
    let settled = false;
    /** 'close' after 'ready' but before this.client is set: the client is dead on arrival. */
    let closedEarly = false;

    const attempt = new Promise<SshConnectTiming>((resolve, reject) => {
      const fail = (err: SshTunnelError) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      this.abortDial = fail;
      // Always listened to: an 'error' with no listener would throw. After ready, 'close' follows.
      client.on('error', (err: Ssh2Error) => fail(this.connectError(err, hostKey)));
      client.on('handshake', () => {
        if (reachedMs < 0) reachedMs = Date.now() - started;
      });
      client.once('ready', () => {
        if (settled) return;
        settled = true;
        const authMs = Date.now() - started;
        resolve({ reachedMs: reachedMs < 0 ? authMs : reachedMs, authMs });
      });
      client.on('close', () => {
        if (!settled) fail(this.connectError(new Error('the connection closed during the handshake'), hostKey));
        else if (this.client === client) this.onDrop(client);
        else closedEarly = true;
      });
      try {
        client.connect({
          host,
          port,
          username: user,
          privateKey,
          passphrase: passphrase ?? undefined,
          readyTimeout: timeoutMs,
          keepaliveInterval: this.cfg.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS,
          keepaliveCountMax: KEEPALIVE_COUNT_MAX,
          hostVerifier: (key: Buffer): boolean => {
            const fingerprint = hostKeyFingerprint(key);
            if (expectedFingerprint !== null && fingerprint === expectedFingerprint) return true;
            hostKey = expectedFingerprint === null
              ? { status: 'unknown', fingerprint }
              : { status: 'mismatch', fingerprint, expected: expectedFingerprint };
            return false;
          },
        });
      } catch (err) {
        fail(this.connectError(err as Ssh2Error, hostKey));
      }
    });

    return withDeadline(attempt, timeoutMs + CONNECT_SLACK_MS, 'timed out').then(
      (timing) => {
        this.abortDial = null;
        if (this.state === 'closed') {
          client.destroy();
          throw this.closedError();
        }
        if (closedEarly) {
          client.destroy();
          throw new SshTunnelError('SSH_UNREACHABLE', sshCopy.unreachable(host, port, 'the connection closed right after sign-in'));
        }
        this.client = client;
        return timing;
      },
      (err: unknown) => {
        settled = true;
        this.abortDial = null;
        client.destroy();
        if (err instanceof SshTunnelError) throw err;
        throw new SshTunnelError('SSH_UNREACHABLE', sshCopy.unreachable(host, port, `no answer within ${timeoutMs} ms`));
      },
    );
  }

  /** The current client closed after ready: start the one reconnect. */
  private onDrop(client: Client): void {
    if (this.client !== client || this.state !== 'ready') return;
    this.client = null;
    this.state = 'reconnecting';
    this.reconnect = this.dial().then(
      () => {
        if (this.state === 'reconnecting') this.state = 'ready';
      },
      (err: unknown) => {
        if (this.state !== 'reconnecting') return;
        if (err instanceof SshTunnelError && err.hostKey) this.lostCause = err;
        this.state = 'failed';
        this.reportLost();
      },
    );
  }

  private reportLost(): void {
    if (this.lostReported) return;
    this.lostReported = true;
    try {
      this.onLost?.(this.lostError());
    } catch {
      // A listener's failure is not the tunnel's.
    }
  }

  /**
   * Resolves once `client` is no longer the tunnel's client (its 'close' ran, or close() took it),
   * or after `timeoutMs`. Never rejects, and leaves no listener behind.
   */
  private async clientGone(client: Client): Promise<void> {
    if (this.client !== client) return;
    let onClose: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      onClose = () => resolve();
      client.once('close', onClose);
    });
    try {
      await withDeadline(closed, this.cfg.timeoutMs, 'timed out');
    } catch {
      // Still not closed: the caller decides.
    } finally {
      if (onClose) client.removeListener('close', onClose);
    }
  }

  private forward(client: Client, dstHost: string, dstPort: number): Promise<Duplex> {
    let abandoned = false;
    const req = new Promise<Duplex>((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, dstHost, dstPort, (err, channel) => {
        if (err) return reject(err);
        // The deadline already answered: nobody will use this channel.
        if (abandoned) return void channel.destroy();
        resolve(channel);
      });
    });
    return withDeadline(req, this.cfg.timeoutMs, `no answer within ${this.cfg.timeoutMs} ms`).catch((err: unknown) => {
      abandoned = true;
      throw err;
    });
  }

  private connectError(err: Ssh2Error, hostKey: SshHostKeyCheck | undefined): SshTunnelError {
    const { host, port, user } = this.cfg;
    if (hostKey?.status === 'unknown') return new SshTunnelError('SSH_HOST_KEY_UNKNOWN', sshCopy.hostKeyUnknown(), hostKey);
    if (hostKey?.status === 'mismatch') {
      return new SshTunnelError('SSH_HOST_KEY_MISMATCH', sshCopy.hostKeyMismatch(host, hostKey.expected ?? '', hostKey.fingerprint), hostKey);
    }
    if (err.level === 'client-authentication') return new SshTunnelError('SSH_AUTH', sshCopy.auth(user));
    return new SshTunnelError('SSH_UNREACHABLE', sshCopy.unreachable(host, port, err.message));
  }

  private forwardError(dstHost: string, dstPort: number, err: unknown): SshTunnelError {
    if (err instanceof SshTunnelError) return err;
    const reason = (err instanceof Error ? err.message : String(err)).replace(/^\(SSH\)\s*/, '');
    return new SshTunnelError('SSH_FORWARD', sshCopy.forward(dstHost, dstPort, reason));
  }

  private closedError(): SshTunnelError {
    return new SshTunnelError('SSH_CLOSED', sshCopy.closed());
  }

  /**
   * SSH_LOST. After a reconnect refused for a changed host key, it carries that `hostKey` and
   * appends the mismatch copy: a possible interception must reach the user wherever SSH_LOST is
   * shown, not only where a later caller knows to render `hostKey`.
   */
  private lostError(): SshTunnelError {
    const lost = sshCopy.lost(this.cfg.host, this.cfg.port);
    const cause = this.lostCause;
    if (!cause) return new SshTunnelError('SSH_LOST', lost);
    return new SshTunnelError('SSH_LOST', `${lost} ${cause.message}`, cause.hostKey);
  }
}

/** `end()`, then `destroy()` if the client hasn't closed within CLOSE_GRACE_MS. Never rejects. */
function endClient(client: Client): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { client.destroy(); } catch { /* already gone */ }
      finish();
    }, CLOSE_GRACE_MS);
    timer.unref();
    client.once('close', finish);
    try {
      client.end();
    } catch {
      try { client.destroy(); } catch { /* already gone */ }
      finish();
    }
  });
}
