import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DataSourceView, DbCell, DbResultColumn, DbTableDetail } from '@argus/shared';
import { useGridEdits, type GridEdits } from './useGridEdits.js';
import { EditStore } from './editStore.js';
import { addRow, MAX_CHANGES_PER_SUBMIT, setCell, deleteRows, type PendingEdits } from './editModel.js';
import type { StatementResult } from './runStore.js';
import type { Editability } from './editability.js';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(), fetchCell: vi.fn(), submit: vi.fn(), toastError: vi.fn(), pushToast: vi.fn(), offerUndo: vi.fn(),
}));
vi.mock('../../services/api.js', async () => {
  const real = await vi.importActual<typeof import('../../services/api.js')>('../../services/api.js');
  return {
    ApiError: real.ApiError,
    api: { describeDbTable: mocks.describe, fetchDbCell: mocks.fetchCell, submitDbChanges: mocks.submit },
  };
});
vi.mock('../../errors/toastError.js', () => ({ toastError: mocks.toastError }));
vi.mock('../../components/primitives/Toast.js', async (orig) => ({
  ...(await orig<typeof import('../../components/primitives/Toast.js')>()),
  pushToast: mocks.pushToast,
}));
vi.mock('../../utils/undoable.js', async (orig) => ({
  ...(await orig<typeof import('../../utils/undoable.js')>()),
  offerUndo: mocks.offerUndo,
}));

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});
const COLUMNS = [col('id', { type: 'INT', primaryKey: true, numeric: true }), col('name')];
const DETAIL: DbTableDetail = {
  columns: [
    { name: 'id', type: 'int', nullable: false, primaryKey: true, defaultValue: null, generated: false, autoIncrement: true },
    { name: 'name', type: 'varchar(20)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false },
  ],
  indexes: [], foreignKeys: [], engine: 'InnoDB',
};
const ROWS: DbCell[][] = Array.from({ length: 6 }, (_, i) => [i + 1, `n${i + 1}`]);
const result = (over: Partial<StatementResult> = {}): StatementResult => ({
  index: 0, sql: 'SELECT * FROM t', status: 'rows', columns: COLUMNS, rows: ROWS, hasMore: false, loadingMore: false, ...over,
});
const ds = (over: Partial<DataSourceView> = {}) => ({ id: 'ds1', name: 'Staging', color: 'none', readOnly: false, ...over }) as DataSourceView;

const box = {} as { cur: GridEdits };
const reload = vi.fn();
const onEditLong = vi.fn();
function Probe(props: {
  dataSource: DataSourceView; result: StatementResult; store: EditStore | null; order?: readonly number[] | null;
  transaction?: { tabId: string; open: boolean; since: number | null };
}) {
  const v = useGridEdits({ ...props, reload, onEditLong });
  useEffect(() => { box.cur = v; });
  return null;
}

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const m of Object.values(mocks)) m.mockReset();
  reload.mockReset();
  onEditLong.mockReset();
  mocks.describe.mockResolvedValue(DETAIL);
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
async function mount(props: Partial<Parameters<typeof Probe>[0]> = {}) {
  const p = { dataSource: ds(), result: result(), store: new EditStore(), ...props };
  act(() => root.render(createElement(Probe, p)));
  await flush();
  return { ...p, rerender: async (next: Partial<Parameters<typeof Probe>[0]>) => { act(() => root.render(createElement(Probe, { ...p, ...next }))); await flush(); } };
}
const editable = () => box.cur.editability as Extract<Editability, { editable: true }>;
/** Two updates: data rows 0 and 5 (change 0 and change 1). */
const twoUpdates = (store: EditStore) => {
  store.update((p) => setCell(setCell(p, 0, 1, 'a', 'n1', editable()), 5, 1, 'b', 'n6', editable()));
};

