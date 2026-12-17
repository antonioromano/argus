import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, X } from 'lucide-react';
import type {
  DataSourceColor, DataSourceInput, DbAgentAccess, DataSourceView, SshHostKeyCheck, SshKeySource, TestConnectionResult, TestConnectionStepId, TlsMode,
} from '@argus/shared';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Field, TextInput, Toggle } from '../../components/primitives/Form.js';
import { Segmented } from '../../components/primitives/Segmented.js';
import { Button } from '../../components/primitives/Button.js';
import { Icon } from '../../components/primitives/Icon.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { Row, Stack, Text } from '../../components/primitives/Layout.js';
import { api, ApiError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import {
  AGENT_ACCESS_MCP_OFF, agentAccessNote, emptyForm, formFromView, needsSecretsToTest, setHost, setSshEndpoint, tlsWarning, toInput, trustHostKey, validateForm,
  type DataSourceForm,
} from './dataSourceForm.js';

interface DataSourceSheetProps {
  /** The saved source to edit; omitted for a new one. */
  initial?: DataSourceView;
  create: (input: DataSourceInput) => Promise<DataSourceView>;
  /** null: not saved (the user kept pending grid changes a reconnect would drop); the sheet stays open. */
  update: (id: string, input: DataSourceInput) => Promise<DataSourceView | null>;
  onClose: () => void;
  onSaved: (ds: DataSourceView) => void;
  /** Run Test connection as soon as the sheet opens (the row menu's Test Connection). */
  autoTest?: boolean;
  /** The Argus MCP server setting: while off, Agent access says sessions can't reach the source yet. */
  mcpServerEnabled: boolean;
  /** Turns the Argus MCP server on, from Agent access's warning. */
  onEnableMcp?: () => void;
}

const TLS_OPTIONS: readonly { value: TlsMode; label: string }[] = [
  { value: 'verify', label: 'Verify' },
  { value: 'encrypt', label: 'Encrypt only' },
  { value: 'off', label: 'Off' },
];

const COLOR_OPTIONS: readonly { value: DataSourceColor; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'test', label: 'Test' },
  { value: 'prod', label: 'Prod' },
];

const AGENT_ACCESS_OPTIONS: readonly { value: DbAgentAccess; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'read', label: 'Read only' },
  { value: 'readwrite', label: 'Read and write' },
];

const KEY_SOURCE_OPTIONS: readonly { value: SshKeySource; label: string }[] = [
  { value: 'file', label: 'Key file' },
  { value: 'argus', label: 'Argus key' },
];

const STEP_LABEL: Record<TestConnectionStepId, string> = {
  ssh: 'Reach the SSH bastion',
  sshAuth: 'SSH key accepted',
  connect: 'Connect',
  login: 'Log in',
  query: 'Run a query',
};

const STEP_FAILED: Record<TestConnectionStepId, string> = {
  ssh: 'Couldn’t reach the SSH bastion',
  sshAuth: 'The bastion rejected the key',
  connect: 'Couldn’t reach the server',
  login: 'Couldn’t log in',
  query: 'The test query failed',
};

const KEYCHAIN_UNAVAILABLE = 'The Keychain isn’t available, so the password can’t be saved.';

/** A labelled control that is not a single input (so not a <label>). */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack gap={1.5} role="group" aria-label={label}>
      <span className="eyebrow" style={{ color: 'var(--fg-2)' }}>{label}</span>
      {children}
    </Stack>
  );
}

type TestState =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'done'; result: TestConnectionResult }
  | { phase: 'error'; error: unknown };

