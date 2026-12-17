import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, TestConnectionResult } from '@argus/shared';
import { ApiError } from '../../services/api.js';
import { DataSourceSheet } from './DataSourceSheet.js';

const mocks = vi.hoisted(() => ({ testInput: vi.fn(), toastError: vi.fn(), pushToast: vi.fn() }));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: { testDataSourceInput: mocks.testInput },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const SAVED: DataSourceView = {
  id: 'ds1', name: 'Staging', engine: 'mysql', host: 'db.example.com', port: 3306, user: 'app',
  color: 'none', readOnly: false, hasPassword: true, hasSshPassphrase: false, options: { tls: 'verify' },
};
const OK: TestConnectionResult = {
  ok: true, serverVersion: '8.0.36',
  steps: [{ id: 'connect', ok: true, ms: 12 }, { id: 'login', ok: true, ms: 30 }, { id: 'query', ok: true, ms: 4 }],
};

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.testInput.mockReset().mockResolvedValue(OK);
  mocks.toastError.mockReset();
  mocks.pushToast.mockReset();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); delete window.electronDatabases; });

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };

function render(initial?: DataSourceView, mcpServerEnabled = true) {
  const h = {
    create: vi.fn(async (input) => ({ ...SAVED, ...input, id: 'new1' })),
    update: vi.fn(async (id, input) => ({ ...SAVED, ...input, id })),
    onClose: vi.fn(), onSaved: vi.fn(),
  };
  act(() => root.render(<DataSourceSheet initial={initial} mcpServerEnabled={mcpServerEnabled} {...h} />));
  return h;
}

