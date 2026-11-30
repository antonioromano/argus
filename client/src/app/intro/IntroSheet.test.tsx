/* eslint-disable @typescript-eslint/no-explicit-any -- React act environment */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntroSheet } from './IntroSheet.js';
import type { IntroFlow } from './intro.js';

let c: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  c = document.createElement('div');
  document.body.appendChild(c);
  root = createRoot(c);
});
afterEach(() => { act(() => root.unmount()); c.remove(); });

function render(flow: IntroFlow, onDone = vi.fn()) {
  act(() => root.render(<IntroSheet flow={flow} version="0.24.0" config={{ defaultRunMode: 'persistent', defaultTerminalEngine: 'web' }} onDone={onDone} />));
  return onDone;
}
const button = (label: string) => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no "${label}" button`);
  return b as HTMLButtonElement;
};
const tab = (label: string) => [...document.querySelectorAll('[role="radio"]')].find((x) => x.textContent?.startsWith(label)) as HTMLButtonElement;

const chatBox = () => {
  const box = [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((b) => {
    const id = b.getAttribute('aria-labelledby');
    return id && document.getElementById(id)?.textContent?.includes('Open Claude sessions in Chat by default');
  });
  if (!box) throw new Error('no Chat by default checkbox');
  return box;
};
const title = () => document.body.textContent ?? '';
const next = (n = 1) => { for (let i = 0; i < n; i++) act(() => button('Next').click()); };

describe('IntroSheet — What’s new', () => {
  it('walks the five release slides, without the terminal step or beta opt-ins', () => {
    render('whatsNew');
    expect(title()).toContain('Chat view for Claude sessions');
    expect(document.querySelector('img[alt^="A Claude session in Focus"]')).toBeTruthy();
    expect(document.querySelector('[aria-label="Step 1 of 5"]')).toBeTruthy();
    expect(chatBox().getAttribute('aria-checked')).toBe('false');
    next();
    expect(title()).toContain('Session Inspector');
    expect(title()).toContain('⌘I');
    next();
    expect(title()).toContain('Your session’s pull requests');
    expect(title()).toContain('Mark ready');
    next();
    expect(title()).toContain('Find in Files, highlighted everywhere');
    next();
    expect(title()).toContain('An icon for every macOS style');
    for (const style of ['Default', 'Dark', 'Tinted', 'Clear']) expect(document.querySelector(`img[alt="Argus icon, ${style} style"]`)).toBeTruthy();
    expect(document.querySelector('[aria-label="Step 5 of 5"]')).toBeTruthy();
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    expect(title()).not.toContain('Pick your terminal');
    expect(() => button('Next')).toThrow();
  });

  it('Done and Skip both close it with nothing to apply', () => {
    const onDone = render('whatsNew');
    next(4);
    act(() => button('Done').click());
    expect(onDone).toHaveBeenCalledWith({});
    const onSkip = render('whatsNew');
    act(() => button('Skip').click());
    expect(onSkip).toHaveBeenCalledWith({});
  });
});

describe('IntroSheet — shortcut labels', () => {
  it('shows the shortcuts as the user has them bound', () => {
    act(() => root.render(
      <IntroSheet flow="whatsNew" version="0.30.0" config={null} keys={{ inspector: '⌘⇧I', findInFiles: '⌥⌘F' }} onDone={vi.fn()} />,
    ));
    next();
    expect(title()).toContain('⌘⇧I shows and hides it');
    expect(title()).not.toContain('⌘I shows');
    next(2);
    expect(title()).toContain('Press ⌥⌘F in the explorer');
  });
});

describe('IntroSheet — Chat by default', () => {
  it('Done with the box ticked turns on Chat by default', () => {
    const onDone = render('whatsNew');
    act(() => chatBox().click());
    next(4);
    act(() => button('Done').click());
    expect(onDone).toHaveBeenCalledWith({ defaultSessionView: 'chat' });
  });

  it('Skip with the box ticked turns it on too', () => {
    const onDone = render('whatsNew');
    act(() => chatBox().click());
    act(() => button('Skip').click());
    expect(onDone).toHaveBeenCalledWith({ defaultSessionView: 'chat' });
  });

  it('starts unticked and saves nothing when left alone', () => {
    const onDone = render('whatsNew');
    expect(chatBox().getAttribute('aria-checked')).toBe('false');
    expect(chatBox().getAttribute('aria-disabled')).toBeNull();
    act(() => button('Skip').click());
    expect(onDone).toHaveBeenCalledWith({});
  });
});

describe('IntroSheet — Welcome', () => {
  it('keeps the terminal step and saves the picked terminal as the default', () => {
    const onDone = render('welcome');
    expect(title()).toContain('Welcome to Argus');
    next();
    expect(title()).toContain('Pick your terminal');
    act(() => tab('Native').click());
    next();
    act(() => button('New session').click());
    expect(onDone).toHaveBeenCalledWith({ defaults: { runMode: 'direct', terminalEngine: 'web' }, openCreate: true });
  });

  it('does not change the default when the checkbox is cleared', () => {
    const onDone = render('welcome');
    next();
    act(() => (document.querySelector('[role="checkbox"]') as HTMLElement).click());
    next();
    act(() => button('New session').click());
    expect(onDone).toHaveBeenCalledWith({ defaults: undefined, openCreate: true });
  });

  it('ends on New session, which asks to open the create sheet', () => {
    const onDone = render('welcome');
    next(2);
    act(() => button('New session').click());
    expect(onDone).toHaveBeenCalledWith({ defaults: { runMode: 'persistent', terminalEngine: 'web' }, openCreate: true });
  });
});
