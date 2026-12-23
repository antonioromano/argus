import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionStatus } from '@argus/shared';
import { ChatComposer } from './ChatComposer.js';
import { pruneChatDrafts } from './chatDrafts.js';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let container: HTMLDivElement;
let root: Root;

interface Props {
  sessionId?: string;
  status?: SessionStatus;
  permissionMode?: string;
  model?: string;
  modelSet?: string;
  onUploadImage?: (file: File) => Promise<string>;
  onUploadFile?: (file: File) => Promise<string>;
  onSetMode?: (mode: string) => Promise<boolean>;
  onStop?: () => void;
  suggestion?: string;
  commands?: { name: string; description?: string }[];
}

function render(props: Props = {}) {
  const onSubmit = vi.fn();
  act(() =>
    root.render(
      <ChatComposer
        sessionId={props.sessionId ?? 's1'}
        status={props.status ?? 'idle'}
        onSubmit={onSubmit}
        permissionMode={props.permissionMode}
        model={props.model}
        modelSet={props.modelSet}
        onUploadImage={props.onUploadImage}
        onUploadFile={props.onUploadFile}
        onSetMode={props.onSetMode}
        onStop={props.onStop}
        suggestion={props.suggestion}
        commands={props.commands}
      />,
    ),
  );
  return onSubmit;
}

const button = (text: string) =>
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement | undefined;
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll('[role="menuitem"]')).find((b) => b.textContent?.startsWith(text)) as HTMLButtonElement | undefined;

function pick(name: string, path: string, type = 'image/png') {
  (window as Window & { electronFiles?: unknown }).electronFiles = { getPath: (n: string) => (n === name ? path : undefined) };
  return new File(['x'], name, { type });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => { root = createRoot(container); });
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  pruneChatDrafts(new Set());
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  delete (window as Window & { electronFiles?: unknown }).electronFiles;
});

describe('ChatComposer — mode and model', () => {
  it('picks a permission mode from the menu', async () => {
    const onSetMode = vi.fn(async () => true);
    render({ permissionMode: 'auto', onSetMode });
    act(() => button('Auto')!.click());
    expect(menuItem('Auto')?.textContent).toContain('✓');
    await act(async () => menuItem('Plan')!.click());
    expect(onSetMode).toHaveBeenCalledWith('plan');
  });

  it('cannot switch mode while a permission prompt is waiting', () => {
    render({ status: 'waiting', permissionMode: 'auto', onSetMode: async () => true });
    expect(button('Auto')!.disabled).toBe(true);
  });

  it('switches model with /model and shows the pick until the next turn', () => {
    const onSubmit = render({ model: 'claude-opus-5-5' });
    act(() => button('Opus 5.5')!.click());
    act(() => menuItem('Sonnet 5.5')!.click());
    expect(onSubmit).toHaveBeenCalledWith('/model claude-sonnet-5-5', expect.any(Array));
    expect(button('Sonnet 5.5')).toBeDefined();
    // Quick switch back: sent again, and the label follows.
    act(() => button('Sonnet 5.5')!.click());
    act(() => menuItem('Opus 5.5')!.click());
    expect(onSubmit).toHaveBeenLastCalledWith('/model claude-opus-5-5', []);
    expect(button('Opus 5.5')).toBeDefined();
  });
});

describe('ChatComposer — model label', () => {
  it('prefers the model set with /model over the last turn, and confirms a pick', () => {
    render({ model: 'claude-opus-5-5', modelSet: 'Sonnet 5.5' });
    expect(button('Sonnet 5.5')).toBeDefined();
    act(() => button('Sonnet 5.5')!.click());
    expect(menuItem('Sonnet 5.5')?.textContent).toContain('✓');
    act(() => menuItem('Opus 5.5')!.click());
    expect(button('Opus 5.5')).toBeDefined();
    // The transcript reports something else: the truth wins over the optimistic pick.
    render({ model: 'claude-opus-5-5', modelSet: 'Haiku 5.5' });
    expect(button('Haiku 5.5')).toBeDefined();
  });
});