/** The input inside the Field labelled `label`. */
function input(label: string): HTMLInputElement {
  const field = [...document.querySelectorAll('label')].find((l) => l.querySelector('.eyebrow')?.textContent?.replace('*', '').replace('required', '').trim() === label);
  return field!.querySelector('input')!;
}
function type(label: string, value: string) {
  const el = input(label);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
const radio = (label: string) =>
  [...document.querySelectorAll('[role="radio"]')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

/** The input inside the Field labelled `label` in the SSH tunnel group. */
function sshInput(label: string): HTMLInputElement {
  const group = document.querySelector('[role="group"][aria-label="SSH tunnel"]')!;
  const field = [...group.querySelectorAll('label')].find((l) => l.querySelector('.eyebrow')?.textContent?.replace('*', '').replace('required', '').trim() === label);
  return field!.querySelector('input')!;
}
function typeSsh(label: string, value: string) {
  const el = sshInput(label);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
function toggle(label: string) {
  const l = [...document.querySelectorAll('label')].find((x) => x.lastElementChild?.textContent === label)!;
  act(() => (l.firstElementChild as HTMLElement).click());
}

function fillNew() {
  type('Name', 'Local');
  type('Host', 'localhost');
  type('User', 'root');
  type('Password', 'pw');
}

describe('DataSourceSheet', () => {
  it('Test connection shows each step with its time', async () => {
    render();
    fillNew();
    await act(async () => { button('Test connection')!.click(); });
    await flush();
    expect(mocks.testInput).toHaveBeenCalledWith(expect.objectContaining({ host: 'localhost', user: 'root', password: 'pw', options: { tls: 'off' } }));
    const steps = [...document.querySelectorAll('[data-testid="test-step"]')];
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => s.getAttribute('data-ok'))).toEqual(['true', 'true', 'true']);
    expect(steps[1].textContent).toContain('30 ms');
  });

  it('a failed step shows its error inline, not as a toast', async () => {
    mocks.testInput.mockResolvedValue({
      ok: false,
      steps: [{ id: 'connect', ok: true, ms: 10 }, { id: 'login', ok: false, ms: 20, error: 'Access denied for user root' }],
    } satisfies TestConnectionResult);
    render();
    fillNew();
    await act(async () => { button('Test connection')!.click(); });
    await flush();
    expect(document.querySelector('[data-testid="test-step"][data-ok="false"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Access denied for user root');
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('Save creates the data source from the form', async () => {
    const h = render();
    fillNew();
    await act(async () => { button('Save')!.click(); });
    await flush();
    expect(h.create).toHaveBeenCalledWith({
      name: 'Local', engine: 'mysql', host: 'localhost', port: 3306, user: 'root',
      color: 'none', readOnly: false, options: { tls: 'off' }, password: 'pw', agentAccess: 'off',
    });
    expect(h.onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'new1' }));
  });

  it('Save does nothing while a required field is empty and marks it', async () => {
    const h = render();
    type('Name', 'x');
    await act(async () => { button('Save')!.click(); });
    expect(h.create).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Enter a host');
  });

  it('a Keychain failure shows under Password', async () => {
    const h = render();
    h.create.mockRejectedValue(new ApiError(503, 'Keychain unavailable: passwords can’t be saved.'));
    fillNew();
    await act(async () => { button('Save')!.click(); });
    await flush();
    const pwField = input('Password').closest('label')!;
    expect(pwField.textContent).toMatch(/Keychain/);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(h.onSaved).not.toHaveBeenCalled();
  });

  it('other save failures toast', async () => {
    const h = render();
    h.create.mockRejectedValue(new ApiError(400, 'Name must be 1 to 80 characters.'));
    fillNew();
    await act(async () => { button('Save')!.click(); });
    await flush();
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
  });

  it('Encrypt only shows a warning', () => {
    render();
    type('Host', 'db.example.com');
    expect(document.querySelector('[data-testid="tls-warning"]')).toBeNull();
    act(() => radio('Encrypt only').click());
    expect(document.querySelector('[data-testid="tls-warning"]')?.textContent).toMatch(/certificate/i);
  });

  it('Off warns for a remote host but not for localhost', () => {
    render();
    type('Host', 'db.example.com');
    act(() => radio('Off').click());
    expect(document.querySelector('[data-testid="tls-warning"]')).not.toBeNull();
    type('Host', 'localhost');
    expect(document.querySelector('[data-testid="tls-warning"]')).toBeNull();
  });

  it('defaults TLS from the host until one is picked', () => {
    render();
    type('Host', 'localhost');
    expect(radio('Off').getAttribute('aria-checked')).toBe('true');
    type('Host', 'db.example.com');
    expect(radio('Verify').getAttribute('aria-checked')).toBe('true');
  });

  describe('SSH tunnel', () => {
    const HOP = { host: 'bastion', port: 22, user: 'jump', keySource: 'file' as const, keyPath: '/k', hostKeyFingerprint: 'SHA256:old' };
    const ARGUS: DataSourceView = {
      ...SAVED, hasPassword: false,
      ssh: { host: 'bastion', port: 22, user: 'jump', keySource: 'argus', publicKey: 'ssh-ed25519 AAAAC3Nz argus-ds1' },
    };

    it('sits under Read only and above Test connection', () => {
      render();
      const text = document.body.textContent!;
      expect(text.indexOf('Read only')).toBeLessThan(text.indexOf('Use SSH tunnel'));
      expect(text.indexOf('Use SSH tunnel')).toBeLessThan(text.indexOf('Test connection'));
      expect(document.querySelector('[role="group"][aria-label="SSH tunnel"]')).not.toBeNull();
    });

    it('Choose… fills the key path', async () => {
      const pickSshKeyFile = vi.fn(async () => '/Users/x/.ssh/id_ed25519');
      window.electronDatabases = { pickSshKeyFile };
      render();
      toggle('Use SSH tunnel');
      await act(async () => { button('Choose…')!.click(); });
      await flush();
      expect(pickSshKeyFile).toHaveBeenCalledTimes(1);
      expect(sshInput('Private key file').value).toBe('/Users/x/.ssh/id_ed25519');
    });

    it('hides Choose… without the Electron bridge', () => {
      render();
      toggle('Use SSH tunnel');
      expect(button('Choose…')).toBeUndefined();
      expect(sshInput('Private key file')).toBeTruthy();
    });

    it('sends the hop on save', async () => {
      const h = render();
      fillNew();
      toggle('Use SSH tunnel');
      typeSsh('Bastion host', 'bastion');
      typeSsh('User', 'jump');
      typeSsh('Private key file', '/k');
      typeSsh('Passphrase', 'pp');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.create.mock.calls[0][0]).toMatchObject({
        ssh: { host: 'bastion', port: 22, user: 'jump', keySource: 'file', keyPath: '/k' }, sshPassphrase: 'pp',
      });
    });

    it('public key Copy', async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      render(ARGUS);
      expect(radio('Argus key').getAttribute('aria-checked')).toBe('true');
      expect(document.body.textContent).toContain('ssh-ed25519 AAAAC3Nz argus-ds1');
      expect(document.body.textContent).toContain('Add this line to ~/.ssh/authorized_keys for jump on the bastion.');
      await act(async () => { button('Copy')!.click(); });
      await flush();
      expect(writeText).toHaveBeenCalledWith('ssh-ed25519 AAAAC3Nz argus-ds1');
      expect(mocks.pushToast).toHaveBeenCalledWith('Public key copied', 'ok');
    });

    it('Create a new key pair asks for a new one on save', async () => {
      const h = render(ARGUS);
      act(() => button('Create a new key pair')!.click());
      expect(document.body.textContent).toContain('A new key pair is created when you save. The old key stops working.');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update.mock.calls[0][1].regenerateSshKey).toBe(true);
    });

    it('an unsaved Argus key says one is created on save', () => {
      render();
      toggle('Use SSH tunnel');
      act(() => radio('Argus key').click());
      expect(document.body.textContent).toContain('Argus creates a key pair when you save. Then copy its public key to the bastion.');
    });

    it('unknown host key → Trust host key reruns the test with the fingerprint', async () => {
      mocks.testInput.mockResolvedValueOnce({
        ok: false, hostKey: { status: 'unknown', fingerprint: 'SHA256:abc' },
        steps: [{ id: 'ssh', ok: false, ms: 9, error: 'Host key not trusted' }],
      } satisfies TestConnectionResult);
      render(ARGUS);
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      expect(document.body.textContent).toContain('First connection to bastion. Trust it only if its host key fingerprint is:');
      expect(document.body.textContent).toContain('SHA256:abc');
      expect(document.body.textContent).not.toContain('Enter the');
      await act(async () => { button('Trust host key')!.click(); });
      await flush();
      expect(mocks.testInput).toHaveBeenCalledTimes(2);
      const second = mocks.testInput.mock.calls[1][0];
      expect(second.ssh.hostKeyFingerprint).toBe('SHA256:abc');
      expect(second.id).toBe('ds1');
      expect(second.sshPassphrase).toBeUndefined();
    });

    it('mismatch shows Expected/Got and a danger Trust new key', async () => {
      mocks.testInput.mockResolvedValueOnce({
        ok: false, hostKey: { status: 'mismatch', fingerprint: 'SHA256:new', expected: 'SHA256:old' },
        steps: [{ id: 'ssh', ok: false, ms: 9 }],
      } satisfies TestConnectionResult);
      render({ ...SAVED, ssh: HOP });
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      const panel = document.querySelector('[data-testid="host-key"]')!;
      expect(panel.textContent).toContain('The host key of bastion has changed. Someone could be intercepting the connection.');
      expect(panel.textContent).toContain('Expected');
      expect(panel.textContent).toContain('SHA256:old');
      expect(panel.textContent).toContain('Got');
      expect(panel.textContent).toContain('SHA256:new');
      expect(button('Trust new key')!.style.color).toBe('var(--danger)');
      await act(async () => { button('Trust new key')!.click(); });
      await flush();
      expect(mocks.testInput.mock.calls[1][0].ssh.hostKeyFingerprint).toBe('SHA256:new');
    });

    it('a typo in the bastion host and back keeps the saved pin, and Save sends it', async () => {
      const h = render({ ...SAVED, ssh: HOP });
      typeSsh('Bastion host', 'bastio');
      typeSsh('Bastion host', 'bastion');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update.mock.calls[0][1].ssh.hostKeyFingerprint).toBe('SHA256:old');
    });

    it('a changed bastion host saves no pin', async () => {
      const h = render({ ...SAVED, ssh: HOP });
      typeSsh('Bastion host', 'bastion2');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update.mock.calls[0][1].ssh.hostKeyFingerprint).toBeUndefined();
    });

    it('a test result that no longer describes the form is dropped', async () => {
      let resolve!: (r: TestConnectionResult) => void;
      mocks.testInput.mockReturnValueOnce(new Promise<TestConnectionResult>((r) => { resolve = r; }));
      render({ ...SAVED, ssh: HOP });
      await act(async () => { button('Test connection')!.click(); });
      type('Name', 'Renamed');
      await act(async () => { resolve(OK); });
      await flush();
      expect(document.querySelector('[data-testid="test-step"]')).toBeNull();
    });

    it('two Trust clicks: only the latest test result shows', async () => {
      const unknown: TestConnectionResult = {
        ok: false, hostKey: { status: 'unknown', fingerprint: 'SHA256:abc' }, steps: [{ id: 'ssh', ok: false, ms: 9 }],
      };
      const pending: ((r: TestConnectionResult) => void)[] = [];
      mocks.testInput.mockResolvedValueOnce(unknown)
        .mockImplementation(() => new Promise<TestConnectionResult>((r) => { pending.push(r); }));
      render(ARGUS);
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      const trustButton = button('Trust host key')!;
      act(() => { trustButton.click(); trustButton.click(); });
      expect(pending).toHaveLength(2);
      await act(async () => { pending[1](OK); });
      await act(async () => { pending[0](unknown); });
      await flush();
      expect(document.querySelector('[data-testid="host-key"]')).toBeNull();
      expect(document.querySelectorAll('[data-testid="test-step"]')).toHaveLength(3);
    });

    it('Keep current key undoes Create a new key pair', async () => {
      const h = render(ARGUS);
      act(() => button('Create a new key pair')!.click());
      act(() => button('Keep current key')!.click());
      expect(document.body.textContent).not.toContain('The old key stops working.');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update.mock.calls[0][1].regenerateSshKey).toBeUndefined();
    });

    it('5 hop rows render with their labels', async () => {
      mocks.testInput.mockResolvedValueOnce({
        ok: true, serverVersion: '8.0.36',
        steps: [
          { id: 'ssh', ok: true, ms: 5 }, { id: 'sshAuth', ok: true, ms: 6 },
          { id: 'connect', ok: true, ms: 7 }, { id: 'login', ok: true, ms: 8 }, { id: 'query', ok: true, ms: 9 },
        ],
      } satisfies TestConnectionResult);
      render({ ...SAVED, ssh: HOP });
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      const steps = [...document.querySelectorAll('[data-testid="test-step"]')].map((s) => s.textContent);
      expect(steps).toHaveLength(5);
      expect(steps[0]).toContain('Reach the SSH bastion');
      expect(steps[1]).toContain('SSH key accepted');
    });

    it('a failed bastion hop shows its title', async () => {
      mocks.testInput.mockResolvedValueOnce({ ok: false, steps: [{ id: 'ssh', ok: false, ms: 5 }] } satisfies TestConnectionResult);
      render({ ...SAVED, ssh: HOP });
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t reach the SSH bastion');
    });
  });

  describe('editing a saved source', () => {
    it('shows the saved password as a placeholder and leaves it unchanged on save', async () => {
      const h = render(SAVED);
      expect(input('Password').placeholder).toBe('Saved in Keychain');
      expect(input('Name').value).toBe('Staging');
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update).toHaveBeenCalledTimes(1);
      expect(h.update.mock.calls[0][0]).toBe('ds1');
      expect(h.update.mock.calls[0][1].password).toBeUndefined();
    });

    it('Clear password sends an empty password', async () => {
      const h = render(SAVED);
      act(() => button('Clear password')!.click());
      await act(async () => { button('Save')!.click(); });
      await flush();
      expect(h.update.mock.calls[0][1].password).toBe('');
    });

    it('tests with the saved password by sending the id and no password', async () => {
      render(SAVED);
      await act(async () => { button('Test connection')!.click(); });
      await flush();
      const arg = mocks.testInput.mock.calls[0][0];
      expect(arg.id).toBe('ds1');
      expect(arg.password).toBeUndefined();
      expect(document.body.textContent).not.toContain('Enter the password to test');
    });

    it('asks for the password when the connection details changed', () => {
      render(SAVED);
      type('Host', 'db2.example.com');
      expect(document.body.textContent).toContain('Enter the password to test changed connection details.');
      type('Password', 'pw');
      expect(document.body.textContent).not.toContain('Enter the password to test');
    });

    it('runs the test on open when asked', async () => {
      act(() => root.render(<DataSourceSheet initial={SAVED} autoTest mcpServerEnabled create={vi.fn()} update={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />));
      await flush();
      expect(mocks.testInput).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Agent access', () => {
  const L1 = 'Claude sessions in Argus can use this data source through the Argus MCP server.';
  const L2 = 'This data source is read-only, so agents can only read.';
  const L4 = 'The Argus MCP server is off in Settings, so sessions can’t reach this data source yet.';
  const groupLabels = () => [...document.querySelectorAll('[role="group"]')].map((g) => g.getAttribute('aria-label'));
  const accessRadio = (label: string) =>
    [...document.querySelectorAll('[role="group"][aria-label="Agent access"] [role="radio"]')]
      .find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  const notes = () => document.querySelector('[data-testid="agent-access-note"]')?.textContent ?? '';

  it('Agent access sits between Read only and SSH tunnel', () => {
    render();
    const labels = groupLabels();
    expect(labels).toContain('Agent access');
    expect(labels.indexOf('Agent access')).toBeLessThan(labels.indexOf('SSH tunnel'));
    const access = document.querySelector('[role="group"][aria-label="Agent access"]')!;
    const readOnly = [...document.querySelectorAll('label')].find((x) => x.lastElementChild?.textContent === 'Read only')!;
    expect(readOnly.compareDocumentPosition(access) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...access.querySelectorAll('[role="radio"]')].map((r) => r.textContent?.trim())).toEqual(['Off', 'Read only', 'Read and write']);
  });

  it('the Agent access control saves the choice', async () => {
    const h = render();
    fillNew();
    act(() => accessRadio('Read and write').click());
    await act(async () => { button('Save')!.click(); });
    await flush();
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ agentAccess: 'readwrite' }));
  });

  it('an edit keeps the saved access when another field changes', async () => {
    const h = render({ ...SAVED, agentAccess: 'read' });
    type('Name', 'Renamed');
    await act(async () => { button('Save')!.click(); });
    await flush();
    expect(h.update).toHaveBeenCalledWith('ds1', expect.objectContaining({ name: 'Renamed', agentAccess: 'read' }));
  });

  it('with the MCP server off, Turn on beside the warning turns it on', () => {
    const onEnableMcp = vi.fn();
    act(() => root.render(
      <DataSourceSheet initial={{ ...SAVED, agentAccess: 'read' }} mcpServerEnabled={false} onEnableMcp={onEnableMcp}
        create={vi.fn()} update={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />,
    ));
    expect(notes()).toContain(L4);
    act(() => button('Turn on')!.click());
    expect(onEnableMcp).toHaveBeenCalledTimes(1);
  });

  it('shows no Turn on while the server is on, or without a handler', () => {
    render({ ...SAVED, agentAccess: 'read' });
    expect(button('Turn on')).toBeFalsy();
    render({ ...SAVED, agentAccess: 'read' }, false);
    expect(notes()).toContain(L4);
    expect(button('Turn on')).toBeFalsy();
  });

  it('notes follow the settings', () => {
    render();
    expect(notes()).toBe('');
    act(() => accessRadio('Read and write').click());
    expect(notes()).toContain(L1);
    expect(notes()).not.toContain(L2);
    toggle('Read only');
    expect(notes()).toContain(L2);
    act(() => accessRadio('Off').click());
    expect(notes()).toBe('');
  });

  it('warns when the MCP server is off in Settings', () => {
    render({ ...SAVED, agentAccess: 'read' }, false);
    const warn = [...document.querySelectorAll('[data-testid="agent-access-note"] > *')].find((n) => n.textContent === L4);
    expect(warn).toBeDefined();
  });
});

