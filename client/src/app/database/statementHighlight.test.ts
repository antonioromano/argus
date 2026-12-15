import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const counted = vi.hoisted(() => ({ calls: 0 }));
vi.mock('./sqlStatements.js', async (orig) => {
  const real = await orig<typeof import('./sqlStatements.js')>();
  return { ...real, statementAt: (...a: Parameters<typeof real.statementAt>) => { counted.calls++; return real.statementAt(...a); } };
});

const { currentStatementRange, attachStatementHighlight } = await import('./statementHighlight.js');

describe('currentStatementRange', () => {
  const text = 'SELECT 1;\nSELECT 2;';
  it('is the span statementAt picks', () => {
    expect(currentStatementRange(text, 12, true)).toEqual({ start: 10, end: 18 });
    expect(currentStatementRange(text, 2, true)).toEqual({ start: 0, end: 8 });
  });
  it('is null with a selection, and for empty text', () => {
    expect(currentStatementRange(text, 12, false)).toBeNull();
    expect(currentStatementRange('', 0, true)).toBeNull();
    expect(currentStatementRange('  -- nothing\n', 2, true)).toBeNull();
  });
});

interface Deco { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; options: { className: string; linesDecorationsClassName?: string; stickiness?: number } }
function fakeEditor(initial: string) {
  const state = { text: initial, offset: 0, selected: '' };
  const handlers = { content: [] as (() => void)[], cursor: [] as (() => void)[], model: [] as (() => void)[] };
  const subscribe = (list: (() => void)[]) => (h: () => void) => { list.push(h); return { dispose: vi.fn(() => { list.splice(list.indexOf(h), 1); }) }; };
  const collections: { set: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }[] = [];
  const posAt = (o: number) => {
    const before = state.text.slice(0, o).split('\n');
    return { lineNumber: before.length, column: before[before.length - 1].length + 1 };
  };
  const model = {
    getValue: () => state.text,
    getOffsetAt: () => state.offset,
    getPositionAt: posAt,
    getValueInRange: () => state.selected,
  };
  const editor = {
    createDecorationsCollection: () => { const c = { set: vi.fn(), clear: vi.fn() }; collections.push(c); return c; },
    getModel: () => model,
    getPosition: () => posAt(state.offset),
    getSelection: () => ({ isEmpty: () => state.selected === '' }),
    onDidChangeModelContent: subscribe(handlers.content),
    onDidChangeCursorSelection: subscribe(handlers.cursor),
    onDidChangeModel: subscribe(handlers.model),
  };
  return { editor, state, handlers, current: collections[0], running: collections[1], collections };
}
class FakeRange {
  startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number;
  constructor(a: number, b: number, c: number, d: number) { this.startLineNumber = a; this.startColumn = b; this.endLineNumber = c; this.endColumn = d; }
}
const M = { Range: FakeRange, editor: { TrackedRangeStickiness: { NeverGrowsWhenTypingAtEdges: 1 } } };

let frames: (() => void)[];
const flush = () => { const f = frames.splice(0); f.forEach((cb) => cb()); };

beforeEach(() => {
  frames = [];
  counted.calls = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => { frames[id - 1] = () => {}; }));
});
afterEach(() => vi.unstubAllGlobals());

const attach = (f: ReturnType<typeof fakeEditor>) => attachStatementHighlight(f.editor as never, M as never);

describe('attachStatementHighlight', () => {
  it('one recompute per frame: 50 cursor events before a frame make one statementAt call and one set', () => {
    const f = fakeEditor('SELECT 1;\nSELECT 2;');
    attach(f);
    flush(); // the initial frame
    const [current] = f.collections;
    counted.calls = 0; current.set.mockClear();
    for (let i = 0; i < 50; i++) { f.state.offset = i % 19; f.handlers.cursor.forEach((h) => h()); }
    f.handlers.content.forEach((h) => h());
    expect(frames).toHaveLength(1);
    flush();
    expect(counted.calls).toBe(1);
    expect(current.set).toHaveBeenCalledTimes(1);
  });

  it('decorates the statement with the tint and the gutter bar', () => {
    const f = fakeEditor('SELECT 1;\nSELECT 2;');
    f.state.offset = 12;
    attach(f); flush();
    const [deco] = f.collections[0].set.mock.calls[0][0] as Deco[];
    expect(deco.options).toEqual({ className: 'argus-db-stmt', linesDecorationsClassName: 'argus-db-stmt-gutter' });
    expect(deco.range).toMatchObject({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 9 });
  });

  it('a non-empty selection clears it, an empty one brings it back, a whitespace-only one keeps it', () => {
    const f = fakeEditor('SELECT 1;\nSELECT 2;');
    attach(f); flush();
    const set = f.collections[0].set;
    const lastLen = () => (set.mock.calls.at(-1)![0] as Deco[]).length;
    expect(lastLen()).toBe(1);
    f.state.selected = 'SELECT';
    f.handlers.cursor.forEach((h) => h()); flush();
    expect(lastLen()).toBe(0);
    f.state.selected = '';
    f.handlers.cursor.forEach((h) => h()); flush();
    expect(lastLen()).toBe(1);
    f.state.selected = ' \n ';
    f.handlers.cursor.forEach((h) => h()); flush();
    expect(lastLen()).toBe(1);
  });

  it('dispose cancels a pending frame, unsubscribes and clears both collections', () => {
    const f = fakeEditor('SELECT 1;');
    const h = attach(f);
    expect(frames).toHaveLength(1);
    h.dispose();
    flush();
    expect(f.collections[0].set).not.toHaveBeenCalled();
    expect(f.collections[0].clear).toHaveBeenCalled();
    expect(f.collections[1].clear).toHaveBeenCalled();
    expect(f.handlers.content).toHaveLength(0);
    expect(f.handlers.cursor).toHaveLength(0);
  });

  it('the running tint follows edits and clears at the end', () => {
    const f = fakeEditor('SELECT 1;\nSELECT 2;');
    const h = attach(f); flush();
    const running = f.collections[1];
    h.setRunning({ start: 10, end: 18 });
    expect(running.set).toHaveBeenCalledTimes(1);
    const [deco] = running.set.mock.calls[0][0] as Deco[];
    expect(deco.options).toEqual({ className: 'argus-db-stmt-running', stickiness: 1 });
    f.state.text = 'xx' + f.state.text;
    f.handlers.content.forEach((x) => x()); flush();
    expect(running.set).toHaveBeenCalledTimes(1);
    h.setRunning(null);
    expect(running.set).toHaveBeenLastCalledWith([]);
  });
});
