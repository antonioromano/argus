import { describe, it, expect } from 'vitest';
import type { DataSourceView } from '@argus/shared';
import {
  agentAccessNote, defaultTlsMode, emptyForm, formFromView, needsSecretsToTest, saveReconnects, setHost, setSshEndpoint, tlsWarning, toInput, trustHostKey, validateForm,
} from './dataSourceForm.js';

const view = (over: Partial<DataSourceView> = {}): DataSourceView => ({
  id: 'ds1', name: 'Test DB', engine: 'mysql', host: 'db.example.com', port: 3306, user: 'app',
  color: 'none', readOnly: false, hasPassword: true, hasSshPassphrase: false, ...over,
});

const filled = () => ({ ...emptyForm(), name: 'Local', host: 'localhost', user: 'root' });

describe('defaultTlsMode', () => {
  it('is off for loopback hosts and verify for anything else', () => {
    for (const h of ['localhost', '127.0.0.1', '::1', '[::1]', ' LOCALHOST ']) expect(defaultTlsMode(h)).toBe('off');
    for (const h of ['db.example.com', '10.0.0.5', '']) expect(defaultTlsMode(h)).toBe('verify');
  });
});

describe('setHost', () => {
  it('follows the host default until TLS is chosen by hand', () => {
    let f = setHost(emptyForm(), 'localhost');
    expect(f.tls).toBe('off');
    f = setHost(f, 'db.example.com');
    expect(f.tls).toBe('verify');
    f = setHost({ ...f, tls: 'encrypt', tlsChosen: true }, 'localhost');
    expect(f.tls).toBe('encrypt');
  });
});

describe('toInput', () => {
  it('maps a new form, defaulting port and always sending TLS as a mode string', () => {
    const input = toInput(setHost(filled(), 'localhost'));
    expect(input).toEqual({
      name: 'Local', engine: 'mysql', host: 'localhost', port: 3306, user: 'root',
      color: 'none', readOnly: false, options: { tls: 'off' }, agentAccess: 'off',
    });
  });

  it('leaves the password unchanged when it was not retyped on edit', () => {
    const input = toInput(formFromView(view()));
    expect('password' in input && input.password !== undefined).toBe(false);
  });

  it('sends an empty password to clear it', () => {
    expect(toInput({ ...formFromView(view()), clearPassword: true }).password).toBe('');
  });

  it('sends a typed password', () => {
    expect(toInput({ ...formFromView(view()), password: 's3cret' }).password).toBe('s3cret');
  });

  it('keeps the saved TLS mode, SSH settings and timeout it does not edit', () => {
    const ssh = { host: 'bastion', port: 22, user: 'ec2-user', keyPath: '/k' };
    const input = toInput(formFromView(view({ ssh, options: { tls: 'encrypt', connectTimeoutMs: 5000 } })));
    expect(input.ssh).toEqual(ssh);
    expect(input.options).toEqual({ tls: 'encrypt', connectTimeoutMs: 5000 });
  });

  it('includes the database only when one is set', () => {
    expect(toInput({ ...filled(), database: ' shop ' }).database).toBe('shop');
    expect('database' in toInput(filled())).toBe(false);
  });
});

describe('validateForm', () => {
  it('passes a complete form', () => {
    expect(validateForm(filled())).toEqual({});
  });

  it('requires a name, a host and a user', () => {
    const errors = validateForm({ ...filled(), name: ' ', host: '', user: '' });
    expect(Object.keys(errors).sort()).toEqual(['host', 'name', 'user']);
  });

  it('rejects a non-numeric or out-of-range port', () => {
    for (const port of ['abc', '0', '65536', '33.5', '']) expect(validateForm({ ...filled(), port }).port).toBeTruthy();
    expect(validateForm({ ...filled(), port: '65535' }).port).toBeUndefined();
  });
});

describe('tlsWarning', () => {
  it('warns for Encrypt only on any host', () => {
    expect(tlsWarning({ ...filled(), tls: 'encrypt' })).toBeTruthy();
  });
  it('warns for Off only on a remote host', () => {
    expect(tlsWarning({ ...filled(), host: 'localhost', tls: 'off' })).toBeNull();
    expect(tlsWarning({ ...filled(), host: 'db.example.com', tls: 'off' })).toBeTruthy();
  });
  it('says nothing for Verify', () => {
    expect(tlsWarning({ ...filled(), host: 'db.example.com', tls: 'verify' })).toBeNull();
  });
});

