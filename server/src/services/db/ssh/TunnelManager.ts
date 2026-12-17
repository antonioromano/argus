import type { Duplex } from 'stream';
import type { DbSshTarget } from '../drivers/types.js';
import { TUNNEL_IDLE_MS } from '../limits.js';
import { SshTunnelError, sshCopy } from './errors.js';
import { SshTunnel, type SshTunnelConfig } from './SshTunnel.js';

/** Tunnels taken out of the manager by `detach`, still open until `close`. */
export interface DetachedTunnels {
  close(): Promise<void>;
}

/** One holder's claim on a shared tunnel. `release` is idempotent. */
export interface TunnelLease {
  stream(dstHost: string, dstPort: number): Duplex;
  release(): void;
}

export interface TunnelManagerDeps {
  open?: (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void) => SshTunnel;
  /** A tunnel of this data source was lost (its one reconnect failed). */
  onLost?: (dataSourceId: string) => void;
  /** How long a tunnel with no lease stays open. Default TUNNEL_IDLE_MS (G18). */
  idleMs?: number;
}

interface Entry {
  /** Identifies this tunnel; a close or loss replaces the entry, so a stale one can tell. */
  gen: number;
  dataSourceId: string;
  /** Set until the tunnel is connected (or the attempt fails). */
  pending: Promise<SshTunnel> | null;
  /** Set as soon as it is created, so a close during connect can end it. */
  tunnel: SshTunnel | null;
  ready: boolean;
  /** Leases handed out and not yet released. Separate from the connect / close lifecycle. */
  refs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Rejects the pending acquire now (a close during connect wins). */
  abort: (err: SshTunnelError) => void;
}

const closedError = () => new SshTunnelError('SSH_CLOSED', sshCopy.closed());

/**
 * One SSH tunnel per `shareKey`, shared by every pool, session and kill of that data source.
 * Concurrent acquires share one connect. When the last lease is released the tunnel stays open
 * for `idleMs` (an acquire meanwhile reuses it), then closes. `closeFor` / `closeAll` close at
 * once and win over a connect in flight: its acquires reject SSH_CLOSED and the tunnel is ended.
 * `detach` is `closeFor` split in two: the source's tunnels are forgotten at once (a new acquire
 * dials afresh) and stay open for their holders until the returned `close`, so a close path can
 * detach first and end the tunnels after its pools.
 * A failed connect or a lost tunnel is evicted (and closed), so the next acquire opens afresh.
 */
export class TunnelManager {
  private readonly entries = new Map<string, Entry>();
  private nextGen = 1;
  private readonly idleMs: number;
  private readonly openTunnel: NonNullable<TunnelManagerDeps['open']>;

  constructor(private readonly deps: TunnelManagerDeps = {}) {
    this.idleMs = deps.idleMs ?? TUNNEL_IDLE_MS;
    this.openTunnel = deps.open ?? ((cfg, onLost) => new SshTunnel(cfg, { onLost }));
  }

  /** A lease on the shared tunnel for `target`, connecting it if needed. Rejects SshTunnelError. */
  async acquire(target: DbSshTarget, timeoutMs: number): Promise<TunnelLease> {
    // Never dial a bastion whose host key nobody has confirmed (and never read the key for it).
    if (target.hostKeyFingerprint === null) {
      throw new SshTunnelError('SSH_HOST_KEY_UNKNOWN', sshCopy.hostKeyUnknown());
    }
    let entry = this.entries.get(target.shareKey);
    if (!entry) entry = this.start(target, timeoutMs);
    const tunnel = entry.ready ? entry.tunnel as SshTunnel : await (entry.pending as Promise<SshTunnel>);
    if (!this.isCurrent(target.shareKey, entry)) throw closedError();
    return this.lease(target.shareKey, entry, tunnel);
  }

  /** Closes every tunnel of this data source now, including one still connecting. */
  async closeFor(dataSourceId: string): Promise<void> {
    await this.detach(dataSourceId).close();
  }

