import { randomUUID } from 'crypto';
import type { DataSource, DataSourceInput, DataSourceView } from '@argus/shared';
import { DataSourceStore, stripDataSource, validateDataSource } from '../../persistence/DataSourceStore.js';
import type { SecretStore } from './vault.js';
import { generateArgusKeyPair } from './ssh/sshIdentity.js';

export type DataSourceResult =
  | { ok: true; dataSource: DataSourceView }
  | { ok: false; status: 400 | 404 | 503; error: string };

const KEYCHAIN_UNAVAILABLE = 'Keychain unavailable: passwords can’t be saved.';
const pwAccount = (id: string) => `${id}:password`;
const sshAccount = (id: string) => `${id}:ssh-passphrase`;
/** The Argus key pair's private half (an OpenSSH PEM). Only ever read by the tunnel, never routed. */
const keyAccount = (id: string) => `${id}:ssh-key`;

/** CRUD for saved connections. Metadata goes to the store, secrets to the Keychain. */
export class DataSourceService {
  private items: DataSource[] = [];
  private loaded: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private store: DataSourceStore;
  private secrets: () => SecretStore;
  private newId: () => string;

  constructor(deps: { store: DataSourceStore; secrets: () => SecretStore; newId?: () => string }) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.newId = deps.newId ?? randomUUID;
  }

  ready(): Promise<void> {
    this.loaded ??= this.store.load().then((l) => { this.items = l; });
    return this.loaded;
  }

  /**
   * Presence only: never reads the secret (no per-item ACL prompt). A lookup
   * error (locked Keychain, denied access) reads as "not set": it must not fail
   * the whole list, or a save that already reached disk.
   */
  private view(d: DataSource): DataSourceView {
    const s = this.secrets();
    const has = (account: string): boolean => {
      try {
        return s.has(account);
      } catch (err) {
        console.warn('[DataSourceService] secret presence check failed:', err instanceof Error ? err.message : String(err));
        return false;
      }
    };
    return { ...d, hasPassword: has(pwAccount(d.id)), hasSshPassphrase: has(sshAccount(d.id)) };
  }

  /** Presence of one account; a lookup error reads as present (nothing is replaced on a guess). */
  private hasSecret(account: string): boolean {
    try {
      return this.secrets().has(account);
    } catch (err) {
      console.warn('[DataSourceService] secret presence check failed:', err instanceof Error ? err.message : String(err));
      return true;
    }
  }

  list(): DataSourceView[] {
    return this.items.map((d) => this.view(d));
  }

  get(id: string): DataSourceView | undefined {
    const d = this.items.find((x) => x.id === id);
    return d ? this.view(d) : undefined;
  }

  /** Run writes one at a time, each starting from the state the previous one left. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => { await this.ready(); return fn(); });
    this.chain = run.catch(() => undefined);
    return run;
  }

  create(input: DataSourceInput): Promise<DataSourceResult> {
    return this.locked(() => this.save(this.newId(), input, null));
  }

  update(id: string, input: DataSourceInput): Promise<DataSourceResult> {
    return this.locked(async () => {
      const existing = this.items.find((x) => x.id === id);
      if (!existing) return { ok: false, status: 404, error: 'Data source not found.' } as const;
      return this.save(id, input, existing);
    });
  }

  private async save(id: string, input: DataSourceInput, existing: DataSource | null): Promise<DataSourceResult> {
    const { password, sshPassphrase, regenerateSshKey, ...rest } = input;
    let meta = { ...rest, id } as DataSource;
    // publicKey is the server's: a client-sent one never reaches validation or disk.
    if (meta.ssh && typeof meta.ssh === 'object' && !Array.isArray(meta.ssh)) {
      const { publicKey: _ignored, ...ssh } = meta.ssh;
      meta.ssh = ssh;
    }
    const invalid = validateDataSource(meta);
    if (invalid) return { ok: false, status: 400, error: invalid };
    // Only the DataSource keys are kept: an extra field the client sent is never stored, listed or
    // handed on (Plan 6's db_list passes views to agents).
    meta = stripDataSource(meta);
    for (const v of [password, sshPassphrase]) {
      if (v !== undefined && typeof v !== 'string') return { ok: false, status: 400, error: 'Secrets must be strings.' };
    }
    if (regenerateSshKey !== undefined && typeof regenerateSshKey !== 'boolean') {
      return { ok: false, status: 400, error: 'regenerateSshKey must be a boolean.' };
    }

    const secrets = this.secrets();
    // The Argus key pair: kept while the source stays on it, made new on first use or on
    // request, cleared when the source leaves it. undefined = leave the Keychain alone.
    const wasArgus = existing?.ssh?.keySource === 'argus';
    let privateKey: string | undefined;
    if (meta.ssh?.keySource === 'argus') {
      // A saved pair whose Keychain item is gone (deleted by hand, a restored Mac) is made anew on
      // save, as "Save the data source to create its key" says. Presence only (no secret read), and
      // a Keychain that can't answer (locked, unavailable) keeps the pair: a rename must still save.
      const keyMissing = wasArgus && secrets.available && !this.hasSecret(keyAccount(id));
      const kept = wasArgus && !regenerateSshKey && !keyMissing ? existing?.ssh?.publicKey : undefined;
      if (kept) {
        meta.ssh = { ...meta.ssh, publicKey: kept };
      } else {
        if (!secrets.available) return { ok: false, status: 503, error: KEYCHAIN_UNAVAILABLE };
        const pair = generateArgusKeyPair(`argus-${id}`);
        meta.ssh = { ...meta.ssh, publicKey: pair.publicKey };
        privateKey = pair.privateKey;
      }
    } else if (wasArgus) {
      privateKey = '';
    }
    // A source that drops its SSH hop drops the hop's passphrase too, in the same batch (and rollback).
    const passphrase = !meta.ssh && existing?.ssh ? '' : sshPassphrase;
    const writes: [string, string | undefined][] = [
      [pwAccount(id), password], [sshAccount(id), passphrase], [keyAccount(id), privateKey],
    ];
    // Setting a secret needs a usable Keychain; clearing one never does.
    if (!secrets.available && writes.some(([, v]) => v)) {
      return { ok: false, status: 503, error: KEYCHAIN_UNAVAILABLE };
    }
    // Snapshot for rollback, so a failed write or save leaves nothing half-applied.
    // Only the accounts being written: a metadata-only save never reads a secret.
    let before: (readonly [string, string | null])[];
    try {
      before = writes.filter(([, v]) => v !== undefined).map(([a]) => [a, secrets.get(a)] as const);
    } catch (err) {
      console.warn('[DataSourceService] secret read failed:', err instanceof Error ? err.message : String(err));
      return { ok: false, status: 503, error: KEYCHAIN_UNAVAILABLE };
    }
    const rollback = () => {
      for (const [a, v] of before) {
        try { if (v === null) secrets.remove(a); else secrets.set(a, v); } catch { /* best effort */ }
      }
    };
    try {
      for (const [account, value] of writes) {
        if (value === undefined) continue;
        if (value === '') secrets.remove(account);
        else secrets.set(account, value);
      }
    } catch (err) {
      rollback();
      console.warn('[DataSourceService] secret write failed:', err);
      return { ok: false, status: 503, error: KEYCHAIN_UNAVAILABLE };
    }
    const next = existing ? this.items.map((x) => (x.id === id ? meta : x)) : [...this.items, meta];
    try {
      await this.store.save(next);
    } catch (err) {
      rollback();
      throw err;
    }
    this.items = next;
    return { ok: true, dataSource: this.view(meta) };
  }

  remove(id: string): Promise<boolean> {
    return this.locked(async () => {
      if (!this.items.some((x) => x.id === id)) return false;
      const next = this.items.filter((x) => x.id !== id);
      await this.store.save(next);
      this.items = next;
      const s = this.secrets();
      for (const a of [pwAccount(id), sshAccount(id), keyAccount(id)]) {
        try { s.remove(a); } catch (err) { console.warn('[DataSourceService] secret cleanup failed:', err); }
      }
      return true;
    });
  }

  /** Server-internal only: never routed. */
  resolveSecrets(id: string): { password: string | null; sshPassphrase: string | null } {
    const s = this.secrets();
    return { password: s.get(pwAccount(id)), sshPassphrase: s.get(sshAccount(id)) };
  }

  /** Server-internal only: never routed. The Argus key pair's private key, or null. */
  readArgusKey(id: string): string | null {
    return this.secrets().get(keyAccount(id));
  }
}