describe('needsSecretsToTest', () => {
  it('is false for an unchanged saved source', () => {
    expect(needsSecretsToTest(formFromView(view()), view())).toBe(false);
  });
  it('is true when a target field changed and no password was typed', () => {
    expect(needsSecretsToTest(setHost(formFromView(view()), 'db2.example.com'), view())).toBe(true);
    expect(needsSecretsToTest({ ...formFromView(view()), tls: 'encrypt', tlsChosen: true }, view())).toBe(true);
  });
  it('is false once a password is typed, or when nothing is saved', () => {
    expect(needsSecretsToTest({ ...setHost(formFromView(view()), 'x'), password: 'p' }, view())).toBe(false);
    expect(needsSecretsToTest(setHost(formFromView(view({ hasPassword: false })), 'x'), view({ hasPassword: false }))).toBe(false);
  });
  it('treats a missing saved TLS mode as the host default', () => {
    const saved = view({ host: 'localhost' });
    expect(needsSecretsToTest(formFromView(saved), saved)).toBe(false);
  });

  const fileHop = { host: 'bastion', port: 22, user: 'jump', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: 'SHA256:old' };
  it('is true when only sshHost changed on a source with a saved passphrase', () => {
    const saved = view({ hasPassword: false, hasSshPassphrase: true, ssh: fileHop });
    expect(needsSecretsToTest(formFromView(saved), saved)).toBe(false);
    expect(needsSecretsToTest({ ...formFromView(saved), sshHost: 'bastion2' }, saved)).toBe(true);
    expect(needsSecretsToTest({ ...formFromView(saved), sshHost: 'bastion2', sshPassphrase: 'pp' }, saved)).toBe(false);
  });
  it('a legacy hop with no keySource is the same key target as a file one', () => {
    const legacy = { ...fileHop, keySource: undefined };
    const saved = view({ hasSshPassphrase: true, ssh: legacy });
    expect(needsSecretsToTest(formFromView(saved), saved)).toBe(false);
  });
  it('after trustHostKey (G3): never the passphrase or the Argus key; the password unless TLS verifies', () => {
    const pp = view({ hasPassword: false, hasSshPassphrase: true, ssh: fileHop });
    expect(needsSecretsToTest(trustHostKey(formFromView(pp), 'SHA256:new'), pp)).toBe(false);
    const argus = view({ hasPassword: false, ssh: { host: 'bastion', port: 22, user: 'jump', keySource: 'argus', publicKey: 'ssh-ed25519 AAAA' } });
    expect(needsSecretsToTest(trustHostKey(formFromView(argus), 'SHA256:new'), argus)).toBe(false);
    const encrypt = view({ ssh: fileHop, options: { tls: 'encrypt' } });
    expect(needsSecretsToTest(trustHostKey(formFromView(encrypt), 'SHA256:new'), encrypt)).toBe(true);
    const verify = view({ ssh: fileHop, options: { tls: 'verify' } });
    expect(needsSecretsToTest(trustHostKey(formFromView(verify), 'SHA256:new'), verify)).toBe(false);
  });
});