  /**
   * Synchronously forgets every tunnel of this data source: the next acquire opens a new one, and
   * an acquire still waiting on a detached connect rejects SSH_CLOSED. Leases already handed out
   * keep streaming until `close()` ends the detached tunnels (a connect in flight included).
   */
  detach(dataSourceId: string): DetachedTunnels {
    const keys = [...this.entries].filter(([, e]) => e.dataSourceId === dataSourceId).map(([k]) => k);
    const detached = keys.map((k) => this.detachKey(k)).filter((e): e is Entry => e !== null);
    return { close: async () => { await Promise.all(detached.map((e) => e.tunnel?.close())); } };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((k) => this.closeKey(k)));
  }

  private start(target: DbSshTarget, timeoutMs: number): Entry {
    const key = target.shareKey;
    let abort!: (err: SshTunnelError) => void;
    const aborted = new Promise<never>((_resolve, reject) => { abort = reject; });
    const entry: Entry = {
      gen: this.nextGen++, dataSourceId: target.dataSourceId,
      pending: null, tunnel: null, ready: false, refs: 0, timer: null, abort,
    };
    this.entries.set(key, entry);

    const connect = async (): Promise<SshTunnel> => {
      let privateKey: string | Buffer;
      try {
        privateKey = await target.loadKey();
      } catch (err) {
        if (err instanceof SshTunnelError) throw err;
        throw new SshTunnelError('SSH_KEY', sshCopy.keyLoad(err instanceof Error ? err.message : String(err)));
      }
      if (!this.isCurrent(key, entry)) throw closedError();
      const tunnel = this.openTunnel({
        host: target.host, port: target.port, user: target.user,
        privateKey, passphrase: target.passphrase,
        expectedFingerprint: target.hostKeyFingerprint, timeoutMs,
      }, () => this.lost(key, entry));
      entry.tunnel = tunnel;
      try {
        await tunnel.connect();
      } catch (err) {
        // A failed first connect leaves the tunnel idle: later channels would redial. End it.
        void tunnel.close();
        throw err;
      }
      if (!this.isCurrent(key, entry)) {
        void tunnel.close(); // closed while connecting: the late tunnel is never cached
        throw closedError();
      }
      return tunnel;
    };

    entry.pending = Promise.race([connect(), aborted]).then(
      (tunnel) => {
        entry.pending = null;
        entry.ready = true;
        return tunnel;
      },
      (err: unknown) => {
        entry.pending = null;
        if (this.isCurrent(key, entry)) this.entries.delete(key);
        throw err;
      },
    );
    // Acquirers await it; this only keeps an unobserved rejection from surfacing.
    entry.pending.catch(() => {});
    return entry;
  }

  private lease(key: string, entry: Entry, tunnel: SshTunnel): TunnelLease {
    entry.refs++;
    this.disarm(entry);
    let released = false;
    return {
      stream: (dstHost, dstPort) => tunnel.stream(dstHost, dstPort),
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (entry.refs === 0 && this.isCurrent(key, entry)) this.arm(key, entry);
      },
    };
  }

  /** The tunnel's one reconnect failed: forget it (if still current) and report the source. */
  private lost(key: string, entry: Entry): void {
    if (!this.isCurrent(key, entry)) return;
    this.entries.delete(key);
    this.disarm(entry);
    void entry.tunnel?.close();
    try {
      this.deps.onLost?.(entry.dataSourceId);
    } catch {
      // A listener's failure is not the manager's.
    }
  }

  private async closeKey(key: string): Promise<void> {
    await this.detachKey(key)?.tunnel?.close();
  }

  /** Forgets the entry (stale from here on) and rejects its pending acquires; the tunnel stays open. */
  private detachKey(key: string): Entry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.disarm(entry);
    entry.abort(closedError());
    return entry;
  }

  private isCurrent(key: string, entry: Entry): boolean {
    return this.entries.get(key)?.gen === entry.gen;
  }

  private arm(key: string, entry: Entry): void {
    this.disarm(entry);
    const timer = setTimeout(() => {
      if (this.isCurrent(key, entry) && entry.refs === 0) void this.closeKey(key);
    }, this.idleMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private disarm(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }
}