describe('ChatComposer — Stop', () => {
  const stopButton = () => container.querySelector('button[aria-label="Stop (⌘Esc)"]') as HTMLButtonElement | null;
  const sendButton = () => container.querySelector('button[aria-label="Send"]') as HTMLButtonElement | null;

  it('replaces Send with Stop while a turn runs', () => {
    const onStop = vi.fn();
    render({ status: 'running', onStop });
    expect(sendButton()).toBeNull();
    act(() => stopButton()!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('puts Send beside Stop once there is a message to queue', () => {
    const onSubmit = render({ status: 'running', onStop: vi.fn() });
    const box = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'next: run the tests');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(stopButton()).not.toBeNull();
    act(() => sendButton()!.click());
    expect(onSubmit).toHaveBeenCalledWith('next: run the tests', expect.any(Array));
    expect(sendButton()).toBeNull();
  });

  it('shows Send when idle or waiting, and without a stop handler', () => {
    render({ status: 'idle', onStop: vi.fn() });
    expect(stopButton()).toBeNull();
    expect(sendButton()).not.toBeNull();
    render({ status: 'waiting', onStop: vi.fn() });
    expect(stopButton()).toBeNull();
    render({ status: 'running' });
    expect(stopButton()).toBeNull();
    expect(sendButton()).not.toBeNull();
  });
});

describe('ChatComposer — preview of the sent message', () => {
  it('passes the typed text and one block per attachment', () => {
    const file = pick('shot.png', '/Users/me/shot.png');
    const onSubmit = render();
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    const box = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'look');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith('/Users/me/shot.png\nlook', [{ kind: 'text', text: 'look' }, { kind: 'image' }]);
  });
});

describe('ChatComposer — attachments', () => {
  it('offers "+" only in Electron or where picked files can be uploaded', () => {
    render();
    expect(container.querySelector('[data-testid="chat-file-input"]')).toBeNull();
    render({ onUploadFile: vi.fn() });
    expect(container.querySelector('[data-testid="chat-file-input"]')).not.toBeNull();
  });

  it('in a browser, uploads picked documents and photos and sends their saved paths', async () => {
    const onUploadFile = vi.fn((f: File) => Promise.resolve(`/tmp/argus-chat-images/u/${f.name}`));
    const onUploadImage = vi.fn((f: File) => Promise.resolve(`/tmp/argus-chat-images/${f.name}`));
    const onSubmit = render({ onUploadFile, onUploadImage });
    const pdf = new File(['%PDF-'], 'contract.pdf', { type: 'application/pdf' });
    const heic = new File(['x'], 'IMG_1.HEIC', { type: 'image/heic' });
    const png = new File(['x'], 'shot.png', { type: 'image/png' });
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [pdf, heic, png] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(onUploadFile).toHaveBeenCalledWith(pdf);
    expect(onUploadFile).toHaveBeenCalledWith(heic);
    expect(onUploadImage).toHaveBeenCalledWith(png);
    expect(container.querySelector('.argus-chat-attachment-file')?.textContent).toBe('contract.pdf');
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith(
      '/tmp/argus-chat-images/u/contract.pdf /tmp/argus-chat-images/u/IMG_1.HEIC /tmp/argus-chat-images/shot.png',
      expect.any(Array),
    );
  });

  it('previews picked files and sends their paths ahead of the text', () => {
    const file = pick('shot.png', '/Users/me/My Shots/shot.png');
    const onSubmit = render();
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });

    const thumb = container.querySelector('.argus-chat-attachment img') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe('blob:preview');
    expect(container.querySelector('textarea')!.value).toBe('');

    const send = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    act(() => send.click());
    expect(onSubmit).toHaveBeenCalledWith('"/Users/me/My Shots/shot.png"', expect.any(Array));
    expect(container.querySelector('.argus-chat-attachment')).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });

  it('sends the paths on their own line, so a leading list item stays one (F2)', () => {
    const file = pick('shot.png', '/Users/me/shot.png');
    const onSubmit = render();
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    const box = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '- first\n- second');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith('/Users/me/shot.png\n- first\n- second', expect.any(Array));
  });

  it('shows non-image files by name and removes them', () => {
    const file = pick('notes.md', '/tmp/notes.md', 'text/markdown');
    render();
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container.querySelector('.argus-chat-attachment-file')?.textContent).toBe('notes.md');
    act(() => (container.querySelector('button[aria-label="Remove notes.md"]') as HTMLButtonElement).click());
    expect(container.querySelector('.argus-chat-attachment')).toBeNull();
  });
});

