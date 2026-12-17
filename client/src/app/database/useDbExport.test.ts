import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbExportRequest, DbExportStatus } from '@argus/shared';
import { useDbExport, exportDoneMessage, rowsTooLarge, EXPORT_BODY_MAX_BYTES } from './useDbExport.js';
import { dbExports } from './exportTracker.js';

const mocks = vi.hoisted(() => ({
  start: vi.fn(), get: vi.fn(), cancel: vi.fn(), reveal: vi.fn(), toastError: vi.fn(), pushToast: vi.fn(),
}));
vi.mock('../../services/api.js', async () => {
  const real = await vi.importActual<typeof import('../../services/api.js')>('../../services/api.js');
  return {
    ApiError: real.ApiError,
    DbExportConfirmError: real.DbExportConfirmError,
    api: { startDbExport: mocks.start, getDbExport: mocks.get, cancelDbExport: mocks.cancel, revealDbExport: mocks.reveal },
  };
});
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));
vi.mock('../../utils/windowId.js', () => ({ myWindowId: 'w7' }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const ds = { id: 'ds1', name: 'Staging', color: 'none' } as DataSourceView;
const req: DbExportRequest = {
  scope: 'whole', name: 'links', source: { tabId: 't1', runId: 'r1', index: 0 },
  options: { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true },
};
const status = (over: Partial<DbExportStatus> = {}): DbExportStatus => ({ id: 'e1', state: 'running', rows: 0, fileName: 'links.csv', ...over });

const box = {} as { cur: ReturnType<typeof useDbExport>; renders: number };
function Probe({ keyObj, paused }: { keyObj?: object; paused?: boolean }) {
  const v = useDbExport(ds, { key: keyObj, paused });
  useEffect(() => { box.cur = v; box.renders = (box.renders ?? 0) + 1; });
  return null;
}

let container: HTMLDivElement; let root: Root;
const flush = async () => { await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); }); };
const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
function render(props: { keyObj?: object; paused?: boolean } = {}) {
  act(() => root.render(createElement(Probe, props)));
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  for (const m of Object.values(mocks)) m.mockReset();
  dbExports.stop();
  box.renders = 0;
  mocks.cancel.mockResolvedValue(undefined);
  mocks.reveal.mockResolvedValue(undefined);
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

describe('useDbExport', () => {
  it('starts with the window id, polls every 500 ms until done, then toasts with Reveal in Finder', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValueOnce(status({ rows: 500 })).mockResolvedValueOnce(status({ state: 'done', rows: 12345 }));
    render();
    await act(async () => { await box.cur.start(req); });
    expect(mocks.start).toHaveBeenCalledWith('ds1', { ...req, windowId: 'w7' });
    expect(box.cur.active).toMatchObject({ id: 'e1', state: 'running' });

    await tick(499);
    expect(mocks.get).not.toHaveBeenCalled();
    await tick(1);
    expect(mocks.get).toHaveBeenCalledWith('e1');
    expect(box.cur.active?.rows).toBe(500);
    await tick(500);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(box.cur.active).toBeNull();
    expect(mocks.pushToast).toHaveBeenCalledTimes(1);
    const [msg, tone, opts] = mocks.pushToast.mock.calls[0]!;
    expect(msg).toBe('Exported 12,345 rows to links.csv');
    expect(tone).toBe('ok');
    expect(opts.action.label).toBe('Reveal in Finder');
    await act(async () => { await opts.action.run(); });
    expect(mocks.reveal).toHaveBeenCalledWith('e1');

    await tick(2000);
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('keeps following after the panel unmounts (tab closed): the done toast still comes', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValueOnce(status({ rows: 1 })).mockResolvedValue(status({ state: 'done', rows: 9 }));
    render();
    await act(async () => { await box.cur.start(req); });
    act(() => root.unmount());
    await tick(500);
    await tick(500);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.pushToast).toHaveBeenCalledWith('Exported 9 rows to links.csv', 'ok', expect.anything());
    await tick(2000);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    act(() => { root = createRoot(container); });
  });

  it('polling stops when the window unloads', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ rows: 1 }));
    render();
    await act(async () => { await box.cur.start(req); });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await tick(3000);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(box.cur.active).toBeNull();
  });

  it('a hidden (paused) panel is not re-rendered by progress, and catches up when shown', async () => {
    mocks.start.mockResolvedValue(status());
    let rows = 0;
    mocks.get.mockImplementation(() => Promise.resolve(status({ rows: ++rows })));
    render({ paused: false });
    await act(async () => { await box.cur.start(req); });
    render({ paused: true });
    const before = box.renders;
    await tick(500);
    await tick(500);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(box.renders).toBe(before);
    render({ paused: false });
    expect(box.cur.active?.rows).toBe(2);
  });

  it('one export at a time: a second start while the save dialog is open does nothing', async () => {
    let resolve!: (v: unknown) => void;
    mocks.start.mockReturnValue(new Promise((r) => { resolve = r; }));
    render();
    let first!: Promise<void>;
    act(() => { first = box.cur.start(req); });
    expect(box.cur.exporting).toBe(true);
    await act(async () => { await box.cur.start(req); });
    expect(mocks.start).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(status()); await first; });
    expect(box.cur.exporting).toBe(true);
    await act(async () => { await box.cur.start(req); });
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('a dismissed dialog frees the panel for another export', async () => {
    mocks.start.mockResolvedValue({ canceled: true });
    render();
    await act(async () => { await box.cur.start(req); });
    expect(box.cur.exporting).toBe(false);
    await act(async () => { await box.cur.start(req); });
    expect(mocks.start).toHaveBeenCalledTimes(2);
  });

  it('an export id the server no longer knows is dropped silently', async () => {
    const { ApiError } = await import('../../services/api.js');
    mocks.start.mockResolvedValue(status());
    mocks.get.mockRejectedValue(new ApiError(404, 'Export not found.'));
    render();
    await act(async () => { await box.cur.start(req); });
    await tick(500);
    expect(box.cur.active).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it('a remount with the same key picks the running export up again', async () => {
    const key = {};
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ rows: 7 }));
    render({ keyObj: key });
    await act(async () => { await box.cur.start(req); });
    act(() => root.unmount());
    act(() => { root = createRoot(container); });
    render({ keyObj: key });
    expect(box.cur.active).toMatchObject({ id: 'e1', state: 'running' });
    await tick(500);
    expect(mocks.get).toHaveBeenCalledWith('e1');
    expect(box.cur.active?.rows).toBe(7);
  });

  it('Cancel calls cancelDbExport and shows no toast', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ rows: 3 }));
    render();
    await act(async () => { await box.cur.start(req); });
    mocks.get.mockResolvedValue(status({ state: 'cancelled', rows: 3 }));
    await act(async () => { await box.cur.cancel(); });
    expect(mocks.cancel).toHaveBeenCalledWith('e1');
    expect(box.cur.active).toBeNull();
    await tick(2000);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('Cancel of an export that already finished (404, or done) shows its result', async () => {
    const { ApiError } = await import('../../services/api.js');
    mocks.start.mockResolvedValue(status());
    mocks.cancel.mockRejectedValue(new ApiError(404, 'Export not found.'));
    mocks.get.mockResolvedValue(status({ state: 'done', rows: 4 }));
    render();
    await act(async () => { await box.cur.start(req); });
    await act(async () => { await box.cur.cancel(); });
    expect(box.cur.active).toBeNull();
    expect(mocks.pushToast).toHaveBeenCalledWith('Exported 4 rows to links.csv', 'ok', expect.anything());
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('Cancel of an export the server no longer knows ends silently', async () => {
    const { ApiError } = await import('../../services/api.js');
    mocks.start.mockResolvedValue(status());
    mocks.cancel.mockRejectedValue(new ApiError(404, 'Export not found.'));
    mocks.get.mockRejectedValue(new ApiError(404, 'Export not found.'));
    render();
    await act(async () => { await box.cur.start(req); });
    await act(async () => { await box.cur.cancel(); });
    expect(box.cur.active).toBeNull();
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('a cancelled status ends quietly', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ state: 'cancelled' }));
    render();
    await act(async () => { await box.cur.start(req); });
    await tick(500);
    expect(box.cur.active).toBeNull();
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('a failed export goes through toastError', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ state: 'error', error: 'Disk full' }));
    render();
    await act(async () => { await box.cur.start(req); });
    await tick(500);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect((mocks.toastError.mock.calls[0]![0] as Error).message).toBe('Disk full');
    expect(mocks.toastError.mock.calls[0]![1]).toBe('Couldn’t export');
    expect(box.cur.active).toBeNull();
  });

  it('{ canceled: true } (the save dialog dismissed) does nothing', async () => {
    mocks.start.mockResolvedValue({ canceled: true });
    render();
    await act(async () => { await box.cur.start(req); });
    expect(box.cur.active).toBeNull();
    await tick(2000);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('a 409 confirm is surfaced as needsConfirm, not as an error', async () => {
    const { DbExportConfirmError } = await import('../../services/api.js');
    mocks.start.mockRejectedValue(new DbExportConfirmError('Confirm the export first.'));
    render();
    await act(async () => { await box.cur.start(req); });
    expect(box.cur.needsConfirm).toEqual(req);
    expect(mocks.toastError).not.toHaveBeenCalled();
    act(() => box.cur.dismissConfirm());
    expect(box.cur.needsConfirm).toBeNull();
  });

  it('an out-of-date result says to run it again', async () => {
    const { ApiError } = await import('../../services/api.js');
    mocks.start.mockRejectedValue(new ApiError(409, 'This result is out of date. Run it again.'));
    render();
    await act(async () => { await box.cur.start(req); });
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect((mocks.toastError.mock.calls[0]![0] as Error).message).toBe('This result is out of date. Run it again.');
    expect(box.cur.active).toBeNull();
  });

  it('a done export that already finished at start toasts at once', async () => {
    mocks.start.mockResolvedValue(status({ state: 'done', rows: 2 }));
    render();
    await act(async () => { await box.cur.start(req); });
    expect(mocks.pushToast).toHaveBeenCalledWith('Exported 2 rows to links.csv', 'ok', expect.anything());
    expect(box.cur.active).toBeNull();
  });
});

