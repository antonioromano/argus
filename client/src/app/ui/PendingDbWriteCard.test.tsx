import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingDbWriteView } from '@argus/shared';
import { PendingDbWriteCard } from './PendingDbWriteCard.js';
import { START_DELAY_MS } from './useArming.js';

const toast = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('../../errors/toastError.js', () => ({ toastError: toast.toastError }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const base: PendingDbWriteView = {
  id: 'w-1', dataSourceName: 'Prod DB', target: 'app (db.example.com/app)',
  statement: 'DELETE FROM orders\nWHERE id = 1', requestedBy: 'worker', receivedAt: 0,
};

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; vi.useFakeTimers(); toast.toastError.mockReset();
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

async function render(view: Partial<PendingDbWriteView> = {}, h: { onApprove?: Mock; onDeny?: Mock; index?: number } = {}) {
  const onApprove = h.onApprove ?? vi.fn(async () => ({ ok: true }));
  const onDeny = h.onDeny ?? vi.fn(async () => {});
  await act(async () => { root.render(<PendingDbWriteCard view={{ ...base, ...view }} index={h.index ?? 0} onApprove={onApprove} onDeny={onDeny} />); });
  return { onApprove, onDeny };
}
const q = (sel: string) => container.querySelector(sel) as HTMLElement;
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const arm = async () => { await act(async () => { vi.advanceTimersByTime(START_DELAY_MS); }); };

describe('PendingDbWriteCard', () => {
  it('shows requester, target and the full statement', async () => {
    const long = `UPDATE t SET v = '${'x'.repeat(20_000)}' WHERE id = 7`;
    await render({ statement: long });
    expect(container.textContent).toContain('Database write');
    expect(q('.argus-db-prod').textContent).toBe('PROD');
    expect(container.textContent).toContain('worker wants to run this on app (db.example.com/app)');
    // Every character, nothing cut: approving a shortened statement would hide what runs.
    expect(q('[data-testid="dbwrite-statement"]').textContent).toBe(long);
  });

  it('renders the statement as text, never markup', async () => {
    await render({ statement: '<img src=x onerror=alert(1)>' });
    expect(q('[data-testid="dbwrite-statement"]').textContent).toBe('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
  });

  it('Run is disabled for the delay, then calls onApprove(id)', async () => {
    const { onApprove } = await render();
    expect(button('Run').disabled).toBe(true);
    await act(async () => { button('Run').click(); });
    expect(onApprove).not.toHaveBeenCalled();
    await arm();
    expect(button('Run').disabled).toBe(false);
    expect(document.activeElement).not.toBe(button('Run'));
    await act(async () => { button('Run').click(); });
    expect(onApprove).toHaveBeenCalledWith('w-1');
  });

  it('Run re-arms when the card moves and when the window regains focus', async () => {
    const h = { onApprove: vi.fn(async () => ({ ok: true })), onDeny: vi.fn(), index: 0 };
    await render({}, h);
    await arm();
    await render({}, { ...h, index: 1 });
    expect(button('Run').disabled).toBe(true);
    await arm();
    expect(button('Run').disabled).toBe(false);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(button('Run').disabled).toBe(true);
    await arm();
    expect(button('Run').disabled).toBe(false);
  });

  it('Deny calls onDeny(id) at once', async () => {
    const { onDeny } = await render();
    await act(async () => { button('Deny').click(); });
    expect(onDeny).toHaveBeenCalledWith('w-1');
  });

  it('a long statement scrolls inside the card', async () => {
    await render({ statement: Array.from({ length: 400 }, (_, i) => `INSERT INTO t VALUES (${i});`).join('\n') });
    const block = q('[data-testid="dbwrite-statement"]');
    expect(block.style.overflowY).toBe('auto');
    expect(block.style.maxHeight).not.toBe('');
    expect(block.style.whiteSpace).toBe('pre-wrap');
    expect(block.className).toContain('mono');
    expect(q('[data-testid="dbwrite-card"]').style.maxHeight).not.toBe('');
  });

  it('a failed approve toasts the error', async () => {
    const onApprove = vi.fn(async () => ({ ok: false, error: 'Nobody approved this statement in time.' }));
    await render({}, { onApprove });
    await arm();
    await act(async () => { button('Run').click(); });
    expect(toast.toastError).toHaveBeenCalledTimes(1);
    const [err] = toast.toastError.mock.calls[0];
    expect((err as Error).message).toBe('Nobody approved this statement in time.');
  });
});
