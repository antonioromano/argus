import { useCallback, useSyncExternalStore } from 'react';
import type { Socket } from 'socket.io-client';
import { MAIN_WINDOW_ID } from '@argus/shared';
import type {
  ClientToServerEvents, DbTxAck, DbTxEvent, DbTxLost, DbTxState, ServerToClientEvents,
} from '@argus/shared';
import { pushToast } from '../../components/primitives/Toast.js';
import { RUN_MESSAGES } from './runStore.js';

/*
 * Databases beta: the console tabs' transaction states, one DbTxRegistry per window.
 *
 * The server is the only authority on whether a transaction is open. Its states reach the
 * window two ways: the workspace load (`seed`) and `db:tx` events (plus the state an ok ack of
 * `setMode` / `end` carries). Each state has a `seq` that grows per tab on every change, and the
 * registry keeps the highest it has seen, so a workspace fetch racing an event can never bring
 * an older state back.
 *
 * `db:tx-lost` (MySQL rolled a transaction back because its connection closed) toasts only in
 * the console's owner window; an unowned console's loss toasts in the main window.
 */

type DbSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type Fail = { ok: false; error: string };

/** A tab the server has said nothing about: no transaction, autocommit on. */
export const NO_TX: DbTxState = Object.freeze({ open: false, since: null, manual: false, seq: 0 });

/**
 * The toast for a transaction MySQL rolled back because the connection closed (spec copy). With
 * `duringCommit` the connection closed while a COMMIT was in flight, so it may have been saved.
 */
export function txLostMessage(dataSourceName: string, duringCommit = false): string {
  if (duringCommit) return `The connection to ${dataSourceName} closed during Commit. Check whether the changes were saved.`;
  return `The transaction on ${dataSourceName} was rolled back because the connection closed.`;
}

/** How long a transaction has been open: `0:05`, `12:34`, `1:02:03`. */
export function formatTxAge(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const sameState = (a: DbTxState, b: DbTxState): boolean =>
  a.open === b.open && a.since === b.since && a.manual === b.manual && a.seq === b.seq;

export class DbTxRegistry {
  private readonly states = new Map<string, DbTxState>();
  private readonly listeners = new Set<() => void>();
  private readonly pendingAcks = new Set<(a: Fail) => void>();
  private disposed = false;
  private readonly socket: DbSocket;
  private readonly windowId: string;

  private readonly onTx = (e: DbTxEvent) => {
    if (this.apply(e.tabId, e.state)) this.notify();
  };
  private readonly onLost = (e: DbTxLost) => {
    const mine = e.windowId === null ? this.windowId === MAIN_WINDOW_ID : e.windowId === this.windowId;
    if (mine) pushToast(txLostMessage(e.dataSourceName, e.duringCommit === true), 'warn');
  };
  private readonly onDisconnect = () => { this.settleAcks(RUN_MESSAGES.connectionLost); };

  constructor(socket: DbSocket, windowId: string) {
    this.socket = socket;
    this.windowId = windowId;
    socket.on('db:tx', this.onTx);
    socket.on('db:tx-lost', this.onLost);
    socket.on('disconnect', this.onDisconnect);
  }

  /** A workspace load's states. Per tab, the higher seq wins; tabs it doesn't list are kept. */
  seed(transactions: Record<string, DbTxState>): void {
    let changed = false;
    for (const [tabId, state] of Object.entries(transactions)) changed = this.apply(tabId, state) || changed;
    if (changed) this.notify();
  }

  /** The tab's state; the same object until it changes. */
  get(tabId: string): DbTxState {
    return this.states.get(tabId) ?? NO_TX;
  }

  /** How many console transactions are open (every window's: the server reports them all). */
  openCount(): number {
    let n = 0;
    for (const st of this.states.values()) if (st.open) n++;
    return n;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  /** Switch the console between autocommit (`manual` false) and manual transactions. */
  setMode(tabId: string, manual: boolean): Promise<DbTxAck> {
    return this.request(tabId, (done) => this.socket.emit('db:tx-mode', { tabId, windowId: this.windowId, manual }, done));
  }

  /**
   * Commit or roll back the console's open transaction. `confirmed`: the user answered the prod
   * question. `since`: the open transaction the user answered about; the server ends nothing when
   * the tab's open transaction is not that one.
   */
  end(tabId: string, action: 'commit' | 'rollback', opts: { confirmed?: boolean; since?: number | null } = {}): Promise<DbTxAck> {
    const { confirmed, since } = opts;
    const req = {
      tabId, windowId: this.windowId, action,
      ...(confirmed !== undefined ? { confirmed } : {}),
      ...(since !== undefined ? { since } : {}),
    };
    return this.request(tabId, (done) => this.socket.emit('db:tx-end', req, done));
  }

  /** The window goes or the beta turns off: listeners removed, in-flight acks settled, late answers ignored. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socket.off('db:tx', this.onTx);
    this.socket.off('db:tx-lost', this.onLost);
    this.socket.off('disconnect', this.onDisconnect);
    this.settleAcks(RUN_MESSAGES.closed);
    this.listeners.clear();
  }

  private request(tabId: string, send: (done: (a: DbTxAck) => void) => void): Promise<DbTxAck> {
    if (this.disposed) return Promise.resolve({ ok: false, error: RUN_MESSAGES.closed });
    if (!this.socket.connected) return Promise.resolve({ ok: false, error: RUN_MESSAGES.disconnected });
    return new Promise<DbTxAck>((resolve) => {
      let settled = false;
      const fail = (a: Fail) => {
        if (settled) return;
        settled = true;
        this.pendingAcks.delete(fail);
        resolve(a);
      };
      this.pendingAcks.add(fail);
      send((a) => {
        if (settled) return;
        settled = true;
        this.pendingAcks.delete(fail);
        if (a.ok && this.apply(tabId, a.state)) this.notify();
        resolve(a);
      });
    });
  }

  /** Stores `state` unless the tab already has one at least as new. True when what `get` returns changed. */
  private apply(tabId: string, state: DbTxState): boolean {
    if (this.disposed) return false;
    const cur = this.states.get(tabId);
    if (cur && state.seq <= cur.seq) return false;
    const next: DbTxState = { open: state.open, since: state.since, manual: state.manual, seq: state.seq };
    // A first state equal to NO_TX keeps `get` returning NO_TX itself.
    if (!cur && sameState(NO_TX, next)) return false;
    this.states.set(tabId, next);
    return true;
  }

  private settleAcks(error: string): void {
    for (const fail of [...this.pendingAcks]) fail({ ok: false, error });
  }

  private notify(): void {
    for (const fn of [...this.listeners]) fn();
  }
}

const noop = () => () => {};

/** A console tab's transaction state, live; NO_TX while there is no registry. */
export function useTx(registry: DbTxRegistry | null, tabId: string): DbTxState {
  const subscribe = registry?.subscribe ?? noop;
  const get = useCallback(() => registry?.get(tabId) ?? NO_TX, [registry, tabId]);
  return useSyncExternalStore(subscribe, get);
}