describe('ChatComposer — pasted images', () => {
  function paste(files: File[]) {
    const box = container.querySelector('textarea')!;
    const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    event.clipboardData = { files, getData: () => '' };
    act(() => { box.dispatchEvent(event); });
    return event;
  }

  it('uploads a clipboard screenshot, previews it, and sends its saved path', async () => {
    let resolve!: (p: string) => void;
    const onUploadImage = vi.fn(() => new Promise<string>((r) => { resolve = r; }));
    const onSubmit = render({ onUploadImage });
    const shot = new File(['x'], 'image.png', { type: 'image/png' });
    const event = paste([shot]);
    expect(event.defaultPrevented).toBe(true);
    expect(onUploadImage).toHaveBeenCalledWith(shot);
    expect(container.querySelector('.argus-chat-attachment.is-uploading img')).not.toBeNull();
    const send = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    await act(async () => { resolve('/tmp/argus-chat-images/abc.png'); });
    expect(container.querySelector('.argus-chat-attachment.is-uploading')).toBeNull();
    act(() => send.click());
    expect(onSubmit).toHaveBeenCalledWith('/tmp/argus-chat-images/abc.png', expect.any(Array));
  });

  it('marks a failed upload and never sends it', async () => {
    const onUploadImage = vi.fn(() => Promise.reject(new Error('nope')));
    render({ onUploadImage });
    paste([new File(['x'], 'image.png', { type: 'image/png' })]);
    await act(async () => {});
    expect(container.querySelector('.argus-chat-attachment.is-failed')).not.toBeNull();
    expect((container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('leaves plain text pastes alone', () => {
    const onUploadImage = vi.fn();
    render({ onUploadImage });
    const event = paste([]);
    expect(event.defaultPrevented).toBe(false);
    expect(onUploadImage).not.toHaveBeenCalled();
  });
});


describe('ChatComposer — slash autocomplete', () => {
  const box = () => container.querySelector('textarea')!;
  function type(value: string) {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(box(), value);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const key = (k: string) => act(() => { box().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
  const items = () => Array.from(container.querySelectorAll('[role="option"]')).map((o) => o.querySelector('.argus-chat-slash-name')?.textContent);

  function renderWith(commands = [{ name: 'pr-review', description: 'Review a PR' }]) {
    const onSubmit = vi.fn();
    act(() => root.render(<ChatComposer sessionId="s1" status="idle" onSubmit={onSubmit} commands={commands} />));
    return onSubmit;
  }

  it('opens on a leading slash with built-ins and skills, filtered as you type', () => {
    renderWith();
    type('/');
    expect(items()).toContain('/model');
    expect(items()).toContain('/pr-review');
    type('/pr');
    expect(items()[0]).toBe('/pr-review');
    type('/pr-review 64');
    expect(items()).toEqual([]);
  });

  it('arrows move, Tab/Enter complete, Enter on a full command sends', () => {
    const onSubmit = renderWith();
    type('/res');
    expect(items()).toEqual(['/resume']);
    key('Enter');
    expect(box().value).toBe('/resume ');
    expect(onSubmit).not.toHaveBeenCalled();
    type('/co');
    key('ArrowDown');
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain('/config');
    key('Tab');
    expect(box().value).toBe('/config ');
    type('/cost');
    key('Enter');
    expect(onSubmit).toHaveBeenCalledWith('/cost', expect.any(Array));
  });

  it('Enter sends a custom command typed in full even when a longer one is listed first', () => {
    const onSubmit = renderWith([{ name: 'deploy-staging', description: 'Staging' }, { name: 'deploy', description: 'Prod' }]);
    type('/deploy');
    key('Enter');
    expect(onSubmit).toHaveBeenCalledWith('/deploy', expect.any(Array));
  });

  it('stays closed while Claude waits at a menu', () => {
    act(() => root.render(<ChatComposer sessionId="s1" status="waiting" onSubmit={vi.fn()} />));
    type('/mo');
    expect(items()).toEqual([]);
  });

  it('Esc closes the list until the text changes; a click completes', () => {
    renderWith();
    type('/mo');
    key('Escape');
    expect(items()).toEqual([]);
    type('/mod');
    const opt = container.querySelector('[role="option"]')!;
    act(() => { opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); });
    expect(box().value).toBe('/model ');
  });
});

describe('ChatComposer — live Markdown (D2)', () => {
  const box = () => container.querySelector('textarea')!;
  function type(value: string, caret = value.length) {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(box(), value);
      box().setSelectionRange(caret, caret);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const key = (k: string, init: KeyboardEventInit = {}) =>
    act(() => { box().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })); });
  const layerText = () =>
    Array.from(container.querySelectorAll('[data-testid="composer-highlight"] .argus-cmp-line'))
      .map((l) => (l.textContent ?? '').replace(/\u200b/g, ''))
      .join('\n');

  it('Enter continues a list instead of sending, Enter on the empty item ends it', () => {
    const onSubmit = render();
    type('- one');
    key('Enter');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(box().value).toBe('- one\n- ');
    expect(box().selectionStart).toBe(box().value.length);
    expect(container.querySelector('.argus-chat-hint')?.textContent).toContain('⌘Enter to send');
    key('Enter');
    expect(box().value).toBe('- one\n');
    key('Enter');
    expect(onSubmit).toHaveBeenCalledWith('- one', expect.any(Array));
  });

  it('numbered lists continue and renumber; Cmd+Enter sends from inside a list', () => {
    const onSubmit = render();
    type('1. a\n2. b', 4);
    key('Enter');
    expect(box().value).toBe('1. a\n2. \n3. b');
    key('Enter', { metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('1. a\n2. \n3. b', expect.any(Array));
  });

  it('Tab nests a list item and Shift+Tab steps it out; Tab elsewhere is left to the browser', () => {
    render();
    type('- a\n- b');
    key('Tab');
    expect(box().value).toBe('- a\n  - b');
    key('Tab', { shiftKey: true });
    expect(box().value).toBe('- a\n- b');
    type('plain');
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { box().dispatchEvent(e); });
    expect(e.defaultPrevented).toBe(false);
  });

  it('Enter inside a code fence adds a line', () => {
    const onSubmit = render();
    type('```ts\nconst x = 1;\n```', 18);
    key('Enter');
    expect(box().value).toBe('```ts\nconst x = 1;\n\n```');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('only drops trailing blank lines on send', () => {
    const onSubmit = render();
    type('ends with spaces  \n  \n');
    key('Enter', { metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('ends with spaces  ', expect.any(Array));
  });

  it('applies a list edit through insertText on just the changed span (native undo)', () => {
    render();
    type('- one');
    const calls: unknown[][] = [];
    const real = document.execCommand;
    document.execCommand = ((cmd: string, _ui: boolean, value: string) => {
      calls.push([cmd, value, box().selectionStart, box().selectionEnd]);
      return false; // jsdom cannot insert: the fallback still applies the edit
    }) as typeof document.execCommand;
    try {
      key('Enter');
    } finally {
      document.execCommand = real;
    }
    expect(calls).toEqual([['insertText', '\n- ', 5, 5]]);
    expect(box().value).toBe('- one\n- ');
  });

  it('shows very long text plain instead of parsing it on every keystroke', () => {
    render();
    const big = '**b** '.repeat(4000);
    type(big);
    expect(container.querySelector('.is-bold')).toBeNull();
    expect(layerText()).toBe(big);
  });

  it('leaves Enter alone during IME composition', () => {
    const onSubmit = render();
    type('- è');
    key('Enter', { isComposing: true });
    expect(box().value).toBe('- è');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('typing the third backtick changes nothing: ``` and a language stay as typed', () => {
    render();
    type('``');
    const event = new InputEvent('beforeinput', { data: '`', inputType: 'insertText', bubbles: true, cancelable: true });
    act(() => { box().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    type('```ts');
    expect(box().value).toBe('```ts');
  });

  it('a typed ``` stays plain text until the new line opens the box, whose fences are hidden', () => {
    render();
    type('code block\n```');
    expect(container.querySelector('[data-testid="composer-codebox"]')).toBeNull();
    expect(layerText()).toBe('code block\n```');
    key('Enter', { shiftKey: true });
    const codebox = container.querySelector('[data-testid="composer-codebox"]')!;
    expect(codebox).not.toBeNull();
    // The caret is on the code row: both fences are drawn invisible.
    expect(codebox.querySelectorAll('.is-fence-mark')).toHaveLength(2);
    expect(codebox.querySelector('.is-fence.is-active')).toBeNull();
    // On a fence row, that fence shows.
    act(() => {
      box().blur();
      box().setSelectionRange(14, 14);
      box().focus();
    });
    const rows = codebox.querySelectorAll('.argus-cmp-line.is-fence');
    expect(rows[0].classList.contains('is-active')).toBe(true);
    expect(rows[1].classList.contains('is-active')).toBe(false);
    // Out of the composer, both hide again.
    act(() => { box().blur(); });
    expect(codebox.querySelector('.is-fence.is-active')).toBeNull();
  });

  it('Shift+Enter after an opening fence opens the code box, caret inside', () => {
    const onSubmit = render();
    type('```ts');
    const e = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    act(() => { box().dispatchEvent(e); });
    expect(e.defaultPrevented).toBe(true);
    expect(box().value).toBe('```ts\n\n```');
    expect(box().selectionStart).toBe(6);
    expect(onSubmit).not.toHaveBeenCalled();
    const codebox = container.querySelector('[data-testid="composer-codebox"]')!;
    expect(codebox.querySelectorAll('.argus-cmp-line.is-fence')).toHaveLength(2);
    expect(codebox.querySelectorAll('.argus-cmp-line.is-code')).toHaveLength(1);
    expect(layerText()).toBe('```ts\n\n```');
  });

  it('plain Enter (⌘Enter sends inside a fence) opens the box the same way', () => {
    const onSubmit = render();
    type('see:\n```');
    key('Enter');
    expect(box().value).toBe('see:\n```\n\n```');
    expect(box().selectionStart).toBe(9);
    expect(onSubmit).not.toHaveBeenCalled();
    // Inside the box, new lines are plain lines (no second box).
    type('see:\n```\n- a\n```', 12);
    key('Enter');
    expect(box().value).toBe('see:\n```\n- a\n\n```');
  });

  it('Shift+Enter outside a code block stays the textarea\'s own new line, inside it is Enter\'s', () => {
    render();
    for (const [src, caret] of [['hello', 5], ['```\nx\n```', 9], ['- item', 6]] as const) {
      type(src, caret);
      const e = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      act(() => { box().dispatchEvent(e); });
      expect(e.defaultPrevented).toBe(false);
    }
    type('```\n  x = 1\n```', 11);
    key('Enter', { shiftKey: true });
    expect(box().value).toBe('```\n  x = 1\n  \n```');
  });

  it('Enter at the end of the closing fence adds a line below the box; ⌘Enter sends', () => {
    const onSubmit = render();
    type('```\nx\n```');
    key('Enter');
    expect(box().value).toBe('```\nx\n```\n');
    expect(box().selectionStart).toBe(10);
    expect(onSubmit).not.toHaveBeenCalled();
    key('Enter', { metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('```\nx\n```', expect.any(Array));
  });

  it('opens the box with one insertText on the changed span (one undo step)', () => {
    render();
    type('```ts');
    const calls: unknown[][] = [];
    const real = document.execCommand;
    document.execCommand = ((cmd: string, _ui: boolean, value: string) => {
      calls.push([cmd, value, box().selectionStart, box().selectionEnd]);
      return false;
    }) as typeof document.execCommand;
    try {
      key('Enter', { shiftKey: true });
    } finally {
      document.execCommand = real;
    }
    expect(calls).toEqual([['insertText', '\n\n```', 5, 5]]);
    expect(box().value).toBe('```ts\n\n```');
  });

  it('draws a styled copy of exactly the typed text, and sends plain Markdown', () => {
    const onSubmit = render();
    const src = '**bold** _it_ `code`\n- item\n\n```js\nconst x = 1;\n```';
    type(src);
    expect(layerText()).toBe(src);
    expect(container.querySelector('.is-bold')?.textContent).toBe('bold');
    expect(container.querySelector('.is-italic')?.textContent).toBe('it');
    expect(container.querySelector('span.is-code:not(.is-mark)')?.textContent).toBe('code');
    expect(container.querySelector('[data-testid="composer-codebox"]')?.textContent).toBe('```jsconst x = 1;```');
    expect(container.querySelector('.is-bullet')?.textContent).toBe('-');
    expect(container.querySelector('.argus-cmp-line.is-code')?.textContent).toBe('const x = 1;');
    key('Enter', { metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith(src, expect.any(Array));
  });
});

describe('ChatComposer — draft (F11)', () => {
  const box = () => container.querySelector('textarea')!;
  function typeText(value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function remount() {
    act(() => root.unmount());
    act(() => { root = createRoot(container); });
  }

  it('restores the typed text and attachments after the composer unmounts', () => {
    const file = pick('shot.png', '/Users/me/shot.png');
    render();
    const input = container.querySelector('[data-testid="chat-file-input"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    typeText('half a thought');

    // Chat → Terminal: the composer goes away; back to Chat: it comes back.
    remount();
    render();
    expect(box().value).toBe('half a thought');
    expect(container.querySelector('.argus-chat-attachment img')?.getAttribute('src')).toBe('blob:preview');
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('keeps one draft per session', () => {
    render({ sessionId: 'a' });
    typeText('for a');
    remount();
    render({ sessionId: 'b' });
    expect(box().value).toBe('');
    typeText('for b');
    remount();
    render({ sessionId: 'a' });
    expect(box().value).toBe('for a');
  });

  it('clears the draft on send', () => {
    const onSubmit = render();
    typeText('ship it');
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith('ship it', expect.any(Array));
    remount();
    render();
    expect(box().value).toBe('');
  });

  it('lands an upload that finishes after the composer unmounted', async () => {
    let finish!: (path: string) => void;
    const onUploadImage = () => new Promise<string>((r) => { finish = r; });
    render({ onUploadImage });
    const image = new File(['x'], 'shot.png', { type: 'image/png' });
    act(() => {
      const e = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'clipboardData', { value: { files: [image] } });
      box().dispatchEvent(e);
    });
    remount();
    await act(async () => finish('/tmp/argus/pasted.png'));
    const onSubmit = render({ onUploadImage });
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith('/tmp/argus/pasted.png', [{ kind: 'image' }]);
  });
});

describe('ChatComposer — prompt suggestion (F9)', () => {
  const box = () => container.querySelector('textarea')!;
  function typeText(value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const tab = () => {
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { box().dispatchEvent(e); });
    return e;
  };

  it('shows the suggestion as ghost text; Tab puts it in the composer without sending', () => {
    const onSubmit = render({ suggestion: 'commit it' });
    expect(box().placeholder).toBe('commit it');
    expect(container.querySelector('.argus-chat-hint')?.textContent).toBe('Tab to use the suggestion');
    const e = tab();
    expect(e.defaultPrevented).toBe(true);
    expect(box().value).toBe('commit it');
    expect(onSubmit).not.toHaveBeenCalled();
    // Taken, then cleared: the suggestion comes back and Tab takes it again.
    typeText('');
    expect(box().placeholder).toBe('commit it');
    tab();
    expect(box().value).toBe('commit it');
  });

  it('typing hides it, clearing the text brings it back', () => {
    render({ suggestion: 'commit it' });
    typeText('x');
    expect(box().placeholder).not.toBe('commit it');
    expect(tab().defaultPrevented).toBe(false);
    typeText('');
    expect(box().placeholder).toBe('commit it');
    // A new suggestion replaces it.
    render({ suggestion: 'run the tests' });
    expect(box().placeholder).toBe('run the tests');
  });

  it('shows the same text again when a later turn suggests it', () => {
    const onSubmit = render({ suggestion: 'commit it' });
    tab();
    act(() => (container.querySelector('button[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSubmit).toHaveBeenCalledWith('commit it', expect.any(Array));
    // Sending clears it on the server; the next turn ends with the same suggestion.
    render({ suggestion: undefined, status: 'running', onStop: vi.fn() });
    render({ suggestion: 'commit it' });
    expect(box().placeholder).toBe('commit it');
  });

  it('is not offered mid-turn or at a menu', () => {
    render({ suggestion: 'commit it', status: 'running', onStop: vi.fn() });
    expect(box().placeholder).toBe('Message Claude…');
    render({ suggestion: 'commit it', status: 'waiting' });
    expect(box().placeholder).toBe('Message Claude…');
  });

  it('slash autocomplete keeps Tab while its menu is open', () => {
    render({ suggestion: 'commit it', commands: [] });
    typeText('/res');
    tab();
    expect(box().value).toBe('/resume ');
  });
});
