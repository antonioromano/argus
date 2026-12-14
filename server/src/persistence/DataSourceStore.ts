import { readFile, copyFile } from 'fs/promises';
import type { DataSource, DataSourceSsh } from '@argus/shared';
import { atomicWrite } from '../utils/atomicWrite.js';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const COLORS = new Set(['none', 'test', 'prod']);

const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;
const isStr = (v: unknown): v is string => typeof v === 'string';

function isSsh(v: unknown): v is DataSourceSsh {
  const s = v as DataSourceSsh;
  return !!s && typeof s === 'object'
    && isStr(s.host) && isPort(s.port) && isStr(s.user) && isStr(s.keyPath)
    && (s.hostKeyFingerprint === undefined || isStr(s.hostKeyFingerprint));
}

function isDataSource(v: unknown): v is DataSource {
  const d = v as DataSource;
  return !!d && typeof d === 'object'
    && isStr(d.id) && ID_RE.test(d.id)
    && isStr(d.name) && d.name.length >= 1 && d.name.length <= 80
    && d.engine === 'mysql'
    && isStr(d.host) && d.host.length > 0
    && isPort(d.port)
    && isStr(d.user)
    && (d.database === undefined || isStr(d.database))
    && COLORS.has(d.color)
    && typeof d.readOnly === 'boolean'
    && (d.ssh === undefined || isSsh(d.ssh));
}

/** Copy only the DataSource keys: a caller's extra fields (a password) never reach disk. */
function strip(d: DataSource): DataSource {
  const out: DataSource = {
    id: d.id, name: d.name, engine: d.engine, host: d.host, port: d.port, user: d.user,
    color: d.color, readOnly: d.readOnly,
  };
  if (d.database !== undefined) out.database = d.database;
  if (d.ssh) {
    out.ssh = { host: d.ssh.host, port: d.ssh.port, user: d.ssh.user, keyPath: d.ssh.keyPath };
    if (d.ssh.hostKeyFingerprint !== undefined) out.ssh.hostKeyFingerprint = d.ssh.hostKeyFingerprint;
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
      const valid = data.filter(isDataSource);
      if (valid.length !== data.length) {
        console.warn(`[DataSourceStore] dropped ${data.length - valid.length} invalid entries; backing up`);
        await this.backup();
      }
      return valid.map(strip);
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
    await atomicWrite(this.filePath, JSON.stringify(list.map(strip), null, 2));
  }
}
