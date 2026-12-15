import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, X } from 'lucide-react';
import type { DataSourceColor, DataSourceInput, DataSourceView, TestConnectionResult, TestConnectionStepId, TlsMode } from '@argus/shared';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Field, TextInput, Toggle } from '../../components/primitives/Form.js';
import { Segmented } from '../../components/primitives/Segmented.js';
import { Button } from '../../components/primitives/Button.js';
import { Icon } from '../../components/primitives/Icon.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { Row, Stack, Text } from '../../components/primitives/Layout.js';
import { api, ApiError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import {
  emptyForm, formFromView, needsPasswordToTest, setHost, tlsWarning, toInput, validateForm, type DataSourceForm,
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

const STEP_LABEL: Record<TestConnectionStepId, string> = {
  ssh: 'SSH tunnel',
  sshAuth: 'SSH key accepted',
  connect: 'Connect',
  login: 'Log in',
  query: 'Run a query',
};

const STEP_FAILED: Record<TestConnectionStepId, string> = {
  ssh: 'Couldn’t open the SSH tunnel',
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
export function DataSourceSheet({ initial, create, update, onClose, onSaved, autoTest }: DataSourceSheetProps) {
  const [form, setForm] = useState<DataSourceForm>(() => (initial ? formFromView(initial) : emptyForm()));
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });

  const errors = validateForm(form);
  const shown = submitted ? errors : {};
  const valid = Object.keys(errors).length === 0;

  /** Every edit drops a test result that no longer describes the form. */
  const edit = (patch: Partial<DataSourceForm> | ((f: DataSourceForm) => DataSourceForm)) => {
    setForm((f) => (typeof patch === 'function' ? patch(f) : { ...f, ...patch }));
    setTest((t) => (t.phase === 'running' ? t : { phase: 'idle' }));
  };

  const runTest = async (f: DataSourceForm = form) => {
    if (Object.keys(validateForm(f)).length > 0) { setSubmitted(true); return; }
    setTest({ phase: 'running' });
    try {
      const result = await api.testDataSourceInput({ ...toInput(f), ...(initial ? { id: initial.id } : {}) });
      setTest({ phase: 'done', result });
    } catch (error) {
      setTest({ phase: 'error', error });
    }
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
  const askPassword = needsPasswordToTest(form, initial);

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

        <Stack gap={2} className="argus-db-test">
          <Row gap={3}>
            <Button variant="outline" size="sm" loading={test.phase === 'running'} onClick={() => { void runTest(); }}>
              Test connection
            </Button>
            {askPassword && <Text size="caption" tone="muted">Enter the password to test changed connection details.</Text>}
          </Row>
          {test.phase === 'error' && (
            <InlineErrorState error={test.error} fallbackTitle="Couldn’t test the connection" onRetry={() => { void runTest(); }} />
          )}
          {test.phase === 'done' && <TestResult result={test.result} onRetry={() => { void runTest(); }} />}
        </Stack>
      </Stack>
    </Sheet>
  );
}

function TestResult({ result, onRetry }: { result: TestConnectionResult; onRetry: () => void }) {
  const failed = result.steps.find((s) => !s.ok);
  return (
    <Stack gap={1}>
      {result.steps.map((s) => (
        <Row key={s.id} gap={2} data-testid="test-step" data-ok={String(s.ok)}>
          <Icon icon={s.ok ? Check : X} size="sm" color={s.ok ? 'var(--ok)' : 'var(--danger)'} />
          <Text size="small" tone={s.ok ? 'default' : 'danger'}>{STEP_LABEL[s.id]}</Text>
          <Text size="caption" tone="faint" mono>{`${s.ms} ms`}</Text>
        </Row>
      ))}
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