describe('SSH tunnel', () => {
  const ssh = (over = {}) => ({ ...filled(), useSsh: true, sshHost: ' bastion ', sshUser: 'jump', keyPath: '/Users/x/.ssh/id_ed25519', ...over });

  it('a new form has SSH off, port 22 and a key file', () => {
    expect(emptyForm()).toMatchObject({ useSsh: false, sshPort: '22', keySource: 'file', sshPassphrase: '', clearSshPassphrase: false, regenerateSshKey: false });
  });

  it('toInput with ssh file', () => {
    const input = toInput(ssh());
    expect(input.ssh).toEqual({ host: 'bastion', port: 22, user: 'jump', keySource: 'file', keyPath: '/Users/x/.ssh/id_ed25519' });
    expect(input.ssh && 'publicKey' in input.ssh).toBe(false);
    expect('regenerateSshKey' in input).toBe(false);
  });

  it('toInput with argus', () => {
    const input = toInput(ssh({ keySource: 'argus', publicKey: 'ssh-ed25519 AAAA' }));
    expect(input.ssh).toEqual({ host: 'bastion', port: 22, user: 'jump', keySource: 'argus', publicKey: 'ssh-ed25519 AAAA' });
    expect('regenerateSshKey' in input).toBe(false);
    expect(toInput(ssh({ keySource: 'argus', regenerateSshKey: true })).regenerateSshKey).toBe(true);
  });

  it('useSsh off gives no ssh', () => {
    expect('ssh' in toInput(ssh({ useSsh: false }))).toBe(false);
  });

  it('formFromView round-trips a legacy { keyPath } as keySource file, and saves it unchanged', () => {
    const legacy = { host: 'bastion', port: 2222, user: 'jump', keyPath: '/k' };
    const saved = view({ ssh: legacy, options: { tls: 'verify' } });
    const f = formFromView(saved);
    expect(f).toMatchObject({ useSsh: true, sshHost: 'bastion', sshPort: '2222', sshUser: 'jump', keySource: 'file', keyPath: '/k' });
    // No keySource added: the server would see a changed hop and close the pool.
    expect(toInput(f).ssh).toEqual(legacy);
    expect(saveReconnects(saved, toInput(f))).toBe(false);
    expect(toInput({ ...f, keySource: 'argus' }).ssh).toMatchObject({ keySource: 'argus' });
  });

  it('carries the fingerprint and, for an Argus key, the public key', () => {
    const hop = { host: 'b', port: 22, user: 'u', keySource: 'argus' as const, publicKey: 'ssh-ed25519 AAAA', hostKeyFingerprint: 'SHA256:x' };
    const f = formFromView(view({ ssh: hop }));
    expect(f.publicKey).toBe('ssh-ed25519 AAAA');
    expect(toInput(f).ssh).toEqual(hop);
  });

  it('validateForm requires the bastion host, user and (for a file) the key file, and a port 1–65535', () => {
    const errors = validateForm(ssh({ sshHost: ' ', sshUser: '', keyPath: '', sshPort: '0' }));
    expect(Object.keys(errors).sort()).toEqual(['keyPath', 'sshHost', 'sshPort', 'sshUser']);
    expect(validateForm(ssh({ keySource: 'argus', keyPath: '' }))).toEqual({});
    expect(validateForm(ssh({ sshPort: '65536' })).sshPort).toBeTruthy();
    expect(validateForm({ ...filled(), sshHost: '' })).toEqual({});
  });

  it('trustHostKey sets the fingerprint', () => {
    expect(trustHostKey(ssh(), 'SHA256:abc').hostKeyFingerprint).toBe('SHA256:abc');
    expect(toInput(trustHostKey(ssh(), 'SHA256:abc')).ssh?.hostKeyFingerprint).toBe('SHA256:abc');
  });

  it('setSshEndpoint: a changed host or port has no pin; back to the saved one restores the saved pin', () => {
    const hop = { host: 'bastion', port: 22, user: 'jump', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: 'SHA256:saved' };
    const saved = view({ ssh: hop });
    let f = setSshEndpoint(formFromView(saved), { sshHost: 'bastio' }, saved);
    expect('hostKeyFingerprint' in f).toBe(false);
    f = setSshEndpoint(f, { sshHost: 'bastion' }, saved);
    expect(f.hostKeyFingerprint).toBe('SHA256:saved');
    expect(toInput(f).ssh?.hostKeyFingerprint).toBe('SHA256:saved');
    f = setSshEndpoint(f, { sshPort: '2222' }, saved);
    expect('hostKeyFingerprint' in f).toBe(false);
    expect(setSshEndpoint(f, { sshPort: '22' }, saved).hostKeyFingerprint).toBe('SHA256:saved');
  });

  it('setSshEndpoint on a new source: a pin trusted for one host is not carried to another', () => {
    const trusted = trustHostKey(ssh(), 'SHA256:abc');
    expect(setSshEndpoint(trusted, { sshHost: 'b2' }, undefined)).toMatchObject({ sshHost: 'b2' });
    expect('hostKeyFingerprint' in setSshEndpoint(trusted, { sshHost: 'b2' }, undefined)).toBe(false);
  });

  it('maps a typed or cleared passphrase like the password', () => {
    expect('sshPassphrase' in toInput(ssh())).toBe(false);
    expect(toInput(ssh({ sshPassphrase: 'pp' })).sshPassphrase).toBe('pp');
    expect(toInput(ssh({ clearSshPassphrase: true })).sshPassphrase).toBe('');
  });
});