/** New / edit data source, with Test connection. */
export function DataSourceSheet({ initial, create, update, onClose, onSaved, autoTest, mcpServerEnabled, onEnableMcp }: DataSourceSheetProps) {
  const [form, setForm] = useState<DataSourceForm>(() => (initial ? formFromView(initial) : emptyForm()));
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });

  const errors = validateForm(form);
  const shown = submitted ? errors : {};
  const valid = Object.keys(errors).length === 0;

  /** Bumped by every test and every edit: only the latest test's answer is shown. */
  const testSeq = useRef(0);

  /** Every edit drops a test result (or a running test's answer) that no longer describes the form. */
  const edit = (patch: Partial<DataSourceForm> | ((f: DataSourceForm) => DataSourceForm)) => {
    setForm((f) => (typeof patch === 'function' ? patch(f) : { ...f, ...patch }));
    testSeq.current++;
    setTest({ phase: 'idle' });
  };

  const runTest = async (f: DataSourceForm = form) => {
    if (Object.keys(validateForm(f)).length > 0) { setSubmitted(true); return; }
    const seq = ++testSeq.current;
    setTest({ phase: 'running' });
    try {
      const result = await api.testDataSourceInput({ ...toInput(f), ...(initial ? { id: initial.id } : {}) });
      if (seq === testSeq.current) setTest({ phase: 'done', result });
    } catch (error) {
      if (seq === testSeq.current) setTest({ phase: 'error', error });
    }
  };

  /** Pin the bastion's host key, then test again with it. */
  const trust = (fingerprint: string) => {
    const next = trustHostKey(form, fingerprint);
    setForm(next);
    void runTest(next);
  };

  const pickKeyFile = async () => {
    try {
      const path = await window.electronDatabases?.pickSshKeyFile();
      if (path) edit({ keyPath: path });
    } catch (err) {
      toastError(err, 'Couldn’t open the key file picker');
    }
  };

  const copyPublicKey = (publicKey: string) => {
    navigator.clipboard.writeText(publicKey).then(
      () => pushToast('Public key copied', 'ok'),
      (err: unknown) => toastError(err, 'Couldn’t copy the public key'),
    );
  };

  const autoTested = useRef(false);
  useEffect(() => {
    if (!autoTest || autoTested.current) return;
    autoTested.current = true;
    void runTest();
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTest]);

  const save = async () => {
    setSubmitted(true);
    if (!valid || saving) return;
    setSaving(true);
    setPasswordError(null);
    try {
      const input = toInput(form);
      const ds = initial ? await update(initial.id, input) : await create(input);
      if (ds) onSaved(ds);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) setPasswordError(KEYCHAIN_UNAVAILABLE);
      else toastError(err, 'Couldn’t save the data source');
    } finally {
      setSaving(false);
    }
  };

  const savedPassword = !!initial?.hasPassword && !form.clearPassword;
  const warning = tlsWarning(form);
  const savedPassphrase = !!initial?.hasSshPassphrase && !form.clearSshPassphrase;
  const askSecrets = needsSecretsToTest(form, initial);
  // Which secret is missing: the same check with a passphrase typed leaves only the password.
  const askPassword = askSecrets && needsSecretsToTest({ ...form, sshPassphrase: form.sshPassphrase || ' ' }, initial);
  const askPassphrase = askSecrets && needsSecretsToTest({ ...form, password: form.password || ' ' }, initial);
  const askText = askPassword && askPassphrase ? 'Enter the password and passphrase to test changed connection details.'
    : askPassphrase ? 'Enter the passphrase to test changed connection details.'
      : 'Enter the password to test changed connection details.';
  const pickerAvailable = !!window.electronDatabases;
  const accessNote = agentAccessNote(form, mcpServerEnabled);

  return (
    <Sheet
      eyebrow="Databases"
      title={initial ? 'Edit data source' : 'New data source'}
      width={520}
      onClose={onClose}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => { void save(); }}>Save</Button>
        </>
      )}
    >
      <Stack gap={4}>
        <Field label="Name" required error={shown.name}>
          <TextInput value={form.name} onChange={(name) => edit({ name })} autoFocus placeholder="Staging" error={!!shown.name} />
        </Field>

        <Row gap={3} align="start">
          <Stack grow>
            <Field label="Host" required error={shown.host}>
              <TextInput value={form.host} onChange={(host) => edit((f) => setHost(f, host))} mono placeholder="db.example.com"
                spellCheck={false} autoCapitalize="off" error={!!shown.host} />
            </Field>
          </Stack>
          <div className="argus-db-port">
            <Field label="Port" error={shown.port}>
              <TextInput value={form.port} onChange={(port) => edit({ port })} mono error={!!shown.port} />
            </Field>
          </div>
        </Row>

        <Field label="User" required error={shown.user}>
          <TextInput value={form.user} onChange={(user) => edit({ user })} mono spellCheck={false} autoCapitalize="off" error={!!shown.user} />
        </Field>

        <Stack gap={1}>
          <Field label="Password" error={passwordError ?? undefined}>
            <TextInput
              type="password"
              value={form.password}
              onChange={(password) => { setPasswordError(null); edit({ password }); }}
              placeholder={savedPassword ? 'Saved in Keychain' : undefined}
              autoComplete="off"
              error={!!passwordError}
            />
          </Field>
          {initial?.hasPassword && (
            <Row>
              <button
                type="button"
                className="argus-tree-empty-action argus-db-link"
                onClick={() => edit({ clearPassword: !form.clearPassword, password: '' })}
              >
                {form.clearPassword ? 'Keep saved password' : 'Clear password'}
              </button>
              {form.clearPassword && <Text size="caption" tone="faint">&nbsp;· Removed from the Keychain when you save</Text>}
            </Row>
          )}
        </Stack>

        <Field label="Database" hint="Optional">
          <TextInput value={form.database} onChange={(database) => edit({ database })} mono spellCheck={false} autoCapitalize="off" />
        </Field>

        <Group label="TLS">
          <Segmented label="TLS" options={TLS_OPTIONS} value={form.tls} onChange={(tls) => edit({ tls, tlsChosen: true })} />
          {warning && <Text as="div" size="caption" tone="warn" data-testid="tls-warning">{warning}</Text>}
        </Group>

        <Group label="Color">
          <Segmented label="Color" options={COLOR_OPTIONS} value={form.color} onChange={(color) => edit({ color })} />
        </Group>

        <Toggle label="Read only" checked={form.readOnly} onChange={(readOnly) => edit({ readOnly })} />

        <Group label="Agent access">
          <Segmented label="Agent access" options={AGENT_ACCESS_OPTIONS} value={form.agentAccess} onChange={(agentAccess) => edit({ agentAccess })} />
          {accessNote.length > 0 && (
            <Stack gap={1} data-testid="agent-access-note">
              {accessNote.map((line) => (line === AGENT_ACCESS_MCP_OFF && onEnableMcp ? (
                <Row key={line} gap={2} align="start">
                  <Text as="div" size="caption" tone="warn" style={{ flex: 1 }}>{line}</Text>
                  <Button variant="outline" size="sm" onClick={onEnableMcp}>Turn on</Button>
                </Row>
              ) : (
                <Text key={line} as="div" size="caption" tone={line === AGENT_ACCESS_MCP_OFF ? 'warn' : 'muted'}>{line}</Text>
              )))}
            </Stack>
          )}
        </Group>

        <Group label="SSH tunnel">
          <Toggle label="Use SSH tunnel" checked={form.useSsh} onChange={(useSsh) => edit({ useSsh })} />
          {form.useSsh && (
            <Stack gap={4}>
              <Row gap={3} align="start">
                <Stack grow>
                  <Field label="Bastion host" required error={shown.sshHost}>
                    <TextInput value={form.sshHost} onChange={(sshHost) => edit((f) => setSshEndpoint(f, { sshHost }, initial))} mono
                      placeholder="bastion.example.com" spellCheck={false} autoCapitalize="off" error={!!shown.sshHost} />
                  </Field>
                </Stack>
                <div className="argus-db-port">
                  <Field label="Port" error={shown.sshPort}>
                    <TextInput value={form.sshPort} onChange={(sshPort) => edit((f) => setSshEndpoint(f, { sshPort }, initial))} mono error={!!shown.sshPort} />
                  </Field>
                </div>
              </Row>

              <Field label="User" required error={shown.sshUser}>
                <TextInput value={form.sshUser} onChange={(sshUser) => edit({ sshUser })} mono spellCheck={false} autoCapitalize="off" error={!!shown.sshUser} />
              </Field>

              <Group label="Key">
                <Segmented label="Key" options={KEY_SOURCE_OPTIONS} value={form.keySource} onChange={(keySource) => edit({ keySource })} />
              </Group>

              {form.keySource === 'file' ? (
                <>
                  <Row gap={3} align="end">
                    <Stack grow>
                      <Field label="Private key file" required error={shown.keyPath}>
                        <TextInput value={form.keyPath} onChange={(keyPath) => edit({ keyPath })} mono placeholder="~/.ssh/id_ed25519"
                          spellCheck={false} autoCapitalize="off" error={!!shown.keyPath} />
                      </Field>
                    </Stack>
                    {pickerAvailable && (
                      <Button variant="outline" onClick={() => { void pickKeyFile(); }}>Choose…</Button>
                    )}
                  </Row>
                  <Stack gap={1}>
                    <Field label="Passphrase">
                      <TextInput
                        type="password"
                        value={form.sshPassphrase}
                        onChange={(sshPassphrase) => edit({ sshPassphrase })}
                        placeholder={savedPassphrase ? 'Saved in Keychain' : undefined}
                        autoComplete="off"
                      />
                    </Field>
                    {initial?.hasSshPassphrase && (
                      <Row>
                        <button
                          type="button"
                          className="argus-tree-empty-action argus-db-link"
                          onClick={() => edit({ clearSshPassphrase: !form.clearSshPassphrase, sshPassphrase: '' })}
                        >
                          {form.clearSshPassphrase ? 'Keep saved passphrase' : 'Clear passphrase'}
                        </button>
                        {form.clearSshPassphrase && <Text size="caption" tone="faint">&nbsp;· Removed from the Keychain when you save</Text>}
                      </Row>
                    )}
                  </Stack>
                </>
              ) : form.publicKey ? (
                <Group label="Public key">
                  <Text as="div" size="caption" mono className="argus-db-pubkey" data-testid="public-key">{form.publicKey}</Text>
                  <Row gap={3}>
                    <Button variant="outline" size="sm" onClick={() => copyPublicKey(form.publicKey!)}>Copy</Button>
                  </Row>
                  <Text as="div" size="caption" tone="muted">
                    {`Add this line to ~/.ssh/authorized_keys for ${form.sshUser.trim()} on the bastion.`}
                  </Text>
                  {form.regenerateSshKey ? (
                    <Stack gap={1}>
                      <Text as="div" size="caption" tone="warn">A new key pair is created when you save. The old key stops working.</Text>
                      <Row>
                        <button type="button" className="argus-tree-empty-action argus-db-link" onClick={() => edit({ regenerateSshKey: false })}>
                          Keep current key
                        </button>
                      </Row>
                    </Stack>
                  ) : (
                    <Row>
                      <button type="button" className="argus-tree-empty-action argus-db-link" onClick={() => edit({ regenerateSshKey: true })}>
                        Create a new key pair
                      </button>
                    </Row>
                  )}
                </Group>
              ) : (
                <Text as="div" size="caption" tone="muted">Argus creates a key pair when you save. Then copy its public key to the bastion.</Text>
              )}
            </Stack>
          )}
        </Group>

        <Stack gap={2} className="argus-db-test">
          <Row gap={3}>
            <Button variant="outline" size="sm" loading={test.phase === 'running'} onClick={() => { void runTest(); }}>
              Test connection
            </Button>
            {askSecrets && <Text size="caption" tone="muted">{askText}</Text>}
          </Row>
          {test.phase === 'error' && (
            <InlineErrorState error={test.error} fallbackTitle="Couldn’t test the connection" onRetry={() => { void runTest(); }} />
          )}
          {test.phase === 'done' && (
            <TestResult result={test.result} sshHost={form.sshHost.trim()} onTrust={trust} onRetry={() => { void runTest(); }} />
          )}
        </Stack>
      </Stack>
    </Sheet>
  );
}

