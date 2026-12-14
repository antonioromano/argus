import { createRequire } from 'module';
import type { DataSource, TlsMode } from '@argus/shared';

/**
 * TLS defaults and mysql2 TLS options. Server code can't import values from
 * @argus/shared (see CLAUDE.md), so this is the server's copy of the default
 * rule; the client keeps its own for the form default.
 */

export const TLS_MODES: readonly TlsMode[] = ['verify', 'encrypt', 'off'];

export const TLS_REFUSED_MESSAGE = 'This server wants the password sent without TLS. Turn TLS on for this data source.';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

export function isTlsMode(v: unknown): v is TlsMode {
  return typeof v === 'string' && (TLS_MODES as readonly string[]).includes(v);
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

/** The stored mode, or the default: off for loopback hosts, verify for everything else. */
export function effectiveTlsMode(ds: Pick<DataSource, 'host' | 'options'>): TlsMode {
  return ds.options?.tls ?? (isLoopbackHost(ds.host) ? 'off' : 'verify');
}

function isRdsHost(host: string): boolean {
  return host.trim().toLowerCase().replace(/\.$/, '').endsWith('.rds.amazonaws.com');
}

export interface MysqlSslOptions {
  ca?: string[];
  rejectUnauthorized: boolean;
  verifyIdentity?: boolean;
}

/**
 * mysql2's built-in 'Amazon RDS' profile (the RDS + RDS Proxy CA bundle): Node's
 * default trust store doesn't include the RDS CA. Read through mysql2's own
 * ConnectionConfig.getSSLProfile so we use exactly the bundle mysql2 ships.
 */
function amazonRdsCa(): string[] {
  const require = createRequire(import.meta.url);
  const { ConnectionConfig } = require('mysql2') as { ConnectionConfig: { getSSLProfile(name: string): { ca: string[] } } };
  return ConnectionConfig.getSSLProfile('Amazon RDS').ca;
}

/**
 * The `ssl` option for mysql2. Always a fresh object: mysql2 writes
 * `rejectUnauthorized` back into it. `host` is the real DB host name.
 * `verifyIdentity` is needed because mysql2 checks the chain but not the host
 * name unless asked.
 */
export function mysqlSslOptions(mode: TlsMode, host: string): MysqlSslOptions | undefined {
  switch (mode) {
    case 'verify':
      return isRdsHost(host)
        ? { ca: amazonRdsCa(), rejectUnauthorized: true, verifyIdentity: true }
        : { rejectUnauthorized: true, verifyIdentity: true };
    case 'encrypt':
      // The user picked "Encrypt only" (self-signed dev servers); the form warns.
      return { rejectUnauthorized: false };
    case 'off':
      return undefined;
    default:
      // A security control: an unknown mode must never silently mean "no TLS".
      throw new Error('Invalid TLS mode');
  }
}
