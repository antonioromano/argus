import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mocks = vi.hoisted(() => ({ claimIntro: vi.fn() }));
vi.mock('../../services/api.js', () => ({ api: { claimIntro: mocks.claimIntro } }));

import { useIntroAutoShow } from './useIntroAutoShow.js';
import type { IntroFlow } from './intro.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

type Overlay = { kind: 'intro'; flow: IntroFlow } | { kind: 'other' } | null;
const box = {} as { overlay: Overlay; setOverlay: (o: Overlay) => void; setPending: (p: IntroFlow | null) => void; setBlocked: (b: boolean) => void };

function Host({ initialPending = 'whatsNew' as IntroFlow | null }) {
  const [pending, setPending] = useState<IntroFlow | null>(initialPending);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [blocked, setBlocked] = useState(false);
  Object.assign(box, { overlay, setOverlay, setPending, setBlocked });
  useIntroAutoShow({
    pending, windowId: 'w2', overlayOpen: !!overlay, introOpen: overlay?.kind === 'intro', blocked,
    open: (flow) => setOverlay({ kind: 'intro', flow }),
    close: () => setOverlay(null),
  });
  return null;
}

let container: HTMLDivElement; let root: Root; let focused: boolean;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  focused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  mocks.claimIntro.mockReset().mockResolvedValue(true);
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (pending: IntroFlow | null = 'whatsNew') => { await act(async () => { root.render(<Host initialPending={pending} />); }); await flush(); };

describe('useIntroAutoShow', () => {
  it('opens in the focused window once it wins the claim', async () => {
    await mount();
    expect(mocks.claimIntro).toHaveBeenCalledWith('w2');
    expect(box.overlay).toEqual({ kind: 'intro', flow: 'whatsNew' });
  });

  it('stays quiet when another window already holds it', async () => {
    mocks.claimIntro.mockResolvedValue(false);
    await mount();
    expect(box.overlay).toBeNull();
  });

  it('a window in the background waits, then opens when the user switches to it', async () => {
    focused = false;
    await mount();
    expect(mocks.claimIntro).not.toHaveBeenCalled();
    expect(box.overlay).toBeNull();
    focused = true;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(box.overlay).toEqual({ kind: 'intro', flow: 'whatsNew' });
  });

  it('closes its copy once another window finishes the intro', async () => {
    await mount();
    expect(box.overlay?.kind).toBe('intro');
    act(() => box.setPending(null));
    expect(box.overlay).toBeNull();
  });

  it('leaves alone a sheet the user opened from the Help menu', async () => {
    await mount(null);
    act(() => box.setOverlay({ kind: 'intro', flow: 'whatsNew' }));
    act(() => box.setPending(null));
    expect(box.overlay).toEqual({ kind: 'intro', flow: 'whatsNew' });
  });

  it('opens once per launch: closing it does not bring it back', async () => {
    await mount();
    act(() => box.setOverlay(null));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(box.overlay).toBeNull();
    expect(mocks.claimIntro).toHaveBeenCalledTimes(1);
  });

  it('never opens once the update check gave up', async () => {
    focused = false;
    await mount();
    act(() => box.setBlocked(true));
    focused = true;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(mocks.claimIntro).not.toHaveBeenCalled();
    expect(box.overlay).toBeNull();
  });
});
