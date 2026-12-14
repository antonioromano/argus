/** Shape of the native Keychain addon (loaded by the Electron main process). */
export interface KeychainAddon {
  get(service: string, account: string): string | null;
  set(service: string, account: string, value: string): void;
  remove(service: string, account: string): boolean;
  /** Presence only: reads attributes, never the secret (no per-item ACL prompt). */
  has(service: string, account: string): boolean;
}

export class SecretStoreUnavailableError extends Error {
  constructor(message = 'Secret storage is unavailable') {
    super(message);
    this.name = 'SecretStoreUnavailableError';
  }
}

export interface SecretStore {
  readonly available: boolean;
  get(account: string): string | null;
  /** Whether a secret exists, without reading it (never reads the secret: no per-item ACL prompt). */
  has(account: string): boolean;
  set(account: string, value: string): void;
  remove(account: string): void;
}

export class KeychainSecretStore implements SecretStore {
  readonly available = true;
  constructor(private addon: KeychainAddon, private service = 'Argus Database') {}
  get(account: string): string | null { return this.addon.get(this.service, account); }
  has(account: string): boolean { return this.addon.has(this.service, account); }
  set(account: string, value: string): void { this.addon.set(this.service, account, value); }
  remove(account: string): void { this.addon.remove(this.service, account); }
}

export class UnavailableSecretStore implements SecretStore {
  readonly available = false;
  get(): string | null { return null; }
  has(): boolean { return false; }
  set(): void { throw new SecretStoreUnavailableError(); }
  remove(): void {}
}

/** Tests only. */
export class MemorySecretStore implements SecretStore {
  readonly available = true;
  private m = new Map<string, string>();
  get(account: string): string | null { return this.m.get(account) ?? null; }
  has(account: string): boolean { return this.m.has(account); }
  set(account: string, value: string): void { this.m.set(account, value); }
  remove(account: string): void { this.m.delete(account); }
}
