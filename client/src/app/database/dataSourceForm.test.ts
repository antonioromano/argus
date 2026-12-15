import { describe, it, expect } from 'vitest';
import type { DataSourceView } from '@argus/shared';
import {
  defaultTlsMode, emptyForm, formFromView, needsPasswordToTest, saveReconnects, setHost, tlsWarning, toInput, validateForm,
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
      color: 'none', readOnly: false, options: { tls: 'off' },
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

describe('needsPasswordToTest', () => {
  it('is false for an unchanged saved source', () => {
    expect(needsPasswordToTest(formFromView(view()), view())).toBe(false);
  });
  it('is true when a target field changed and no password was typed', () => {
    expect(needsPasswordToTest(setHost(formFromView(view()), 'db2.example.com'), view())).toBe(true);
    expect(needsPasswordToTest({ ...formFromView(view()), tls: 'encrypt', tlsChosen: true }, view())).toBe(true);
  });
  it('is false once a password is typed, or when nothing is saved', () => {
    expect(needsPasswordToTest({ ...setHost(formFromView(view()), 'x'), password: 'p' }, view())).toBe(false);
    expect(needsPasswordToTest(setHost(formFromView(view({ hasPassword: false })), 'x'), view({ hasPassword: false }))).toBe(false);
  });
  it('treats a missing saved TLS mode as the host default', () => {
    const saved = view({ host: 'localhost' });
    expect(needsPasswordToTest(formFromView(saved), saved)).toBe(false);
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
