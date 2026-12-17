import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { GridEditBar } from './GridEditBar.js';
import { PreviewSqlSheet } from './PreviewSqlSheet.js';
import { EditRefusedError } from './useGridEdits.js';

const mocks = vi.hoisted(() => ({ pushToast: vi.fn(), toastError: vi.fn() }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.pushToast.mockReset();
  mocks.toastError.mockReset();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);
const handlers = () => ({ onSubmit: vi.fn(), onRevert: vi.fn(), onPreview: vi.fn() });

describe('GridEditBar', () => {
  it('counts the changes and runs Submit, Revert and Preview SQL…', () => {
    const h = handlers();
    act(() => root.render(<GridEditBar count={2} submitting={false} failure={null} {...h} />));
    const count = container.querySelector('[data-testid="db-edit-count"]')!;
    expect(count.textContent).toBe('2 changes');
    expect(count.getAttribute('data-muted')).toBeNull();
    act(() => button('Submit')!.click());
    act(() => button('Revert')!.click());
    act(() => button('Preview SQL…')!.click());
    expect(h.onSubmit).toHaveBeenCalledTimes(1);
    expect(h.onRevert).toHaveBeenCalledTimes(1);
    expect(h.onPreview).toHaveBeenCalledTimes(1);
  });

  it('at 0 the count is muted and every action is off', () => {
    act(() => root.render(<GridEditBar count={0} submitting={false} failure={null} {...handlers()} />));
    const count = container.querySelector('[data-testid="db-edit-count"]')!;
    expect(count.textContent).toBe('0 changes');
    expect(count.getAttribute('data-muted')).toBe('true');
    expect(button('Submit')!.disabled).toBe(true);
    expect(button('Revert')!.disabled).toBe(true);
    expect(button('Preview SQL…')!.disabled).toBe(true);
  });

  it('an open transaction shows the line; a notice or a failure takes its place', () => {
    const line = 'Changes go into the open transaction.';
    act(() => root.render(<GridEditBar count={1} submitting={false} failure={null} inTransaction {...handlers()} />));
    expect(container.textContent).toContain(line);
    act(() => root.render(<GridEditBar count={1} submitting={false} failure={null} notice="Saved. Not reloaded." inTransaction {...handlers()} />));
    expect(container.textContent).not.toContain(line);
    expect(container.textContent).toContain('Saved. Not reloaded.');
    act(() => root.render(<GridEditBar count={1} submitting={false} failure="Row 1: Bad. Nothing was saved." inTransaction {...handlers()} />));
    expect(container.textContent).not.toContain(line);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Row 1: Bad. Nothing was saved.');
    act(() => root.render(<GridEditBar count={1} submitting={false} failure={null} {...handlers()} />));
    expect(container.textContent).not.toContain(line);
  });

  it('one change is singular', () => {
    act(() => root.render(<GridEditBar count={1} submitting={false} failure={null} {...handlers()} />));
    expect(container.querySelector('[data-testid="db-edit-count"]')!.textContent).toBe('1 change');
  });

  it('Submit and Revert are off while a submit runs', () => {
    act(() => root.render(<GridEditBar count={3} submitting failure={null} {...handlers()} />));
    expect(button('Submit')!.disabled).toBe(true);
    expect(button('Revert')!.disabled).toBe(true);
  });

  it('shows a notice as a status when there is no failure', () => {
    act(() => root.render(<GridEditBar count={0} submitting={false} failure={null} notice="Saved. Other results have unsaved changes, so this result wasn’t reloaded." {...handlers()} />));
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Saved. Other results have unsaved changes, so this result wasn’t reloaded.');
  });

  it('shows the failure as an alert', () => {
    act(() => root.render(<GridEditBar count={1} submitting={false} failure="Row 3: Boom. Nothing was saved." {...handlers()} />));
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe('Row 3: Boom. Nothing was saved.');
  });
});

describe('PreviewSqlSheet', () => {
  it('lists the statements read-only, copies them and submits', async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    act(() => root.render(<PreviewSqlSheet isOpen statements={['UPDATE a', 'DELETE b']} loading={false} error={null} onClose={onClose} onSubmit={onSubmit} />));
    const code = document.querySelector('[data-testid="db-preview-sql"]')!;
    expect(code.textContent).toBe('UPDATE a;\n\nDELETE b;');
    expect(document.querySelector('textarea')).toBeNull();
    await act(async () => { button('Copy')!.click(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith('UPDATE a;\n\nDELETE b;');
    act(() => button('Submit')!.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('a refused preview says why, with no Submit', () => {
    act(() => root.render(<PreviewSqlSheet isOpen statements={null} loading={false} error={new EditRefusedError('Rows 1 and 2 have the same primary key, so they can’t both be changed.')} onClose={vi.fn()} onSubmit={vi.fn()} />));
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('Rows 1 and 2 have the same primary key');
    expect(button('Submit')!.disabled).toBe(true);
  });

  it('says it is loading, then shows an error inline with no Submit', () => {
    act(() => root.render(<PreviewSqlSheet isOpen statements={null} loading error={null} onClose={vi.fn()} onSubmit={vi.fn()} />));
    expect(document.body.textContent).toContain('Building the SQL');
    act(() => root.render(<PreviewSqlSheet isOpen statements={null} loading={false} error={new Error('nope')} onClose={vi.fn()} onSubmit={vi.fn()} />));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(button('Submit')!.disabled).toBe(true);
  });
});
