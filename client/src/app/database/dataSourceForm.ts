import type { DataSource, DataSourceColor, DbAgentAccess, DataSourceInput, DataSourceSsh, DataSourceView, SshKeySource, TlsMode } from '@argus/shared';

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
  /**
   * What Argus sessions may do through the MCP db tools. Always sent: PUT replaces the source,
   * so leaving it out would save it as Off.
   */
  agentAccess: DbAgentAccess;
  /** The SSH tunnel: off sends no `ssh` at all. */
  useSsh: boolean;
  sshHost: string;
  /** Text, like `port`. */
  sshPort: string;
  sshUser: string;
  keySource: SshKeySource;
  /** Only sent for a key file. */
  keyPath: string;
  /** What the user typed; '' means "unchanged" on an edit, like `password`. */
  sshPassphrase: string;
  clearSshPassphrase: boolean;
  /** "Create a new key pair": the server replaces the Argus key pair on save. */
  regenerateSshKey: boolean;
  /** Set by "Trust host key"; carried through otherwise. */
  hostKeyFingerprint?: string;
  /** The server's Argus public key, carried through so a plain save is not a changed hop. */
  publicKey?: string;
  /**
   * The saved hop had no `keySource` (saved before Argus keys existed). It means 'file'; a save
   * that keeps 'file' leaves it out, so the stored hop is unchanged and the pool stays open.
   */
  legacyKeySource?: boolean;
  /** Not edited by this form; carried through so a save keeps it. */
  connectTimeoutMs?: number;
}

export const DEFAULT_PORT = 3306;
export const DEFAULT_SSH_PORT = 22;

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
    color: 'none', readOnly: false, agentAccess: 'off',
    ...NO_SSH,
  };
}

const NO_SSH = {
  useSsh: false, sshHost: '', sshPort: String(DEFAULT_SSH_PORT), sshUser: '', keySource: 'file' as SshKeySource, keyPath: '',
  sshPassphrase: '', clearSshPassphrase: false, regenerateSshKey: false,
};

export function formFromView(ds: DataSourceView): DataSourceForm {
  const form: DataSourceForm = {
    name: ds.name, host: ds.host, port: String(ds.port), user: ds.user, database: ds.database ?? '',
    password: '', clearPassword: false,
    tls: effectiveTls(ds), tlsChosen: ds.options?.tls !== undefined,
    color: ds.color, readOnly: ds.readOnly, agentAccess: ds.agentAccess ?? 'off',
    ...NO_SSH,
  };
  if (ds.ssh) {
    Object.assign(form, {
      useSsh: true, sshHost: ds.ssh.host, sshPort: String(ds.ssh.port), sshUser: ds.ssh.user,
      keySource: ds.ssh.keySource ?? 'file', keyPath: ds.ssh.keyPath ?? '',
    });
    if (ds.ssh.keySource === undefined) form.legacyKeySource = true;
    if (ds.ssh.hostKeyFingerprint !== undefined) form.hostKeyFingerprint = ds.ssh.hostKeyFingerprint;
    if (ds.ssh.publicKey !== undefined) form.publicKey = ds.ssh.publicKey;
  }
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
  if (form.useSsh) {
    if (!form.sshHost.trim()) errors.sshHost = 'Enter the bastion host';
    if (parsePort(form.sshPort) === null) errors.sshPort = 'Use a port from 1 to 65535';
    if (!form.sshUser.trim()) errors.sshUser = 'Enter a user';
    if (form.keySource === 'file' && !form.keyPath.trim()) errors.keyPath = 'Choose a private key file';
  }
  return errors;
}

/**
 * Change the bastion host or port. A pin belongs to one endpoint: while host and port differ from the
 * saved ones the form has none (the next test asks to trust the new host's key), and back on the saved
 * endpoint the saved pin returns, so a typo never turns a changed host key into a "first connection".
 */
export function setSshEndpoint(
  form: DataSourceForm, patch: { sshHost?: string; sshPort?: string }, saved: DataSourceView | undefined,
): DataSourceForm {
  const next = { ...form, ...patch };
  delete next.hostKeyFingerprint;
  const pin = saved?.ssh?.hostKeyFingerprint;
  if (pin !== undefined && next.sshHost.trim() === saved!.ssh!.host && parsePort(next.sshPort) === saved!.ssh!.port) {
    next.hostKeyFingerprint = pin;
  }
  return next;
}

/** "Trust host key" / "Trust new key": the next test and save pin this fingerprint. */
export function trustHostKey(form: DataSourceForm, fingerprint: string): DataSourceForm {
  return { ...form, hostKeyFingerprint: fingerprint };
}

