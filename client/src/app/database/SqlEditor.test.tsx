import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/*
 * Monaco's `addCommand` registers a keybinding for every editor on the page and can't be
 * removed; `addAction` is scoped to its editor (an `editorId` condition) and returns a
 * disposable. The console's keys must be actions, disposed with the component.
 */

interface Action { id: string; label: string; keybindings?: number[]; precondition?: string; run(): void }
const fake = vi.hoisted(() => ({
  actions: [] as { action: Action; dispose: ReturnType<typeof vi.fn> }[],
  listeners: [] as ReturnType<typeof vi.fn>[],
  addCommand: vi.fn(),
  keys: new Map<string, { set: ReturnType<typeof vi.fn> }>(),
  collections: [] as { set: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }[],
}));

const KeyMod = { CtrlCmd: 2048, Shift: 1024 };
const KeyCode = { Enter: 3, Escape: 9 };

function fakeEditor() {
  const listen = () => { const dispose = vi.fn(); fake.listeners.push(dispose); return { dispose }; };
  const model = { getValue: () => 'SELECT 1;\nSELECT 2;', getValueInRange: () => '', getOffsetAt: () => 12, getPositionAt: () => ({ lineNumber: 1, column: 1 }) };
  return {
    addAction: (action: Action) => { const dispose = vi.fn(); fake.actions.push({ action, dispose }); return { dispose }; },
    addCommand: fake.addCommand,
    createContextKey: (key: string) => { const k = { set: vi.fn() }; fake.keys.set(key, k); return k; },
    onDidChangeCursorSelection: listen,
    onDidFocusEditorText: listen,
    onDidBlurEditorText: listen,
    getModel: () => model,
    getSelection: () => ({ isEmpty: () => true }),
    getPosition: () => ({ lineNumber: 2, column: 3 }),
    updateOptions: vi.fn(),
    createDecorationsCollection: () => { const c = { set: vi.fn(), clear: vi.fn() }; fake.collections.push(c); return c; },
    onDidChangeModelContent: listen,
    onDidChangeModel: listen,
  };
}

vi.mock('monaco-editor', () => ({}));
vi.mock('../../syntax/monacoShiki.js', () => ({ attachShikiToMonaco: vi.fn(), monacoThemeName: () => 'argus-dark' }));
vi.mock('@monaco-editor/react', async () => {
  const { useEffect } = await import('react');
  function MockEditor({ onMount }: { onMount(e: unknown, m: unknown): void }) {
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => { onMount(fakeEditor(), { KeyMod, KeyCode, Range: class {}, editor: { TrackedRangeStickiness: { NeverGrowsWhenTypingAtEdges: 1 } } }); }, []);
    return null;
  }
  return { loader: { config: vi.fn() }, default: MockEditor };
});

const { SqlEditor } = await import('./SqlEditor.js');

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement; let root: Root;
const onRun = vi.fn();
const onCancel = vi.fn();
function render(running = false, runningRange?: { start: number; end: number } | null) {
  act(() => root.render(<SqlEditor value="" onChange={() => {}} onRun={onRun} onCancel={onCancel} running={running} runningRange={runningRange} />));
}
const action = (keybinding: number) => fake.actions.find((a) => a.action.keybindings?.includes(keybinding))!;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  fake.actions = []; fake.listeners = []; fake.collections = []; fake.keys.clear(); fake.addCommand.mockReset();
  onRun.mockReset(); onCancel.mockReset();
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

describe('SqlEditor', () => {
  it('binds ⌘↵, ⌘⇧↵ and ⎋ as editor actions, never global commands', () => {
    render();
    expect(fake.addCommand).not.toHaveBeenCalled();
    expect(fake.actions).toHaveLength(3);
    action(KeyMod.CtrlCmd | KeyCode.Enter).action.run();
    expect(onRun).toHaveBeenLastCalledWith('current', 'SELECT 1;\nSELECT 2;', null, 12);
    action(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Enter).action.run();
    expect(onRun).toHaveBeenLastCalledWith('all', 'SELECT 1;\nSELECT 2;', null, 12);
  });

  it('⎋ cancels only while running and leaves the suggest and find widgets their Escape', () => {
    render();
    const esc = action(KeyCode.Escape).action;
    expect(esc.precondition).toContain('argusDbRunning');
    expect(esc.precondition).toContain('!suggestWidgetVisible');
    expect(esc.precondition).toContain('!findWidgetVisible');
    expect(fake.keys.get('argusDbRunning')!.set).not.toHaveBeenCalledWith(true);
    render(true);
    expect(fake.keys.get('argusDbRunning')!.set).toHaveBeenLastCalledWith(true);
    esc.run();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('hands runningRange to the statement highlight: set when it appears, cleared when it goes', () => {
    render();
    const running = fake.collections[1];
    expect(fake.collections).toHaveLength(2);
    render(true, { start: 0, end: 8 });
    expect(running.set).toHaveBeenLastCalledWith([expect.objectContaining({ options: expect.objectContaining({ className: 'argus-db-stmt-running' }) })]);
    render(false, null);
    expect(running.set).toHaveBeenLastCalledWith([]);
  });

  it('disposes its actions and listeners on unmount', () => {
    render();
    act(() => root.unmount());
    for (const a of fake.actions) expect(a.dispose).toHaveBeenCalledTimes(1);
    for (const d of fake.listeners) expect(d).toHaveBeenCalledTimes(1);
    act(() => { root = createRoot(container); });
  });
});
