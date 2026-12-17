import { readFile, copyFile } from 'fs/promises';
import type { DataSource, DataSourceSsh } from '@argus/shared';
import { atomicWrite } from '../utils/atomicWrite.js';
import { isTlsMode } from '../services/db/tls.js';
import { FINGERPRINT_RE } from '../services/db/ssh/sshIdentity.js';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const COLORS = new Set(['none', 'test', 'prod']);
const AGENT_ACCESS = new Set(['off', 'read', 'readwrite']);

const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isTimeout = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1000 && (n as number) <= 120000;

const PUBLIC_KEY_MAX = 1024;

/**
 * keySource missing = 'file' (sources saved before Argus keys). A file key needs a path; an Argus
 * key has none, and its publicKey (server-set) is an ed25519 line.
 */
function isSsh(v: unknown): v is DataSourceSsh {
  const s = v as DataSourceSsh;
  if (!s || typeof s !== 'object' || !isStr(s.host) || !isPort(s.port) || !isStr(s.user)) return false;
  if (s.hostKeyFingerprint !== undefined && !(isStr(s.hostKeyFingerprint) && FINGERPRINT_RE.test(s.hostKeyFingerprint))) return false;
  if (s.publicKey !== undefined
    && !(isStr(s.publicKey) && s.publicKey.startsWith('ssh-ed25519 ') && s.publicKey.length <= PUBLIC_KEY_MAX)) return false;
  const source = s.keySource === undefined ? 'file' : s.keySource;
  if (source === 'file') return isStr(s.keyPath) && s.keyPath.length > 0;
  return source === 'argus' && s.keyPath === undefined;
}

/** First failing rule as a user-facing message, or null when valid. */
export function validateDataSource(v: unknown): string | null {
  const d = v as DataSource;
  if (!d || typeof d !== 'object') return 'Data source must be an object.';
  if (!isStr(d.id) || !ID_RE.test(d.id)) return 'Invalid data source id.';
  if (!isStr(d.name) || d.name.length < 1 || d.name.length > 80) return 'Name must be 1 to 80 characters.';
  if (d.engine !== 'mysql') return 'Unsupported engine.';
  if (!isStr(d.host) || d.host.length === 0) return 'Host is required.';
  if (!isPort(d.port)) return 'Port must be between 1 and 65535.';
  if (!isStr(d.user)) return 'User is required.';
  if (d.database !== undefined && !isStr(d.database)) return 'Database must be a string.';
  if (!COLORS.has(d.color)) return 'Invalid color.';
  if (typeof d.readOnly !== 'boolean') return 'readOnly must be a boolean.';
  if (d.agentAccess !== undefined && !AGENT_ACCESS.has(d.agentAccess)) return 'Invalid agent access.';
  if (d.ssh !== undefined && !isSsh(d.ssh)) return 'Invalid SSH settings.';
  if (d.options !== undefined && (!d.options || typeof d.options !== 'object' || Array.isArray(d.options))) return 'Invalid options.';
  if (d.options?.tls !== undefined && !isTlsMode(d.options.tls)) return 'Invalid TLS setting.';
  if (d.options?.connectTimeoutMs !== undefined && !isTimeout(d.options.connectTimeoutMs)) return 'Connect timeout must be 1000 to 120000 ms.';
  return null;
}

const isDataSource = (v: unknown): v is DataSource => validateDataSource(v) === null;

/** Files written before TLS modes stored a boolean: true -> verify, false -> off. */
function migrateLegacy(v: unknown): unknown {
  const o = (v as { options?: { tls?: unknown } } | null)?.options;
  if (!o || typeof o !== 'object' || typeof o.tls !== 'boolean') return v;
  return { ...(v as object), options: { ...o, tls: o.tls ? 'verify' : 'off' } };
}

/**
 * Copy only the DataSource keys: a caller's extra fields (a password) never reach disk. Also the
 * test route's normalizer (G10), which then drops `ssh.publicKey` itself.
 */
export function stripDataSource(d: DataSource): DataSource {
  const out: DataSource = {
    id: d.id, name: d.name, engine: d.engine, host: d.host, port: d.port, user: d.user,
    color: d.color, readOnly: d.readOnly,
  };
  if (d.database !== undefined) out.database = d.database;
  if (d.agentAccess !== undefined) out.agentAccess = d.agentAccess;
  if (d.ssh) {
    out.ssh = { host: d.ssh.host, port: d.ssh.port, user: d.ssh.user };
    for (const k of ['keySource', 'keyPath', 'publicKey', 'hostKeyFingerprint'] as const) {
      if (d.ssh[k] !== undefined) (out.ssh as unknown as Record<string, unknown>)[k] = d.ssh[k];
    }
  }
  if (d.options) {
    out.options = {};
    if (d.options.tls !== undefined) out.options.tls = d.options.tls;
    if (d.options.connectTimeoutMs !== undefined) out.options.connectTimeoutMs = d.options.connectTimeoutMs;
  }
  return out;
}

/** Saved database connections. Secrets live in the SecretStore, never here. */
export class DataSourceStore {
  constructor(private filePath: string) {}

  async load(): Promise<DataSource[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf-8'));
      if (!Array.isArray(data)) {
        console.warn('[DataSourceStore] file is not an array; backing up');
        await this.backup();
        return [];
      }
      const valid = data.map(migrateLegacy).filter(isDataSource);
      if (valid.length !== data.length) {
        console.warn(`[DataSourceStore] dropped ${data.length - valid.length} invalid entries; backing up`);
        await this.backup();
      }
      return valid.map(stripDataSource);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      console.warn('[DataSourceStore] load failed:', err);
      // Unparseable: keep a copy before the next save() overwrites it with [].
      if (err instanceof SyntaxError) {
        await this.backup();
      }
      return [];
    }
  }

  private async backup(): Promise<void> {
    await copyFile(this.filePath, `${this.filePath}.bak`).catch((e) => console.warn('[DataSourceStore] backup failed:', e));
  }

  async save(list: DataSource[]): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(list.map(stripDataSource), null, 2));
  }
}
