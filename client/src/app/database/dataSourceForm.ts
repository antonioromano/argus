import type { DataSource, DataSourceColor, DataSourceInput, DataSourceSsh, DataSourceView, TlsMode } from '@argus/shared';

/**
 * The data source sheet's form state and its mapping to `DataSourceInput`.
 * Pure: no React, no API.
 */
export interface DataSourceForm {
  name: string;
  host: string;
  /** Text, so a half-typed value can be shown and validated. */
  port: string;
  user: string;
  database: string;
  /** What the user typed; '' means "unchanged" on an edit. */
  password: string;
  /** "Clear password" was pressed: save sends '' to remove the saved one. */
  clearPassword: boolean;
  tls: TlsMode;
  /** True once TLS was picked by hand (or saved); until then it follows the host. */
  tlsChosen: boolean;
  color: DataSourceColor;
  readOnly: boolean;
  /** Not edited by this form; carried through so a save keeps them. */
  ssh?: DataSourceSsh;
  connectTimeoutMs?: number;
}

export const DEFAULT_PORT = 3306;

// The client's copy of the server's rule (server/src/services/db/tls.ts):
// the renderer must not import server code.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

/** Off for loopback hosts, Verify for everything else. */
export function defaultTlsMode(host: string): TlsMode {
  return isLoopbackHost(host) ? 'off' : 'verify';
}

export function effectiveTls(ds: Pick<DataSource, 'host' | 'options'>): TlsMode {
  return ds.options?.tls ?? defaultTlsMode(ds.host);
}

export function emptyForm(): DataSourceForm {
  return {
    name: '', host: '', port: String(DEFAULT_PORT), user: '', database: '',
    password: '', clearPassword: false,
    tls: defaultTlsMode(''), tlsChosen: false,
    color: 'none', readOnly: false,
  };
}

export function formFromView(ds: DataSourceView): DataSourceForm {
  const form: DataSourceForm = {
    name: ds.name, host: ds.host, port: String(ds.port), user: ds.user, database: ds.database ?? '',
    password: '', clearPassword: false,
    tls: effectiveTls(ds), tlsChosen: ds.options?.tls !== undefined,
    color: ds.color, readOnly: ds.readOnly,
  };
  if (ds.ssh) form.ssh = ds.ssh;
  if (ds.options?.connectTimeoutMs !== undefined) form.connectTimeoutMs = ds.options.connectTimeoutMs;
  return form;
}

/** Change the host; TLS follows the host's default until it was picked by hand. */
export function setHost(form: DataSourceForm, host: string): DataSourceForm {
  return { ...form, host, tls: form.tlsChosen ? form.tls : defaultTlsMode(host) };
}

function parsePort(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= 1 && n <= 65535 ? n : null;
}

/** Field → message; empty when the form can be saved. */
export function validateForm(form: DataSourceForm): Record<string, string> {
  const errors: Record<string, string> = {};
  const name = form.name.trim();
  if (!name) errors.name = 'Enter a name';
  else if (name.length > 80) errors.name = 'Use 80 characters or fewer';
  if (!form.host.trim()) errors.host = 'Enter a host';
  if (parsePort(form.port) === null) errors.port = 'Use a port from 1 to 65535';
  if (!form.user.trim()) errors.user = 'Enter a user';
  return errors;
}

/**
 * The create/update body. Password: a typed one is sent, "Clear password"
 * sends '', otherwise it is left out (unchanged). TLS is always sent as a mode
 * string: the server rejects anything else.
 */
export function toInput(form: DataSourceForm): DataSourceInput {
  const input: DataSourceInput = {
    name: form.name.trim(),
    engine: 'mysql',
    host: form.host.trim(),
    port: parsePort(form.port) ?? DEFAULT_PORT,
    user: form.user.trim(),
    color: form.color,
    readOnly: form.readOnly,
    options: {
      tls: form.tls,
      ...(form.connectTimeoutMs !== undefined ? { connectTimeoutMs: form.connectTimeoutMs } : {}),
    },
  };
  const database = form.database.trim();
  if (database) input.database = database;
  if (form.ssh) input.ssh = form.ssh;
  if (form.password !== '') input.password = form.password;
  else if (form.clearPassword) input.password = '';
  return input;
}

/** The inline warning under the TLS control, or null. */
export function tlsWarning(form: Pick<DataSourceForm, 'host' | 'tls'>): string | null {
  if (form.tls === 'encrypt') return 'The server’s certificate isn’t checked, so the connection could be intercepted. Use only for servers you trust.';
  if (form.tls === 'off' && !isLoopbackHost(form.host)) return 'The password and data are sent unencrypted to this host.';
  return null;
}

/** True when anything a saved password would be sent to differs from the saved source. */
function targetChanged(form: DataSourceForm, saved: DataSource): boolean {
  const ssh = (s?: DataSourceSsh) => (s ? [s.host, s.port, s.user, s.keyPath ?? null] : null);
  const input = toInput(form);
  return input.host !== saved.host || input.port !== saved.port || input.user !== saved.user
    || (input.database ?? null) !== (saved.database ?? null)
    || form.tls !== effectiveTls(saved)
    || JSON.stringify(ssh(input.ssh)) !== JSON.stringify(ssh(saved.ssh));
}

/**
 * The server reuses a saved password only for the exact target it was saved
 * for. True when a test would go out without one: the connection details
 * changed and no password was typed.
 */
export function needsPasswordToTest(form: DataSourceForm, saved: DataSourceView | undefined): boolean {
  if (!saved?.hasPassword || form.password !== '' || form.clearPassword) return false;
  return targetChanged(form, saved);
}

/** Canonical JSON: keys sorted, undefined dropped, so two equal objects compare equal as text. */
function canonical(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x as Record<string, unknown>)
        .filter(([, val]) => val !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, sort(val)]));
    }
    return x;
  };
  return JSON.stringify(sort(v) ?? null);
}

/**
 * A copy of the server's `needsReconnect` (server/src/routes/databases.ts; check-dep-sync pins
 * both functions): will saving `body` over `before` close the source's pool and sessions? The
 * renderer only uses it to ask before a save that would drop pending grid changes; the PUT's
 * `reconnected` decides what is dropped.
 */
export function needsReconnect(before: DataSource, after: DataSource, body: DataSourceInput): boolean {
  const carries = (k: 'password' | 'sshPassphrase') => !!body && typeof body === 'object' && Object.hasOwn(body, k);
  // A new Argus key changes `ssh.publicKey`, which the server sets after the body is sent: the
  // renderer's copy can only see the request for one.
  const newArgusKey = after.ssh?.keySource === 'argus' && !!body && typeof body === 'object' && body.regenerateSshKey === true;
  return before.engine !== after.engine || before.host !== after.host || before.port !== after.port
    || before.user !== after.user || (before.database ?? null) !== (after.database ?? null)
    || canonical(before.options) !== canonical(after.options) || canonical(before.ssh) !== canonical(after.ssh)
    || before.readOnly !== after.readOnly || carries('password') || carries('sshPassphrase') || newArgusKey;
}

/** needsReconnect for the sheet: the saved source against the body it is about to send. */
export function saveReconnects(before: DataSourceView, body: DataSourceInput): boolean {
  return needsReconnect(before, { ...body, id: before.id }, body);
}
