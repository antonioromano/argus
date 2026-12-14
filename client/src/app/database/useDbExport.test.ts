import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbExportRequest, DbExportStatus } from '@argus/shared';
import { useDbExport, exportDoneMessage } from './useDbExport.js';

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

const box = {} as { cur: ReturnType<typeof useDbExport> };
function Probe({ keyObj, paused }: { keyObj?: object; paused?: boolean }) {
  const v = useDbExport(ds, { key: keyObj, paused });
  useEffect(() => { box.cur = v; });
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

  it('stops polling on unmount', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ rows: 1 }));
    render();
    await act(async () => { await box.cur.start(req); });
    act(() => root.unmount());
    await tick(3000);
    expect(mocks.get).not.toHaveBeenCalled();
    act(() => { root = createRoot(container); });
  });

  it('does not poll while paused, and resumes when shown again', async () => {
    mocks.start.mockResolvedValue(status());
    mocks.get.mockResolvedValue(status({ rows: 3 }));
    render({ paused: false });
    await act(async () => { await box.cur.start(req); });
    render({ paused: true });
    await tick(3000);
    expect(mocks.get).not.toHaveBeenCalled();
    render({ paused: false });
    await tick(500);
    expect(mocks.get).toHaveBeenCalled();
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
    await act(async () => { await box.cur.cancel(); });
    expect(mocks.cancel).toHaveBeenCalledWith('e1');
    expect(box.cur.active).toBeNull();
    await tick(2000);
    expect(mocks.get).not.toHaveBeenCalled();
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