describe('useGridEdits', () => {
  it('fetches the table detail once and makes the result editable', async () => {
    const { rerender } = await mount();
    expect(mocks.describe).toHaveBeenCalledExactlyOnceWith('ds1', 's', 't');
    expect(box.cur.editability?.editable).toBe(true);
    expect(box.cur.grid).toBeDefined();
    await rerender({ order: [1, 0] });
    expect(mocks.describe).toHaveBeenCalledTimes(1);
  });

  it('a set-operation result is read-only without asking for the table', async () => {
    await mount({ result: result({ sql: 'SELECT * FROM t UNION SELECT * FROM u', notEditable: 'set-operation' }) });
    expect(mocks.describe).not.toHaveBeenCalled();
    expect(box.cur.editability).toEqual({ editable: false, reason: 'Read-only: rows from a UNION, INTERSECT or EXCEPT can’t be edited.' });
    expect(box.cur.grid).toBeUndefined();
  });

  it('a reload that answers with a reason shows that reason as the notice', async () => {
    const store = new EditStore();
    await mount({ store });
    reload.mockReturnValue('Not reloaded: because.');
    act(() => twoUpdates(store));
    mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
    await act(() => box.cur.submit());
    expect(box.cur.notice).toBe('Not reloaded: because.');
  });

  it('a non-prod Submit sends the changeset; applied saves, toasts and reloads', async () => {
    const onSaved = vi.fn();
    const store = new EditStore(onSaved);
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
    await act(() => box.cur.submit());
    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith('ds1', {
      schema: 's', table: 't',
      changes: [
        { op: 'update', key: { id: '1' }, set: { name: 'a' }, original: { name: 'n1' } },
        { op: 'update', key: { id: '6' }, set: { name: 'b' }, original: { name: 'n6' } },
      ],
    });
    expect(store.getSnapshot().pending.updates.size).toBe(0);
    expect(store.getSnapshot().submitting).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(mocks.pushToast).toHaveBeenCalledWith('Saved 2 changes.', 'ok');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  describe('a console result with a transaction', () => {
    it('an open transaction: Submit and Preview send the tab, and the in-transaction answer says Commit keeps them', async () => {
      const store = new EditStore();
      await mount({ store, transaction: { tabId: 'tab1', open: true, since: 100 } });
      expect(box.cur.inTransaction).toBe(true);
      twoUpdates(store);
      mocks.submit.mockResolvedValue({ kind: 'preview', statements: [] });
      await act(async () => { await box.cur.preview(); });
      expect(mocks.submit.mock.calls[0]![1]).toMatchObject({ dryRun: true, tabId: 'tab1' });
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0, inTransaction: true });
      await act(() => box.cur.submit());
      expect(mocks.submit.mock.calls[1]![1]).toMatchObject({ tabId: 'tab1' });
      expect(mocks.pushToast).toHaveBeenCalledWith('Saved 2 changes in the open transaction. Commit to keep them.', 'ok');
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('a closed transaction: nothing names the tab, and the answer is the usual one', async () => {
      const store = new EditStore();
      await mount({ store, transaction: { tabId: 'tab1', open: false, since: null } });
      expect(box.cur.inTransaction).toBe(false);
      twoUpdates(store);
      mocks.submit.mockResolvedValue({ kind: 'preview', statements: [] });
      await act(async () => { await box.cur.preview(); });
      expect(mocks.submit.mock.calls[0]![1]).not.toHaveProperty('tabId');
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
      await act(() => box.cur.submit());
      expect(mocks.submit.mock.calls[1]![1]).not.toHaveProperty('tabId');
      expect(mocks.pushToast).toHaveBeenCalledWith('Saved 2 changes.', 'ok');
    });

    it('a table tab (no transaction) never names a tab', async () => {
      const store = new EditStore();
      await mount({ store });
      expect(box.cur.inTransaction).toBe(false);
      twoUpdates(store);
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
      await act(() => box.cur.submit());
      expect(mocks.submit.mock.calls[0]![1]).not.toHaveProperty('tabId');
    });

    it('one change in the transaction says so in the singular', async () => {
      const store = new EditStore();
      await mount({ store, transaction: { tabId: 'tab1', open: true, since: 100 } });
      act(() => store.update((p) => setCell(p, 0, 1, 'a', 'n1', editable())));
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 1, inserted: 0, deleted: 0, inTransaction: true });
      await act(() => box.cur.submit());
      expect(mocks.pushToast).toHaveBeenCalledWith('Saved 1 change in the open transaction. Commit to keep it.', 'ok');
    });

    it('the prod question belongs to the transaction it was asked under: it closes when that one ends, and a late confirm sends nothing', async () => {
      const store = new EditStore();
      const open = { tabId: 'tab1', open: true, since: 100 };
      const { rerender } = await mount({ store, dataSource: ds({ color: 'prod' }), transaction: open });
      twoUpdates(store);
      await act(() => box.cur.submit());
      expect(box.cur.confirm).not.toBeNull();
      const lateConfirm = box.cur.confirmSubmit;
      await rerender({ transaction: { tabId: 'tab1', open: false, since: null } });
      expect(box.cur.confirm).toBeNull();
      await act(() => lateConfirm());
      await act(() => box.cur.confirmSubmit());
      expect(mocks.submit).not.toHaveBeenCalled();
      // The changes stay pending; a new Submit asks again, now as its own transaction.
      expect(store.getSnapshot().pending.updates.size).toBe(2);
    });

    it('a new transaction (another since), or one opening after the question, closes it too', async () => {
      const store = new EditStore();
      const { rerender } = await mount({ store, dataSource: ds({ color: 'prod' }), transaction: { tabId: 'tab1', open: true, since: 100 } });
      twoUpdates(store);
      await act(() => box.cur.submit());
      await rerender({ transaction: { tabId: 'tab1', open: true, since: 200 } });
      expect(box.cur.confirm).toBeNull();
      await rerender({ transaction: { tabId: 'tab1', open: false, since: null } });
      await act(() => box.cur.submit());
      expect(box.cur.confirm).not.toBeNull();
      await rerender({ transaction: { tabId: 'tab1', open: true, since: 300 } });
      expect(box.cur.confirm).toBeNull();
      await act(() => box.cur.confirmSubmit());
      expect(mocks.submit).not.toHaveBeenCalled();
    });

    it('a confirm answer from the server is tied to the transaction the Submit was sent under', async () => {
      const store = new EditStore();
      const { rerender } = await mount({ store, transaction: { tabId: 'tab1', open: true, since: 100 } });
      twoUpdates(store);
      mocks.submit.mockResolvedValue({ kind: 'confirm', target: 'Staging', updates: 2, inserts: 0, deletes: 0 });
      await act(() => box.cur.submit());
      expect(box.cur.confirm).not.toBeNull();
      await rerender({ transaction: { tabId: 'tab1', open: false, since: null } });
      expect(box.cur.confirm).toBeNull();
      await act(() => box.cur.confirmSubmit());
      expect(mocks.submit).toHaveBeenCalledTimes(1);
    });

    it('a question asked and confirmed under the same open transaction sends the tab with confirmed', async () => {
      const store = new EditStore();
      await mount({ store, dataSource: ds({ color: 'prod' }), transaction: { tabId: 'tab1', open: true, since: 100 } });
      twoUpdates(store);
      await act(() => box.cur.submit());
      mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0, inTransaction: true });
      await act(() => box.cur.confirmSubmit());
      expect(mocks.submit.mock.calls[0]![1]).toMatchObject({ confirmed: true, tabId: 'tab1' });
    });
  });

  it('nothing pending: Submit sends nothing', async () => {
    await mount();
    await act(() => box.cur.submit());
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('a prod source asks first: nothing is sent until the confirm, which sends confirmed: true', async () => {
    const store = new EditStore();
    await mount({ store, dataSource: ds({ color: 'prod', name: 'Live' }) });
    store.update((p) => deleteRows(addRow(setCell(p, 0, 1, 'a', 'n1', editable()), 'x'), [2], []));
    await act(() => box.cur.submit());
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(box.cur.confirm).toEqual({ target: 'Live', updates: 1, inserts: 1, deletes: 1 });
    mocks.submit.mockResolvedValue({ kind: 'applied', updated: 1, inserted: 1, deleted: 1 });
    await act(() => box.cur.confirmSubmit());
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.submit.mock.calls[0]![1]).toMatchObject({ confirmed: true });
    expect(box.cur.confirm).toBeNull();
  });

  it('editing the changes while the prod question is open closes it', async () => {
    const store = new EditStore();
    await mount({ store, dataSource: ds({ color: 'prod' }) });
    twoUpdates(store);
    await act(() => box.cur.submit());
    expect(box.cur.confirm).not.toBeNull();
    act(() => store.update((p) => addRow(p, 'z')));
    expect(box.cur.confirm).toBeNull();
  });

  it('a confirm answer from the server (prod set meanwhile) opens the same question', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'confirm', target: 'Staging', updates: 2, inserts: 0, deletes: 0 });
    await act(() => box.cur.submit());
    expect(box.cur.confirm).toEqual({ target: 'Staging', updates: 2, inserts: 0, deletes: 0 });
    expect(store.getSnapshot().pending.updates.size).toBe(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('failed keeps the changes and names the failing row by its view position under a sort', async () => {
    const store = new EditStore();
    // Sorted: data row 5 is the 3rd row on screen.
    await mount({ store, order: [3, 4, 5, 0, 1, 2] });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'failed', change: 1, error: 'Data too long for column name.' });
    await act(() => box.cur.submit());
    expect(store.getSnapshot().pending.updates.size).toBe(2);
    expect(store.getSnapshot().failure).toEqual({ change: 1, message: 'Data too long for column name.' });
    expect(box.cur.failureText).toBe('Row 3: Data too long for column name. Nothing was saved.');
    expect(box.cur.grid?.failed).toEqual({ kind: 'row', row: 5 });
    expect(box.cur.grid?.failedReason).toBe('Data too long for column name.');
    expect(reload).not.toHaveBeenCalled();
  });

  it('an added row fails as "New row N"', async () => {
    const store = new EditStore();
    await mount({ store });
    store.update((p) => addRow(addRow(p, 'a1'), 'a2'));
    mocks.submit.mockResolvedValue({ kind: 'failed', change: 1, error: 'Duplicate entry' });
    await act(() => box.cur.submit());
    expect(box.cur.failureText).toBe('New row 2: Duplicate entry. Nothing was saved.');
    expect(box.cur.grid?.failed).toEqual({ kind: 'added', id: 'a2' });
  });

  it('a server message that already says nothing was saved is shown once', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'failed', change: null, error: 'The connection was closed, so nothing was saved.' });
    await act(() => box.cur.submit());
    expect(box.cur.failureText).toBe('The connection was closed, so nothing was saved.');
    mocks.submit.mockResolvedValue({ kind: 'failed', change: 0, error: 'This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.' });
    await act(() => box.cur.submit());
    expect(box.cur.failureText).toBe('Row 1: This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.');
    // "Reload to see what was saved": something may have been saved, so it is not denied.
    mocks.submit.mockResolvedValue({ kind: 'failed', change: null, error: 'The connection dropped while saving. Reload to see what was saved.' });
    await act(() => box.cur.submit());
    expect(box.cur.failureText).toBe('The connection dropped while saving. Reload to see what was saved.');
  });

  it('a refused request (409) goes through toastError and keeps the changes', async () => {
    const { ApiError } = await import('../../services/api.js');
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    const err = new ApiError(409, 'A save is already running for this table.');
    mocks.submit.mockRejectedValue(err);
    await act(() => box.cur.submit());
    expect(mocks.toastError).toHaveBeenCalledWith(err, 'Couldn’t submit the changes');
    expect(store.getSnapshot().pending.updates.size).toBe(2);
    expect(store.getSnapshot().submitting).toBe(false);
  });

  it('a second Submit while one is in flight sends nothing', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    let answer!: (v: unknown) => void;
    mocks.submit.mockReturnValue(new Promise((r) => { answer = r; }));
    let first!: Promise<void>;
    act(() => { first = box.cur.submit(); });
    expect(store.getSnapshot().submitting).toBe(true);
    await act(() => box.cur.submit());
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 }); await first; });
  });

  it('two changed rows with one key are refused before sending, by row numbers', async () => {
    const store = new EditStore();
    const rows: DbCell[][] = [[1, 'a'], [1, 'b']];
    await mount({ store, result: result({ rows }) });
    store.update((p) => setCell(setCell(p, 0, 1, 'x', 'a', editable()), 1, 1, 'y', 'b', editable()));
    await act(() => box.cur.submit());
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith('Rows 1 and 2 have the same primary key, so they can’t both be changed.', 'warn');
  });

  it(`more than ${MAX_CHANGES_PER_SUBMIT} changes are refused with a reason`, async () => {
    const store = new EditStore();
    await mount({ store });
    store.update((p) => {
      let q: PendingEdits = p;
      for (let i = 0; i <= MAX_CHANGES_PER_SUBMIT; i++) q = addRow(q, `a${i}`);
      return q;
    });
    await act(() => box.cur.submit());
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(`5001 changes are more than one submit can hold (${MAX_CHANGES_PER_SUBMIT}). Submit some of them first.`, 'warn');
  });

  it('a Submit applied after its tab closed still reports the write, and reloads nothing', async () => {
    const onSaved = vi.fn();
    const store = new EditStore(onSaved);
    await mount({ store });
    twoUpdates(store);
    let answer!: (v: unknown) => void;
    mocks.submit.mockReturnValue(new Promise((r) => { answer = r; }));
    let sent!: Promise<void>;
    act(() => { sent = box.cur.submit(); });
    store.dispose();
    act(() => root.unmount());
    await act(async () => { answer({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 }); await sent; });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    act(() => { root = createRoot(container); });
  });

  it('Revert all resets and its Undo restores the exact pending state', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    const before = store.getSnapshot().pending;
    act(() => box.cur.revertAll());
    expect(store.getSnapshot().pending.updates.size).toBe(0);
    expect(mocks.offerUndo).toHaveBeenCalledTimes(1);
    const offer = mocks.offerUndo.mock.calls[0]![0] as { message: string; undo(): void };
    expect(offer.message).toBe('Reverted 2 changes.');
    act(() => offer.undo());
    expect(store.getSnapshot().pending).toBe(before);
  });

  it('Undo of Revert all while a Submit runs says why it did nothing', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    act(() => box.cur.revertAll());
    const offer = mocks.offerUndo.mock.calls[0]![0] as { undo(): void };
    act(() => store.update((p) => addRow(p, 'new')));
    const during = store.getSnapshot().pending;
    act(() => store.setSubmitting(true));
    act(() => offer.undo());
    expect(store.getSnapshot().pending).toBe(during);
    expect(mocks.pushToast).toHaveBeenCalledWith('The revert wasn’t undone because changes are being saved.', 'warn');
  });

  it('Undo of Revert all after the result was replaced says so', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    act(() => box.cur.revertAll());
    const offer = mocks.offerUndo.mock.calls[0]![0] as { undo(): void };
    store.dispose();
    act(() => offer.undo());
    expect(mocks.pushToast).toHaveBeenCalledWith('The revert can’t be undone: these rows were replaced.', 'warn');
  });

  it('Preview asks the server for a dry run and returns its statements', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'preview', statements: ['UPDATE `s`.`t` SET …', 'UPDATE …'] });
    let out: string[] = [];
    await act(async () => { out = await box.cur.preview(); });
    expect(mocks.submit.mock.calls[0]![1]).toMatchObject({ dryRun: true, schema: 's', table: 't' });
    expect(out).toEqual(['UPDATE `s`.`t` SET …', 'UPDATE …']);
  });

  it('a read-only data source is not editable, with the reason, and describes nothing', async () => {
    await mount({ dataSource: ds({ readOnly: true }) });
    expect(box.cur.editability).toEqual({ editable: false, reason: 'Read-only: this data source is read-only.' });
    expect(box.cur.grid).toBeUndefined();
    expect(mocks.describe).not.toHaveBeenCalled();
  });

  it('a failed detail fetch leaves the grid read-only with an error to retry', async () => {
    mocks.describe.mockRejectedValueOnce(new Error('boom'));
    await mount();
    expect(box.cur.detailError?.error).toEqual(new Error('boom'));
    expect(box.cur.grid).toBeUndefined();
    act(() => box.cur.detailError!.retry());
    await flush();
    expect(mocks.describe).toHaveBeenCalledTimes(2);
    expect(box.cur.detailError).toBeNull();
    expect(box.cur.grid).toBeDefined();
  });

  it('loadFull fetches a truncated cell and remembers it before resolving', async () => {
    const store = new EditStore();
    const rows: DbCell[][] = [[1, { kind: 'text', preview: 'abc', bytes: 70000, truncated: true }]];
    await mount({ store, result: result({ rows }) });
    mocks.fetchCell.mockResolvedValue({ kind: 'text', value: 'abcdef', bytes: 70000 });
    let text = '';
    let remembered: string | undefined;
    await act(async () => {
      text = await box.cur.grid!.loadFull(0, 1);
      remembered = store.getSnapshot().pending.full.get('0:1');
    });
    expect(mocks.fetchCell).toHaveBeenCalledWith('ds1', { schema: 's', table: 't', column: 'name', key: { id: 1 } });
    expect(text).toBe('abcdef');
    expect(remembered).toBe('abcdef');
  });

  it('a long edit applies through setCell, and a refused one says why', async () => {
    const store = new EditStore();
    await mount({ store });
    act(() => box.cur.grid!.onEditLong({ row: 0, col: 1 }, 'n1'));
    const spec = onEditLong.mock.calls[0]![0] as { value: string | null; apply(v: string | null): void };
    expect(spec.value).toBe('n1');
    act(() => spec.apply('long\ntext'));
    expect(store.getSnapshot().pending.updates.get(0)?.get(1)).toBe('long\ntext');
    store.update((p) => deleteRows(p, [1], []));
    act(() => box.cur.grid!.onEditLong({ row: 1, col: 1 }, 'n2'));
    act(() => (onEditLong.mock.calls[1]![0] as { apply(v: string): void }).apply('x'));
    expect(mocks.pushToast).toHaveBeenCalledWith('This row will be deleted when you submit. Revert it to edit it.', 'warn');
  });

  it('skipped paste cells are counted in a toast', async () => {
    await mount();
    act(() => box.cur.grid!.onPasteSkipped(1));
    act(() => box.cur.grid!.onPasteSkipped(3));
    expect(mocks.pushToast).toHaveBeenNthCalledWith(1, '1 cell was skipped because it can’t be edited.', 'warn');
    expect(mocks.pushToast).toHaveBeenNthCalledWith(2, '3 cells were skipped because they can’t be edited.', 'warn');
  });

  describe('while a Submit runs', () => {
    /** Starts a Submit of the pending changes and leaves it in flight. */
    function inFlight() {
      let answer!: (v: unknown) => void;
      mocks.submit.mockReturnValue(new Promise((r) => { answer = r; }));
      let sent!: Promise<void>;
      act(() => { sent = box.cur.submit(); });
      return { answer: (v: unknown) => act(async () => { answer(v); await sent; }) };
    }

    it('an edit, an added row, a delete or a revert is refused with a reason', async () => {
      const store = new EditStore();
      await mount({ store });
      twoUpdates(store);
      const before = store.getSnapshot().pending;
      inFlight();
      act(() => box.cur.grid!.onEdit([{ row: 1, col: 1, value: 'z' }]));
      act(() => box.cur.grid!.onAddRow());
      act(() => box.cur.grid!.onDelete([2], []));
      act(() => box.cur.grid!.onRevert([0], []));
      act(() => box.cur.grid!.onEditAdded('nope', 1, 'x'));
      act(() => box.cur.revertAll());
      expect(store.getSnapshot().pending).toBe(before);
      expect(mocks.pushToast).toHaveBeenCalledWith('The changes are being saved. Edit again once that finishes.', 'warn');
      // The store itself refuses too (the palette and undo reach it directly).
      act(() => store.update((p) => addRow(p, 'late')));
      expect(store.getSnapshot().pending).toBe(before);
    });

    it('applied clears exactly what was sent', async () => {
      const store = new EditStore();
      await mount({ store });
      twoUpdates(store);
      const f = inFlight();
      act(() => box.cur.grid!.onAddRow());
      await f.answer({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
      expect(store.getSnapshot().pending.added).toHaveLength(0);
      expect(store.getSnapshot().pending.updates.size).toBe(0);
    });

    it('failed labels the row that was sent', async () => {
      const store = new EditStore();
      await mount({ store });
      twoUpdates(store);
      const f = inFlight();
      // A delete of data row 3 would sit between the two updates (change 1) had it gone through.
      act(() => box.cur.grid!.onDelete([3], []));
      await f.answer({ kind: 'failed', change: 1, error: 'Boom.' });
      expect(box.cur.failureText).toBe('Row 6: Boom. Nothing was saved.');
      expect(box.cur.grid?.failed).toEqual({ kind: 'row', row: 5 });
    });
  });

  it('a reload the caller skips leaves a notice until the next edit', async () => {
    const store = new EditStore();
    reload.mockReturnValue(false);
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
    await act(() => box.cur.submit());
    expect(box.cur.notice).toBe('Saved. Other results have unsaved changes, so this result wasn’t reloaded.');
    act(() => store.update((p) => addRow(p, 'n')));
    expect(box.cur.notice).toBeNull();
  });

  it('a reload that ran leaves no notice', async () => {
    const store = new EditStore();
    reload.mockReturnValue(true);
    await mount({ store });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'applied', updated: 2, inserted: 0, deleted: 0 });
    await act(() => box.cur.submit());
    expect(box.cur.notice).toBeNull();
  });

  it('a preview of conflicting changes is refused with the conflict', async () => {
    const store = new EditStore();
    const rows: DbCell[][] = [[1, 'a'], [1, 'b']];
    await mount({ store, result: result({ rows }) });
    store.update((p) => setCell(setCell(p, 0, 1, 'x', 'a', editable()), 1, 1, 'y', 'b', editable()));
    let err: unknown = null;
    await act(async () => { await box.cur.preview().catch((e: unknown) => { err = e; }); });
    expect(mocks.submit).not.toHaveBeenCalled();
    expect((err as Error).message).toBe('Rows 1 and 2 have the same primary key, so they can’t both be changed.');
  });

  it('a failed answer after the tab closed is toasted', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    let answer!: (v: unknown) => void;
    mocks.submit.mockReturnValue(new Promise((r) => { answer = r; }));
    let sent!: Promise<void>;
    act(() => { sent = box.cur.submit(); });
    store.dispose();
    await act(async () => { answer({ kind: 'failed', change: null, error: 'Lock wait timeout exceeded' }); await sent; });
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect((mocks.toastError.mock.calls[0]![0] as Error).message).toBe('Lock wait timeout exceeded. Nothing was saved.');
  });

  it('a confirm answer after unmount says the changes weren’t saved', async () => {
    const store = new EditStore();
    await mount({ store });
    twoUpdates(store);
    let answer!: (v: unknown) => void;
    mocks.submit.mockReturnValue(new Promise((r) => { answer = r; }));
    let sent!: Promise<void>;
    act(() => { sent = box.cur.submit(); });
    act(() => root.unmount());
    await act(async () => { answer({ kind: 'confirm', target: 'Staging', updates: 2, inserts: 0, deletes: 0 }); await sent; });
    expect(mocks.pushToast).toHaveBeenCalledWith('The changes weren’t saved: Staging now asks before each submit. Submit them again.', 'warn');
    act(() => { root = createRoot(container); });
  });

  it('a failing row missing from the view order is named without a number', async () => {
    const store = new EditStore();
    await mount({ store, order: [0, 1] });
    twoUpdates(store);
    mocks.submit.mockResolvedValue({ kind: 'failed', change: 1, error: 'Boom.' });
    await act(() => box.cur.submit());
    expect(box.cur.failureText).toBe('Boom. Nothing was saved.');
  });
});