function TestResult({ result, sshHost, onTrust, onRetry }: {
  result: TestConnectionResult;
  sshHost: string;
  onTrust: (fingerprint: string) => void;
  onRetry: () => void;
}) {
  const failed = result.steps.find((s) => !s.ok);
  // The host-key panel says what went wrong at the bastion; the step's own error would repeat it.
  if (result.hostKey) {
    return (
      <Stack gap={1}>
        <Steps result={result} />
        <HostKeyPanel check={result.hostKey} sshHost={sshHost} onTrust={onTrust} />
      </Stack>
    );
  }
  return (
    <Stack gap={1}>
      <Steps result={result} />
      {result.ok && result.serverVersion && (
        <Text size="caption" tone="muted">{`Connected · MySQL ${result.serverVersion}`}</Text>
      )}
      {failed && (
        <InlineErrorState
          error={failed.error ?? STEP_FAILED[failed.id]}
          fallbackTitle={STEP_FAILED[failed.id]}
          cause={failed.error}
          onRetry={onRetry}
        />
      )}
    </Stack>
  );
}

function Steps({ result }: { result: TestConnectionResult }) {
  return (
    <>
      {result.steps.map((s) => (
        <Row key={s.id} gap={2} data-testid="test-step" data-ok={String(s.ok)}>
          <Icon icon={s.ok ? Check : X} size="sm" color={s.ok ? 'var(--ok)' : 'var(--danger)'} />
          <Text size="small" tone={s.ok ? 'default' : 'danger'}>{STEP_LABEL[s.id]}</Text>
          <Text size="caption" tone="faint" mono>{`${s.ms} ms`}</Text>
        </Row>
      ))}
    </>
  );
}

