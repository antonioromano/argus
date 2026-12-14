import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, TestConnectionResult } from '@argus/shared';
import { ApiError } from '../../services/api.js';
import { DataSourceSheet } from './DataSourceSheet.js';

const mocks = vi.hoisted(() => ({ testInput: vi.fn(), toastError: vi.fn() }));
vi.mock('../../services/api.js', async (orig) => ({
  ...(await orig<typeof import('../../services/api.js')>()),
  api: { testDataSourceInput: mocks.testInput },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));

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
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };

function render(initial?: DataSourceView) {
  const h = {
    create: vi.fn(async (input) => ({ ...SAVED, ...input, id: 'new1' })),
    update: vi.fn(async (id, input) => ({ ...SAVED, ...input, id })),
    onClose: vi.fn(), onSaved: vi.fn(),
  };
  act(() => root.render(<DataSourceSheet initial={initial} {...h} />));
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
      color: 'none', readOnly: false, options: { tls: 'off' }, password: 'pw',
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
      act(() => root.render(<DataSourceSheet initial={SAVED} autoTest create={vi.fn()} update={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />));
      await flush();
      expect(mocks.testInput).toHaveBeenCalledTimes(1);
    });
  });
});
