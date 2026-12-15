import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbRunAck, DbTab } from '@argus/shared';
import { ConsoleTab } from './ConsoleTab.js';
import { DbRunRegistry, RunStore } from './runStore.js';
import { EditStore } from './editStore.js';
import { addRow } from './editModel.js';
import { NOT_RERUN_MESSAGE } from './useGridEdits.js';
import { contributedCommands } from '../../commands/registry.js';

/** What the last render handed the editor; the mock is a textarea plus these callbacks. */
interface EditorProps {
  value: string;
  onChange(v: string): void;
  onRun(mode: 'current' | 'all', text: string, selection: { text: string; start: number } | null, offset: number): void;
  onCancel(): void;
  running: boolean;
  problem?: { message: string; line: number } | null;
  runningRange?: { start: number; end: number } | null;
}
const mocks = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), claim: vi.fn(), toastError: vi.fn(), pushToast: vi.fn(), describe: vi.fn(), submit: vi.fn(),
  editor: null as EditorProps | null,
}));
vi.mock('../../services/api.js', () => ({
  ApiError: class extends Error { status = 0; },
  api: {
    getDbConsole: mocks.get, saveDbConsole: mocks.save, claimDbConsole: mocks.claim, fetchDbCell: vi.fn(),
    describeDbTable: mocks.describe, submitDbChanges: mocks.submit,
  },
}));
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));
vi.mock('../../components/primitives/Toast.js', () => ({ pushToast: mocks.pushToast }));
vi.mock('./SqlEditor.js', () => ({
  SqlEditor: (p: EditorProps) => {
    mocks.editor = p;
    return <textarea data-testid="sql" value={p.value} onChange={(e) => p.onChange(e.target.value)} />;
  },
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

type Emit = (ev: string, payload: unknown, ack?: (a: unknown) => void) => void;
function fakeSocket() {
  return { connected: true, emit: vi.fn<Emit>(), on: vi.fn(), off: vi.fn() };
}

const tab: DbTab = { id: 't1', dataSourceId: 'ds1', kind: 'console', title: 'Console 1', createdAt: 1 };
const ds = { id: 'ds1', name: 'prod-db', engine: 'mysql', host: 'h', port: 3306, user: 'u', color: 'prod', readOnly: false, hasPassword: true, hasSshPassphrase: false } as DataSourceView;

let socket = fakeSocket();
let store: RunStore;
let container: HTMLDivElement; let root: Root;
const settle = async () => { await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); }); };

function render(owner: string | undefined = 'w1', visible?: boolean) {
  act(() => root.render(<ConsoleTab tab={tab} dataSource={ds} owner={owner} store={store} windowId="w1" visible={visible} />));
}
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
const runCalls = () => socket.emit.mock.calls.filter((c) => c[0] === 'db:run').map((c) => c[1] as { statements: string[]; confirmed: boolean });
const ackLastRun = (a: DbRunAck) => {
  const calls = socket.emit.mock.calls.filter((c) => c[0] === 'db:run');
  act(() => { calls[calls.length - 1][2]!(a); });
};
const editor = () => mocks.editor!;
const type = (text: string) => act(() => editor().onChange(text));

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mocks.get.mockReset().mockResolvedValue({ text: 'SELECT 1;\nSELECT 2;', owner: 'w1' });
  mocks.save.mockReset().mockResolvedValue(undefined);
  mocks.claim.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockReset();
  mocks.pushToast.mockReset();
  mocks.editor = null;
  socket = fakeSocket();
  store = new RunStore(socket as never, 't1', 'w1');
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