describe('saveReconnects (the copy of the server’s needsReconnect)', () => {
  const saved: DataSourceView = {
    id: 'a', name: 'A', engine: 'mysql', host: 'db.example', port: 3306, user: 'u', color: 'none', readOnly: false,
    options: { tls: 'verify' }, hasPassword: true, hasSshPassphrase: false,
  };
  const body = toInput(formFromView(saved));

  it('a rename or recolor does not reconnect', () => {
    expect(saveReconnects(saved, body)).toBe(false);
    expect(saveReconnects(saved, { ...body, name: 'B', color: 'prod' })).toBe(false);
  });

  it('a new target, read-only, TLS or a password in the body does', () => {
    expect(saveReconnects(saved, { ...body, host: 'other' })).toBe(true);
    expect(saveReconnects(saved, { ...body, readOnly: true })).toBe(true);
    expect(saveReconnects(saved, { ...body, options: { tls: 'off' } })).toBe(true);
    expect(saveReconnects(saved, { ...body, password: '' })).toBe(true);
  });

  it('an Argus key source: the carried publicKey is no change, regenerateSshKey is one', () => {
    const ssh = { host: 'bastion', port: 22, user: 'u', keySource: 'argus' as const, publicKey: 'ssh-ed25519 AAAA argus-a' };
    const argus = { ...saved, ssh };
    const argusBody = toInput(formFromView(argus));
    expect(argusBody.ssh).toEqual(ssh);
    expect(saveReconnects(argus, argusBody)).toBe(false);
    expect(saveReconnects(argus, { ...argusBody, regenerateSshKey: true })).toBe(true);
  });
});

describe('agent access', () => {
  it('agentAccess defaults to off, round-trips through formFromView/toInput', () => {
    expect(emptyForm().agentAccess).toBe('off');
    expect(toInput(filled()).agentAccess).toBe('off');
    for (const agentAccess of ['off', 'read', 'readwrite'] as const) {
      expect(formFromView(view({ agentAccess })).agentAccess).toBe(agentAccess);
      expect(toInput(formFromView(view({ agentAccess }))).agentAccess).toBe(agentAccess);
    }
  });

  it('a view without agentAccess reads as off', () => {
    expect(formFromView(view()).agentAccess).toBe('off');
  });

  it('editing another field keeps it', () => {
    const f = { ...formFromView(view({ agentAccess: 'readwrite' })), name: 'Renamed', readOnly: true };
    expect(toInput(f).agentAccess).toBe('readwrite');
  });

  it('an access-only change does not reconnect', () => {
    const saved = view({ options: { tls: 'verify' }, agentAccess: 'off' });
    const body = toInput({ ...formFromView(saved), agentAccess: 'readwrite' });
    expect(body.agentAccess).toBe('readwrite');
    expect(saveReconnects(saved, body)).toBe(false);
  });
});

describe('agentAccessNote', () => {
  const L1 = 'Claude sessions in Argus can use this data source through the Argus MCP server. Rows an agent reads become part of that session’s conversation.';
  const L2 = 'This data source is read-only, so agents can only read.';
  const L3 = 'Each agent write waits for your approval in Argus.';
  const L3W = 'Agent writes run without asking for approval.';
  const L4 = 'The Argus MCP server is off in Settings, so sessions can’t reach this data source yet.';
  const note = (agentAccess: 'off' | 'read' | 'readwrite', over: { readOnly?: boolean; color?: 'none' | 'test' | 'prod' } = {}, mcp = true) =>
    agentAccessNote({ agentAccess, readOnly: false, color: 'none', ...over }, mcp);

  it('Off says nothing, even with the MCP server off', () => {
    expect(note('off')).toEqual([]);
    expect(note('off', { readOnly: true, color: 'prod' }, false)).toEqual([]);
  });
  it('read: the conversation line only', () => {
    expect(note('read')).toEqual([L1]);
    expect(note('read', { color: 'prod' })).toEqual([L1]);
  });
  it('read with Read only says nothing more', () => {
    expect(note('read', { readOnly: true })).toEqual([L1]);
  });
  it('readwrite + Read only: agents can only read', () => {
    expect(note('readwrite', { readOnly: true })).toEqual([L1, L2]);
    expect(note('readwrite', { readOnly: true, color: 'prod' })).toEqual([L1, L2]);
  });
  it('readwrite + prod: writes wait for approval', () => {
    expect(note('readwrite', { color: 'prod' })).toEqual([L1, L3]);
  });
  it('readwrite on a data source not marked prod: writes run without approval', () => {
    expect(note('readwrite')).toEqual([L1, L3W]);
    expect(note('readwrite', { color: 'test' })).toEqual([L1, L3W]);
    expect(note('readwrite', { color: 'test' }, false)).toEqual([L1, L3W, L4]);
  });
  it('any non-Off access with the MCP server off adds the Settings line last', () => {
    expect(note('read', {}, false)).toEqual([L1, L4]);
    expect(note('readwrite', { readOnly: true }, false)).toEqual([L1, L2, L4]);
    expect(note('readwrite', { color: 'prod' }, false)).toEqual([L1, L3, L4]);
  });
});
