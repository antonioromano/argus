import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useConsoleText } from './useConsoleText.js';
import { ApiError } from '../../services/api.js';

const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), claim: vi.fn() }));
vi.mock('../../services/api.js', async () => {
  const real = await vi.importActual<typeof import('../../services/api.js')>('../../services/api.js');
  return { ApiError: real.ApiError, api: { getDbConsole: mocks.get, saveDbConsole: mocks.save, claimDbConsole: mocks.claim } };
});
vi.mock('../../errors/toastError.js', () => ({ toastError: vi.fn() }));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const box = {} as { cur: ReturnType<typeof useConsoleText> };
/** Every `loading` value a render committed. */
const loadingSeen: boolean[] = [];
function Probe({ owner }: { owner?: string | null }) {
  const v = useConsoleText('t1', 'w1', owner);
  useEffect(() => { box.cur = v; loadingSeen.push(v.loading); });
  return null;
}

let container: HTMLDivElement; let root: Root;
const flush = async () => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); }); };
function render(owner?: string | null) {
  act(() => root.render(createElement(Probe, { owner })));
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.get.mockReset().mockResolvedValue({ text: 'SELECT 1;', owner: 'w1' });
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.claim.mockReset().mockResolvedValue(undefined);
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

describe('useConsoleText', () => {
  it('loads the saved text', async () => {
    render('w1');
    expect(box.cur.loading).toBe(true);
    await flush();
    expect(mocks.get).toHaveBeenCalledWith('t1');
    expect(box.cur).toMatchObject({ loading: false, text: 'SELECT 1;', ownedElsewhere: false, tooLong: false });
  });

  it('debounces saves: two edits make one PUT with the last text', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 2'));
    act(() => { vi.advanceTimersByTime(200); });
    act(() => box.cur.setText('SELECT 3'));
    expect(box.cur.text).toBe('SELECT 3');
    act(() => { vi.advanceTimersByTime(499); });
    expect(mocks.save).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    await flush();
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith('t1', 'w1', 'SELECT 3');
  });

  it('flushes a pending save on unmount', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 9'));
    act(() => root.unmount());
    await flush();
    expect(mocks.save).toHaveBeenCalledWith('t1', 'w1', 'SELECT 9');
    act(() => { root = createRoot(container); });
  });

  it('flushes a pending save when the window loses focus', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 8'));
    act(() => { window.dispatchEvent(new Event('blur')); });
    await flush();
    expect(mocks.save).toHaveBeenCalledWith('t1', 'w1', 'SELECT 8');
  });

  it('flush() saves at once and nothing is left for the timer', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 7'));
    await act(async () => { await box.cur.flush(); });
    expect(mocks.save).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it('a 409 sets ownedElsewhere', async () => {
    mocks.save.mockRejectedValue(new ApiError(409, 'This console is open in another window.'));
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 2'));
    act(() => { vi.advanceTimersByTime(500); });
    await flush();
    expect(box.cur.ownedElsewhere).toBe(true);
  });

  it('a 413 sets tooLong', async () => {
    mocks.save.mockRejectedValue(new ApiError(413, 'This console is too long to save (256 KB at most).'));
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 2'));
    act(() => { vi.advanceTimersByTime(500); });
    await flush();
    expect(box.cur.tooLong).toBe(true);
    expect(box.cur.ownedElsewhere).toBe(false);
  });

  it('text over the server cap is not sent, and says it is too long', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('x'.repeat(262145)));
    act(() => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(box.cur.tooLong).toBe(true);
    act(() => box.cur.setText('SELECT 1'));
    expect(box.cur.tooLong).toBe(false);
  });

  it('the cap counts UTF-8 bytes: 3-byte characters past 256 KB are not sent', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('€'.repeat(90000)));
    act(() => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(box.cur.tooLong).toBe(true);
  });

  it('an owner that changes to another window is ownedElsewhere; claim takes it back and reloads', async () => {
    render('w1');
    await flush();
    render('w2');
    expect(box.cur.ownedElsewhere).toBe(true);
    mocks.get.mockResolvedValue({ text: 'SELECT from w2', owner: 'w1' });
    await act(async () => { await box.cur.claim(); });
    await flush();
    expect(mocks.claim).toHaveBeenCalledWith('t1', 'w1');
    expect(box.cur.ownedElsewhere).toBe(false);
    expect(box.cur.text).toBe('SELECT from w2');
  });

  it('edits a takeover rejected are re-sent on Show here, and win', async () => {
    render('w1');
    await flush();
    mocks.save.mockRejectedValueOnce(new ApiError(409, 'This console is open in another window.'));
    act(() => box.cur.setText('SELECT mine'));
    render('w2'); // another window took it mid-typing: the flush comes back 409
    await flush();
    expect(mocks.save).toHaveBeenCalledWith('t1', 'w1', 'SELECT mine');
    expect(box.cur.ownedElsewhere).toBe(true);
    mocks.get.mockClear();
    mocks.get.mockResolvedValue({ text: 'SELECT theirs', owner: 'w1' });
    await act(async () => { await box.cur.claim(); });
    await flush();
    expect(mocks.claim).toHaveBeenCalledWith('t1', 'w1');
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save).toHaveBeenLastCalledWith('t1', 'w1', 'SELECT mine');
    expect(box.cur.text).toBe('SELECT mine');
    expect(box.cur).toMatchObject({ ownedElsewhere: false, loading: false });
  });

  it('sends a pending save with keepalive when the page goes away', async () => {
    render('w1');
    await flush();
    act(() => box.cur.setText('SELECT 6'));
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(mocks.save).toHaveBeenCalledWith('t1', 'w1', 'SELECT 6', { keepalive: true });
    act(() => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it('a claim of a loaded console with nothing pending neither reloads nor shows Loading (keeps Monaco)', async () => {
    render(undefined);
    await flush();
    expect(box.cur.loading).toBe(false);
    mocks.get.mockClear();
    loadingSeen.length = 0;
    await act(async () => { await box.cur.claim(); });
    await flush();
    expect(mocks.claim).toHaveBeenCalledWith('t1', 'w1');
    expect(mocks.get).not.toHaveBeenCalled();
    expect(loadingSeen).not.toContain(true);
    expect(box.cur.text).toBe('SELECT 1;');
  });

  it('a claim that fails leaves a loaded console as it was', async () => {
    render(undefined);
    await flush();
    loadingSeen.length = 0;
    mocks.claim.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await box.cur.claim(); });
    expect(loadingSeen).not.toContain(true);
    expect(box.cur.loading).toBe(false);
  });

  it('no owner (a new console) is not owned elsewhere', async () => {
    render(undefined);
    await flush();
    expect(box.cur.ownedElsewhere).toBe(false);
  });
});