describe('exportDoneMessage', () => {
  it('counts rows, cut values and the XLSX warning; any notice makes it a warning', () => {
    expect(exportDoneMessage(status({ state: 'done', rows: 1 }))).toEqual({ text: 'Exported 1 row to links.csv', tone: 'ok' });
    expect(exportDoneMessage(status({ state: 'done', rows: 12345, truncatedCells: 3 }))).toEqual({
      text: 'Exported 12,345 rows to links.csv. 3 values were written cut at 64 KB.', tone: 'warn',
    });
    expect(exportDoneMessage(status({ state: 'done', rows: 5, truncatedCells: 1, warning: '2 values were changed to fit Excel.' }))).toEqual({
      text: 'Exported 5 rows to links.csv. 1 value was written cut at 64 KB. 2 values were changed to fit Excel.', tone: 'warn',
    });
  });
});

describe('rowsTooLarge', () => {
  it('counts the selected columns’ bytes as JSON, with escapes and UTF-8', () => {
    expect(rowsTooLarge([['a'.repeat(100)]], [0], 1000)).toBe(false);
    expect(rowsTooLarge([['a'.repeat(1000)]], [0], 1000)).toBe(true);
    expect(rowsTooLarge([['é'.repeat(480)]], [0], 1000)).toBe(true); // 480 characters, 960 bytes: past the margin
    expect(rowsTooLarge([['x'.repeat(1000), 'y']], [1], 1000)).toBe(false); // unselected column
    expect(rowsTooLarge([[{ kind: 'text', preview: 'p'.repeat(2000), bytes: 70000, truncated: true }]], [0], 1000)).toBe(true);
  });

  it('defaults to the route’s 32 MB limit', () => {
    expect(EXPORT_BODY_MAX_BYTES).toBe(32 * 1024 * 1024);
    const row = ['v'.repeat(65536)];
    expect(rowsTooLarge(Array.from({ length: 400 }, () => row), [0])).toBe(false);
    expect(rowsTooLarge(Array.from({ length: 600 }, () => row), [0])).toBe(true);
  });
});