/** An unknown bastion host key to trust on first use, or a changed one to refuse unless trusted again. */
function HostKeyPanel({ check, sshHost, onTrust }: { check: SshHostKeyCheck; sshHost: string; onTrust: (fingerprint: string) => void }) {
  if (check.status === 'unknown') {
    return (
      <Stack gap={1.5} className="argus-db-hostkey" data-testid="host-key">
        <Text as="div" size="small">{`First connection to ${sshHost}. Trust it only if its host key fingerprint is:`}</Text>
        <Text as="div" size="caption" mono className="argus-db-pubkey">{check.fingerprint}</Text>
        <Row>
          <Button variant="outline" size="sm" onClick={() => onTrust(check.fingerprint)}>Trust host key</Button>
        </Row>
      </Stack>
    );
  }
  return (
    <Stack gap={1.5} className="argus-db-hostkey" data-testid="host-key" role="alert">
      <Text as="div" size="small" tone="danger">
        {`The host key of ${sshHost} has changed. Someone could be intercepting the connection.`}
      </Text>
      <Row gap={2}>
        <Text size="caption" tone="muted">Expected</Text>
        <Text size="caption" mono>{check.expected ?? ''}</Text>
      </Row>
      <Row gap={2}>
        <Text size="caption" tone="muted">Got</Text>
        <Text size="caption" mono>{check.fingerprint}</Text>
      </Row>
      <Row>
        <Button variant="danger" size="sm" onClick={() => onTrust(check.fingerprint)}>Trust new key</Button>
      </Row>
    </Stack>
  );
}