function sshInput(form: DataSourceForm): DataSourceSsh {
  const ssh: DataSourceSsh = {
    host: form.sshHost.trim(),
    port: parsePort(form.sshPort) ?? DEFAULT_SSH_PORT,
    user: form.sshUser.trim(),
  };
  if (form.keySource === 'argus') {
    ssh.keySource = 'argus';
    if (form.publicKey !== undefined) ssh.publicKey = form.publicKey;
  } else {
    if (!form.legacyKeySource) ssh.keySource = 'file';
    ssh.keyPath = form.keyPath.trim();
  }
  if (form.hostKeyFingerprint !== undefined) ssh.hostKeyFingerprint = form.hostKeyFingerprint;
  return ssh;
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
    agentAccess: form.agentAccess,
    options: {
      tls: form.tls,
      ...(form.connectTimeoutMs !== undefined ? { connectTimeoutMs: form.connectTimeoutMs } : {}),
    },
  };
  const database = form.database.trim();
  if (database) input.database = database;
  if (form.useSsh) {
    input.ssh = sshInput(form);
    if (form.keySource === 'argus' && form.regenerateSshKey) input.regenerateSshKey = true;
  }
  if (form.password !== '') input.password = form.password;
  else if (form.clearPassword) input.password = '';
  if (form.sshPassphrase !== '') input.sshPassphrase = form.sshPassphrase;
  else if (form.clearSshPassphrase) input.sshPassphrase = '';
  return input;
}

/** The inline warning under the TLS control, or null. */
export function tlsWarning(form: Pick<DataSourceForm, 'host' | 'tls'>): string | null {
  if (form.tls === 'encrypt') return 'The server’s certificate isn’t checked, so the connection could be intercepted. Use only for servers you trust.';
  if (form.tls === 'off' && !isLoopbackHost(form.host)) return 'The password and data are sent unencrypted to this host.';
  return null;
}

/**
 * The caption lines under Agent access, in order; none while it is Off. The server applies the
 * same rules (read-only wins, prod writes wait for a card); these only say so.
 */
export function agentAccessNote(
  form: Pick<DataSourceForm, 'agentAccess' | 'readOnly' | 'color'>, mcpServerEnabled: boolean,
): string[] {
  if (form.agentAccess === 'off') return [];
  const lines = ['Claude sessions in Argus can use this data source through the Argus MCP server. Rows an agent reads become part of that session’s conversation.'];
  if (form.agentAccess === 'readwrite') {
    if (form.readOnly) lines.push('This data source is read-only, so agents can only read.');
    else if (form.color === 'prod') lines.push('Each agent write waits for your approval in Argus.');
    else lines.push('Agent writes run without asking for approval.');
  }
  if (!mcpServerEnabled) lines.push(AGENT_ACCESS_MCP_OFF);
  return lines;
}

/** The last agentAccessNote line, shown as a warning. */
export const AGENT_ACCESS_MCP_OFF = 'The Argus MCP server is off in Settings, so sessions can’t reach this data source yet.';

// The renderer's copies of the server's pairing rules (server/src/routes/databases.ts; check-dep-sync
// pins both): a saved secret is reused only for the target it was saved for (G3).
const effectiveTlsMode = effectiveTls;

function sameSshKeyTarget(a: DataSource, b: DataSource): boolean {
  const ssh = (d: DataSource) => (d.ssh ? [d.ssh.host, d.ssh.port, d.ssh.user, d.ssh.keySource ?? 'file', d.ssh.keyPath ?? null] : null);
  return JSON.stringify(ssh(a)) === JSON.stringify(ssh(b));
}

function sameTarget(a: DataSource, b: DataSource): boolean {
  return a.host === b.host && a.port === b.port && a.user === b.user
    && (a.database ?? null) === (b.database ?? null)
    && effectiveTlsMode(a) === effectiveTlsMode(b)
    && sameSshKeyTarget(a, b)
    && ((a.ssh?.hostKeyFingerprint ?? null) === (b.ssh?.hostKeyFingerprint ?? null) || effectiveTlsMode(b) === 'verify');
}

/**
 * True when a test would go out without a saved secret the server won't pair with the changed form:
 * the password when its target changed (a new host key counts unless TLS verifies), the passphrase
 * when the SSH key target changed, and nothing was typed. A new host key alone never costs the
 * passphrase or the Argus key.
 */
export function needsSecretsToTest(form: DataSourceForm, saved: DataSourceView | undefined): boolean {
  if (!saved) return false;
  const after: DataSource = { ...toInput(form), id: saved.id };
  const password = saved.hasPassword && form.password === '' && !form.clearPassword && !sameTarget(saved, after);
  const passphrase = saved.hasSshPassphrase && form.sshPassphrase === '' && !form.clearSshPassphrase
    && !!after.ssh && (after.ssh.keySource ?? 'file') === 'file' && !sameSshKeyTarget(saved, after);
  return password || passphrase;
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
