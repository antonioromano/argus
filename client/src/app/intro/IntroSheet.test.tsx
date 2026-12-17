/* eslint-disable @typescript-eslint/no-explicit-any -- React act environment */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntroSheet, MCP_OPT_IN_LABEL } from './IntroSheet.js';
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

const mcpBox = () => {
  const box = [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((b) => {
    const id = b.getAttribute('aria-labelledby');
    return id && document.getElementById(id)?.textContent?.includes(MCP_OPT_IN_LABEL);
  });
  if (!box) throw new Error('no MCP checkbox');
  return box;
};
const title = () => document.body.textContent ?? '';
const next = (n = 1) => { for (let i = 0; i < n; i++) act(() => button('Next').click()); };

describe('IntroSheet — What’s new', () => {
  it('walks the five database and MCP slides, without the terminal step', () => {
    render('whatsNew');
    expect(title()).toContain('Databases, next to your sessions');
    expect(title()).toContain('⌘⇧D switches between Sessions and Database');
    expect(title()).toContain('⌘I shows the data source’s details');
    expect(document.querySelector('[aria-label="Step 1 of 5"]')).toBeTruthy();
    next();
    expect(title()).toContain('A SQL console that shows what will run');
    expect(title()).toContain('DELIMITER');
    next();
    expect(title()).toContain('Edit rows, then Submit');
    expect(title()).toContain('Preview SQL');
    next();
    expect(title()).toContain('Manual transactions');
    expect(title()).toContain('Transaction open');
    next();
    expect(title()).toContain('Claude can use Argus too');
    expect(title()).toContain('db_query');
    expect(mcpBox().getAttribute('aria-checked')).toBe('false');
    expect(document.querySelector('[aria-label="Step 5 of 5"]')).toBeTruthy();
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
      <IntroSheet flow="whatsNew" version="0.38.2" config={null} keys={{ inspector: '⌘⇧I', database: '⌥⌘D' }} onDone={vi.fn()} />,
    ));
    expect(title()).toContain('⌥⌘D switches between Sessions and Database');
    expect(title()).toContain('⌘⇧I shows the data source’s details');
  });
});

describe('IntroSheet — Argus MCP opt-in', () => {
  it('Done with the box ticked turns the MCP server on', () => {
    const onDone = render('whatsNew');
    next(4);
    act(() => mcpBox().click());
    act(() => button('Done').click());
    expect(onDone).toHaveBeenCalledWith({ mcpServerEnabled: true });
  });

  it('Skip with the box ticked turns it on too', () => {
    const onDone = render('whatsNew');
    next(4);
    act(() => mcpBox().click());
    act(() => button('Skip').click());
    expect(onDone).toHaveBeenCalledWith({ mcpServerEnabled: true });
  });

  it('shows no checkbox when the server is already on', () => {
    const onDone = vi.fn();
    act(() => root.render(
      <IntroSheet flow="whatsNew" version="0.38.2" config={{ defaultRunMode: 'persistent', defaultTerminalEngine: 'web', mcpServerEnabled: true }} onDone={onDone} />,
    ));
    next(4);
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    expect(title()).toContain('The Argus MCP server is on');
    act(() => button('Done').click());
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