describe('ConsoleTab', () => {
  const endRun = () => act(() => { store.apply({ runId: (socket.emit.mock.calls.find((c) => c[0] === 'db:run')![1] as { runId: string }).runId, type: 'end', cancelled: false }); });

  it('⌘↵ hands the statement span to the editor while it runs and null after the end', async () => {
    render();
    await settle();
    const text = editor().value;
    expect(editor().runningRange ?? null).toBeNull();
    act(() => editor().onRun('current', text, null, text.indexOf('SELECT 2') + 3));
    ackLastRun({ ok: true });
    expect(editor().runningRange).toEqual({ start: 10, end: 18 });
    endRun();
    expect(editor().runningRange ?? null).toBeNull();
  });

  it('Run all and a selection run hand the editor no span; Run all resets a span a ⌘↵ run set', async () => {
    render();
    await settle();
    const text = editor().value;
    // A prod ⌘↵ keeps its span while the sheet waits; Run all instead of confirming drops it.
    act(() => editor().onRun('current', text, null, 2));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['SELECT 1'] } } as never);
    act(() => editor().onRun('all', text, null, 0));
    ackLastRun({ ok: true });
    expect(editor().runningRange ?? null).toBeNull();
    act(() => store.apply({ runId: (runCalls().at(-1) as unknown as { runId: string }).runId, type: 'end', cancelled: false }));
    act(() => editor().onRun('current', text, { text: 'SELECT 1', start: 0 }, 0));
    expect(editor().runningRange ?? null).toBeNull();
  });

  it('a prod confirmation keeps the span for the confirmed run and dismissing it drops it', async () => {
    render();
    await settle();
    const text = editor().value;
    act(() => editor().onRun('current', text, null, 2));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['SELECT 1'] } } as never);
    expect(editor().runningRange ?? null).toBeNull();
    const sheetButton = (label: string) => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
    act(() => sheetButton('Run').click());
    expect(editor().runningRange).toEqual({ start: 0, end: 8 });
    endRun();

    act(() => editor().onRun('current', text, null, 12));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['SELECT 2'] } } as never);
    act(() => sheetButton('Cancel').click());
    act(() => editor().onRun('all', text, null, 0));
    expect(editor().runningRange ?? null).toBeNull();
  });

  describe('DELIMITER', () => {
    const PROC = 'CREATE PROCEDURE p() BEGIN SELECT 1; END';
    const SCRIPT = `DELIMITER $$\n${PROC}$$\nDELIMITER ;\nCALL p();`;
    const load = async (text: string) => {
      mocks.get.mockResolvedValue({ text, owner: 'w1' });
      render();
      await settle();
    };

    it('Run all of a procedure script sends the statements without DELIMITER lines or $$', async () => {
      await load(SCRIPT);
      act(() => editor().onRun('all', editor().value, null, 0));
      expect(runCalls()[0].statements).toEqual([PROC, 'CALL p()']);
    });

    it('a selection of the procedure under DELIMITER $$ runs as one statement', async () => {
      await load(SCRIPT);
      const text = editor().value;
      const start = text.indexOf('CREATE');
      act(() => editor().onRun('current', text, { text: `${PROC}$$`, start }, start));
      expect(runCalls()[0].statements).toEqual([PROC]);
    });

    it('a refused line shows its caption and marks the editor; Run all runs nothing and does not toast', async () => {
      await load('SELECT 1;\nSELECT 2;\nDELIMITER "x"\nSELECT 3;');
      expect(container.querySelector('[role="status"]')?.textContent).toBe('Line 3: a delimiter can’t contain a quote, backtick or backslash.');
      expect(editor().problem?.line).toBe(3);
      act(() => editor().onRun('all', editor().value, null, 0));
      expect(runCalls()).toHaveLength(0);
      expect(mocks.pushToast).not.toHaveBeenCalled();
      act(() => editor().onRun('current', editor().value, null, 2));
      expect(runCalls()[0].statements).toEqual(['SELECT 1']);
    });

    it('⌘↵ at or after the refused line, and a selection holding it, run nothing and do not toast', async () => {
      await load('SELECT 1;\nDELIMITER "x"\nSELECT 3;');
      const text = editor().value;
      act(() => editor().onRun('current', text, null, text.indexOf('DELIMITER') + 2));
      act(() => editor().onRun('current', text, null, text.length));
      act(() => editor().onRun('current', text, { text: 'SELECT 1;\nDELIMITER "x"', start: 0 }, 0));
      act(() => editor().onRun('current', text, { text: 'SELECT 3;', start: text.indexOf('SELECT 3') }, 0));
      expect(runCalls()).toHaveLength(0);
      expect(mocks.pushToast).not.toHaveBeenCalled();
    });

    it('a clean script has no caption', async () => {
      await load(SCRIPT);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(editor().problem ?? null).toBeNull();
    });
  });

  it('hands its data source to the results (G8): a prod whole export names it', async () => {
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    ackLastRun({ ok: true });
    const runId = (socket.emit.mock.calls.find((c) => c[0] === 'db:run')![1] as { runId: string }).runId;
    act(() => {
      store.apply({ runId, type: 'columns', index: 0, sql: 'SELECT 1', columns: [{ name: '1', type: 'INT', primaryKey: false, numeric: true, schema: '', table: '', tableAlias: '', orgName: '' }] });
      store.apply({ runId, type: 'rows', index: 0, offset: 0, rows: [[1]] });
      store.apply({ runId, type: 'done', index: 0, hasMore: false, elapsedMs: 1 } as never);
      store.apply({ runId, type: 'end', cancelled: false });
    });
    act(() => button('Export…')!.click());
    const whole = [...document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((r) => r.closest('label')?.textContent?.startsWith('Whole result'))!;
    act(() => whole.click());
    act(() => { [...document.body.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Export…')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(document.body.textContent).toContain('Export the whole result from prod-db?');
  });

  it('⌘↵ with the cursor in the second of two statements runs only it', async () => {
    render();
    await settle();
    const text = editor().value;
    act(() => editor().onRun('current', text, null, text.indexOf('SELECT 2') + 3));
    expect(runCalls()).toEqual([expect.objectContaining({ statements: ['SELECT 2'], confirmed: false })]);
  });

  it('⌘↵ with a selection runs the statements in the selection', async () => {
    render();
    await settle();
    act(() => editor().onRun('current', editor().value, { text: 'SELECT 1; SELECT 3', start: 0 }, 0));
    expect(runCalls()[0].statements).toEqual(['SELECT 1', 'SELECT 3']);
  });

  it('⌘⇧↵ and Run all send every statement', async () => {
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    expect(runCalls()[0].statements).toEqual(['SELECT 1', 'SELECT 2']);
    ackLastRun({ ok: true });
    act(() => { store.apply({ runId: (socket.emit.mock.calls[0][1] as { runId: string }).runId, type: 'end', cancelled: false }); });
    act(() => { button('Run all')!.click(); });
    expect(runCalls()).toHaveLength(2);
    expect(runCalls()[1].statements).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('with no statement at the cursor it says where to put it', async () => {
    mocks.get.mockResolvedValue({ text: '  -- nothing\n', owner: 'w1' });
    render();
    await settle();
    act(() => editor().onRun('current', editor().value, null, 2));
    expect(runCalls()).toHaveLength(0);
    expect(mocks.pushToast).toHaveBeenCalledWith('Put the cursor in a statement to run it.', 'warn');
  });

  it('Cancel shows only while running, and stops the run', async () => {
    render();
    await settle();
    expect(button('Cancel')).toBeUndefined();
    act(() => editor().onCancel());
    expect(socket.emit.mock.calls.filter((c) => c[0] === 'db:cancel')).toHaveLength(0);
    act(() => editor().onRun('all', editor().value, null, 0));
    expect(editor().running).toBe(true);
    expect(button('Run')!.disabled).toBe(true);
    act(() => { button('Cancel')!.click(); });
    expect(socket.emit.mock.calls.filter((c) => c[0] === 'db:cancel')).toHaveLength(1);
  });

  it('a refused run is toasted', async () => {
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    ackLastRun({ ok: false, error: 'This data source is read-only.' });
    await settle();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it('a prod confirm ack opens the sheet, and Run resends with confirmed: true', async () => {
    mocks.get.mockResolvedValue({ text: 'UPDATE t SET a = 1;', owner: 'w1' });
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['UPDATE t SET a = 1'] } });
    await settle();
    const sheet = document.querySelector('[role="alertdialog"]')!;
    expect(sheet.getAttribute('aria-label')).toBe('Run on prod-db?');
    expect(sheet.textContent).toContain('UPDATE t SET a = 1');
    expect(mocks.toastError).not.toHaveBeenCalled();
    act(() => { [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Run')!.click(); });
    expect(runCalls()).toHaveLength(2);
    expect(runCalls()[1]).toMatchObject({ statements: ['UPDATE t SET a = 1'], confirmed: true });
  });

  it('the sheet lists at most 5 statements, then how many more', async () => {
    const writes = Array.from({ length: 7 }, (_, i) => `DELETE FROM t${i}`);
    mocks.get.mockResolvedValue({ text: writes.join(';\n'), owner: 'w1' });
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: writes } });
    const text = document.querySelector('[role="alertdialog"]')!.textContent!;
    expect(text).toContain('DELETE FROM t4');
    expect(text).not.toContain('DELETE FROM t5');
    expect(text).toContain('and 2 more');
  });

  it('editing the text while the sheet is open closes it', async () => {
    mocks.get.mockResolvedValue({ text: 'UPDATE t SET a = 1;', owner: 'w1' });
    render();
    await settle();
    act(() => editor().onRun('all', editor().value, null, 0));
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['UPDATE t SET a = 1'] } });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    type('UPDATE t SET a = 2;');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('claims on becoming visible when another window owns it', async () => {
    render('w2');
    await settle();
    expect(mocks.claim).toHaveBeenCalledTimes(1);
    expect(mocks.claim).toHaveBeenCalledWith('t1', 'w1');
    expect(container.textContent).not.toContain('Open in another window');
  });

  it('does not claim a console it already owns', async () => {
    render('w1');
    await settle();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it('losing ownership shows Show here, without claiming back; Show here claims', async () => {
    render('w1');
    await settle();
    render('w2');
    await settle();
    expect(container.textContent).toContain('Open in another window');
    expect(container.querySelector('[data-testid="sql"]')).toBeNull();
    expect(mocks.claim).not.toHaveBeenCalled();
    // Ownership bouncing while visible never re-claims (F14).
    render('w3');
    await settle();
    expect(mocks.claim).not.toHaveBeenCalled();
    await act(async () => { button('Show here')!.click(); });
    await settle();
    expect(mocks.claim).toHaveBeenCalledWith('t1', 'w1');
    expect(container.querySelector('[data-testid="sql"]')).not.toBeNull();
  });

  it('claims again only when it becomes visible again', async () => {
    render('w1', true);
    await settle();
    render('w2', true);
    await settle();
    expect(mocks.claim).not.toHaveBeenCalled();
    render('w2', false);
    render('w2', true);
    await settle();
    expect(mocks.claim).toHaveBeenCalledTimes(1);
  });

  it('every edit reaches the run store', async () => {
    const spy = vi.spyOn(store, 'setText');
    render();
    await settle();
    type('SELECT 42');
    expect(spy).toHaveBeenLastCalledWith('SELECT 42');
  });

  it('warns when the console is too long to save', async () => {
    render();
    await settle();
    type('x'.repeat(262145));
    expect(container.textContent).toContain('This console is too long to save.');
  });

  it('only the visible console contributes palette commands, and they run that console', async () => {
    const tab2: DbTab = { ...tab, id: 't2', title: 'Console 2' };
    const store2 = new RunStore(socket as never, 't2', 'w1');
    const both = (visible: 't1' | 't2') => act(() => root.render(
      <>
        <ConsoleTab tab={tab} dataSource={ds} owner="w1" store={store} windowId="w1" visible={visible === 't1'} />
        <ConsoleTab tab={tab2} dataSource={ds} owner="w1" store={store2} windowId="w1" visible={visible === 't2'} />
      </>,
    ));
    both('t1');
    await settle();
    const runStatement = () => contributedCommands().filter((c) => c.id === 'database:run-all');
    expect(runStatement()).toHaveLength(1);
    act(() => runStatement()[0].run());
    expect(socket.emit.mock.calls.filter((c) => c[0] === 'db:run').map((c) => (c[1] as { tabId: string }).tabId)).toEqual(['t1']);
    both('t2');
    await settle();
    expect(runStatement()).toHaveLength(1);
    act(() => runStatement()[0].run());
    expect(socket.emit.mock.calls.filter((c) => c[0] === 'db:run').map((c) => (c[1] as { tabId: string }).tabId)).toEqual(['t1', 't2']);
    act(() => root.render(<></>));
    expect(runStatement()).toHaveLength(0);
  });

  it('a hidden console keeps its prod confirmation sheet closed until shown', async () => {
    render('w1', false);
    await settle();
    act(() => { void store.run(['UPDATE t SET a = 1']); });
    ackLastRun({ ok: false, confirm: { target: 'prod-db', statements: ['UPDATE t SET a = 1'] } });
    expect(document.body.textContent).not.toContain('Run on prod-db?');
    render('w1', true);
    expect(document.body.textContent).toContain('Run on prod-db?');
  });

  describe('after a grid Submit', () => {
    const cols = [
      { name: 'id', type: 'INT', primaryKey: true, numeric: true, schema: 's', table: 't', tableAlias: 't', orgName: 'id' },
      { name: 'name', type: 'VARCHAR', primaryKey: false, numeric: false, schema: 's', table: 't', tableAlias: 't', orgName: 'name' },
    ];
    const detail = {
      columns: [
        { name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: true },
        { name: 'name', type: 'varchar(9)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false },
      ],
      indexes: [], foreignKeys: [], engine: 'InnoDB',
    };
    async function twoResults(first = 'SELECT 1') {
      const stores = new Map<string, EditStore>();
      const edits = (runId: string, index: number) => {
        const k = `${runId}:${index}`;
        if (!stores.has(k)) stores.set(k, new EditStore());
        return stores.get(k)!;
      };
      mocks.describe.mockResolvedValue(detail);
      act(() => root.render(<ConsoleTab tab={tab} dataSource={{ ...ds, color: 'none' }} owner="w1" store={store} windowId="w1" edits={edits} />));
      await settle();
      act(() => editor().onRun('all', editor().value, null, 0));
      ackLastRun({ ok: true });
      const runId = runCalls()[0] && (socket.emit.mock.calls.find((c) => c[0] === 'db:run')![1] as { runId: string }).runId;
      act(() => {
        for (const index of [0, 1]) {
          store.apply({ runId, type: 'columns', index, sql: index === 0 ? first : `SELECT ${index + 1}`, columns: cols });
          store.apply({ runId, type: 'rows', index, offset: 0, rows: [[1, 'a']] });
          store.apply({ runId, type: 'done', index, hasMore: false, elapsedMs: 1 } as never);
        }
        store.apply({ runId, type: 'end', cancelled: false });
      });
      await settle();
      return { edits: (index: number) => edits(runId, index) };
    }
    async function submitFirst() {
      act(() => contributedCommands().find((c) => c.id === 'database:add-row')!.run());
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 0, inserted: 1, deleted: 0 });
      const before = runCalls().length;
      await act(async () => { contributedCommands().find((c) => c.id === 'database:submit-changes')!.run(); });
      await settle();
      return runCalls().slice(before);
    }

    it('runs the edited statement again alone', async () => {
      await twoResults();
      const reruns = await submitFirst();
      expect(reruns.map((r) => r.statements)).toEqual([['SELECT 1']]);
    });

    it('a successful Submit re-runs only that statement, without asking', async () => {
      await twoResults();
      const reruns = await submitFirst();
      expect(reruns.map((r) => r.statements)).toEqual([['SELECT 1']]);
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    });

    it('a statement that isn’t a read (CALL) isn’t run again; the bar says so', async () => {
      await twoResults('CALL proc()');
      const reruns = await submitFirst();
      expect(reruns).toEqual([]);
      expect(container.textContent).toContain(NOT_RERUN_MESSAGE);
    });

    it('another result with unsaved changes skips the reload and says so', async () => {
      const { edits } = await twoResults();
      act(() => edits(1).update((p) => addRow(p, 'keep')));
      const reruns = await submitFirst();
      expect(reruns).toEqual([]);
      expect(container.textContent).toContain('Saved. Other results have unsaved changes, so this result wasn’t reloaded.');
      expect(edits(1).getSnapshot().pending.added).toHaveLength(1);
    });
  });
  describe('pending grid changes', () => {
    const cols = [
      { name: 'id', type: 'INT', primaryKey: true, numeric: true, schema: 's', table: 't', tableAlias: 't', orgName: 'id' },
    ];
    let registry: DbRunRegistry;
    const editsOf = (runId: string, index: number) => registry.editsFor('t1', runId, index, 'ds1');
    async function ranTwo() {
      registry = new DbRunRegistry(socket as never, 'w1');
      store = registry.storeFor('t1');
      mocks.describe.mockReturnValue(new Promise(() => {}));
      act(() => root.render(<ConsoleTab tab={tab} dataSource={{ ...ds, color: 'none' }} owner="w1" store={store} windowId="w1" edits={editsOf} />));
      await settle();
      act(() => editor().onRun('all', editor().value, null, 0));
      ackLastRun({ ok: true });
      const runId = store.getSnapshot().runId!;
      act(() => {
        for (const index of [0, 1]) {
          store.apply({ runId, type: 'columns', index, sql: `SELECT ${index + 1}`, columns: cols });
          store.apply({ runId, type: 'rows', index, offset: 0, rows: [[1]] });
          store.apply({ runId, type: 'done', index, hasMore: false, elapsedMs: 1 } as never);
        }
        store.apply({ runId, type: 'end', cancelled: false });
      });
      await settle();
      return runId;
    }
    const sheet = () => document.querySelector('[role="alertdialog"]');
    const sheetButton = (label: string) => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

    it('rerun with pending changes asks first: Cancel keeps them, Discard runs and drops the old edits', async () => {
      const runId = await ranTwo();
      const second = editsOf(runId, 1);
      act(() => second.update((p) => addRow(p, 'a')));
      act(() => editor().onRun('current', editor().value, null, 0));
      expect(runCalls()).toHaveLength(1);
      expect(sheet()!.textContent).toContain('Discard 1 change?');
      expect(sheet()!.textContent).toContain('The rows will be replaced, so these changes will be lost.');
      act(() => sheetButton('Cancel').click());
      expect(sheet()).toBeNull();
      expect(runCalls()).toHaveLength(1);
      expect(store.getSnapshot().results).toHaveLength(2);
      expect(second.getSnapshot().pending.added).toHaveLength(1);

      act(() => contributedCommands().find((c) => c.id === 'database:run-all')!.run());
      expect(runCalls()).toHaveLength(1);
      act(() => sheetButton('Discard changes').click());
      expect(runCalls()).toHaveLength(2);
      expect(runCalls()[1].statements).toEqual(['SELECT 1', 'SELECT 2']);
      expect(second.isDisposed()).toBe(true);
    });

    it('a ⌘↵ run the discard guard cancelled leaves no span for a later Run all', async () => {
      const runId = await ranTwo();
      act(() => editsOf(runId, 1).update((p) => addRow(p, 'a')));
      act(() => editor().onRun('current', editor().value, null, 0));
      act(() => sheetButton('Cancel').click());
      expect(editor().runningRange ?? null).toBeNull();
      act(() => button('Run all')!.click());
      act(() => sheetButton('Discard changes').click());
      ackLastRun({ ok: true });
      expect(store.getSnapshot().running).toBe(true);
      expect(editor().runningRange ?? null).toBeNull();
    });

    it('with no pending changes a rerun runs at once', async () => {
      await ranTwo();
      act(() => button('Run all')!.click());
      expect(sheet()).toBeNull();
      expect(runCalls()).toHaveLength(2);
    });
  });
});
