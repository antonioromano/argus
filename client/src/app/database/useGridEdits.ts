import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DataSourceView, DbChangesetResponse, DbEditValue, DbResultColumn, DbRowChange, DbTableDetail } from '@argus/shared';
import { api } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { offerUndo, UNDO_WINDOW_LONG_MS } from '../../utils/undoable.js';
import {
  addRow, changesetConflict, changeTarget, deleteRows, editRefusal, MAX_CHANGES_PER_SUBMIT, pendingCount,
  NO_EDITS, rememberFull, revertRows, setAddedCell, setCell, toChangeset, type PendingEdits,
} from './editModel.js';
import { resultEditability, sourceTable, type Editability } from './editability.js';
import type { EditState, EditStore } from './editStore.js';
import { fullValueRequest } from './fullValue.js';
import type { GridEditProps } from './ResultGrid.js';
import type { StatementResult } from './runStore.js';

/*
 * Databases beta (Plan 4): the edit flow of one result. Reads the result's EditStore, fetches the
 * table's detail once per (data source, schema, table) to decide editability, and drives Submit
 * (with the prod question first), Preview SQL (a server dry run), Revert all (with Undo) and the
 * failure line. The server stays the authority: every refusal here only saves a round trip.
 */

type Editable = Extract<Editability, { editable: true }>;

/** The prod question: what a Submit would change, before anything is sent. */
export interface SubmitConfirm { target: string; updates: number; inserts: number; deletes: number }

/** A long, multi-line or JSON value the cell viewer edits; `apply` sends it like an inline edit. */
export interface LongEdit { column: DbResultColumn; value: DbEditValue; apply(value: DbEditValue): void }

export interface GridEdits {
  /** null while the table detail loads (or failed: see detailError). */
  editability: Editability | null;
  /** The table detail couldn't be fetched: the grid stays read-only. */
  detailError: { error: unknown; retry(): void } | null;
  state: EditState;
  /** Rows touched (updated + deleted + added). */
  count: number;
  /** undefined unless editable. */
  grid: GridEditProps | undefined;
  /** The last Submit's failure as the bar shows it, or null. */
  failureText: string | null;
  /** Saved but not reloaded (NOT_RELOADED_MESSAGE or the caller's reason), until the next edit; or null. */
  notice: string | null;
  /** A Submit now goes into the console's open transaction (not committed by it). */
  inTransaction: boolean;
  submit(): Promise<void>;
  preview(): Promise<string[]>;
  revertAll(): void;
  confirm: SubmitConfirm | null;
  confirmSubmit(): Promise<void>;
  dismissConfirm(): void;
}

const EMPTY_STATE: EditState = Object.freeze({ pending: NO_EDITS, submitting: false, failure: null });
const noSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_STATE;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const changesLabel = (n: number) => plural(n, 'change');

/** "1 update, 2 inserts and 3 deletes": counts of 0 are left out. */
function countsSentence(c: SubmitConfirm): string {
  const parts = [
    c.updates > 0 ? plural(c.updates, 'update') : null,
    c.inserts > 0 ? plural(c.inserts, 'insert') : null,
    c.deletes > 0 ? plural(c.deletes, 'delete') : null,
  ].filter((p): p is string => p !== null);
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The prod AlertSheet's title and message. */
export function confirmCopy(c: SubmitConfirm, schema: string, table: string): { title: string; message: string } {
  const n = c.updates + c.inserts + c.deletes;
  return {
    title: `Submit ${changesLabel(n)} to ${c.target}?`,
    message: `${countsSentence(c)} in ${schema}.${table}. This can’t be undone.`,
  };
}

function countsOf(changes: DbRowChange[], target: string): SubmitConfirm {
  const c = { target, updates: 0, inserts: 0, deletes: 0 };
  for (const ch of changes) {
    if (ch.op === 'update') c.updates++;
    else if (ch.op === 'insert') c.inserts++;
    else c.deletes++;
  }
  return c;
}

/**
 * The failure as one line: `<target>: <error> Nothing was saved.` The server's own message
 * may already say what was saved ("…, so nothing was saved.", "Reload to see what was saved."):
 * then it is shown as it is, never with a second (or a wrong) "Nothing was saved."
 */
/** Said when an edit comes in while a Submit runs (the store refuses it). */
export const SAVING_MESSAGE = 'The changes are being saved. Edit again once that finishes.';
/** Said when Undo of a Revert all comes in while a Submit runs (the edits it would restore wait for its answer). */
export const UNDO_WHILE_SAVING_MESSAGE = 'The revert wasn’t undone because changes are being saved.';
/** Said when Undo of a Revert all comes after its result was replaced or closed. */
export const UNDO_GONE_MESSAGE = 'The revert can’t be undone: these rows were replaced.';
/** Said when the caller didn't reload the result after a Submit (a console's other results hold edits). */
export const NOT_RELOADED_MESSAGE = 'Saved. Other results have unsaved changes, so this result wasn’t reloaded.';
/** The Submit toast: `inTransaction` when the server ran it inside the console's open transaction. */
export function savedMessage(n: number, inTransaction: boolean): string {
  if (!inTransaction) return `Saved ${changesLabel(n)}.`;
  return `Saved ${changesLabel(n)} in the open transaction. Commit to keep ${n === 1 ? 'it' : 'them'}.`;
}
/** Said when the caller didn't reload the result because its statement isn't a read (a CALL…). */
export const NOT_RERUN_MESSAGE = 'Saved. This statement may change data, so it wasn’t run again to reload the rows.';

/** A Submit or a preview refused before anything was sent; the message is the reason. */
export class EditRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EditRefusedError';
  }
}

export function failureLine(label: string | null, error: string): string {
  const text = error.trim();
  const said = /\bsaved\b/i.test(text);
  const ended = /[.!?]$/.test(text) ? text : `${text}.`;
  const body = said ? text : `${ended} Nothing was saved.`;
  return label ? `${label}: ${body}` : body;
}

/** A finished describe of one (data source, schema, table, attempt); none yet = loading. */
type DetailLoad = { key: string; status: 'ready'; detail: DbTableDetail } | { key: string; status: 'error'; error: unknown };

/**
 * A console result's transaction: `open` only while the window's registry says the console's
 * transaction is open and the console is this window's; `since` tells one transaction from the
 * next. Then every Submit and preview names the tab (`tabId`) so the server runs it inside that
 * transaction; otherwise nothing names it.
 */
export interface GridTransaction { tabId: string; open: boolean; since: number | null }

/** Which transaction a Submit would go into: null for its own. */
const txKey = (t: GridTransaction | undefined): string | null => (t?.open ? `${t.tabId}\u0000${t.since}` : null);

export function useGridEdits({ dataSource, result, store, reload, order = null, onEditLong, transaction }: {
  dataSource: DataSourceView;
  result: StatementResult;
  /** null: this result isn't edited (no edit wiring). */
  store: EditStore | null;
  /**
   * Reloads the result after a successful Submit (table tab: page query; console: this statement
   * alone). `false`: it didn't (another result holds edits a reload would drop); the bar says
   * NOT_RELOADED_MESSAGE. A string: it didn't, and the bar says that instead.
   */
  reload(): boolean | string | void;
  /** The grid's view order (onSortChange): the failure names a row by its position on screen. */
  order?: readonly number[] | null;
  /** The grid asked to edit a long value: the panel opens the cell viewer in edit mode. */
  onEditLong?(edit: LongEdit): void;
  /** Console results only; absent for a table tab. */
  transaction?: GridTransaction;
}): GridEdits {
  const { columns, rows } = result;
  const dsId = dataSource.id;
  const src = useMemo(() => sourceTable(columns), [columns]);
  // Read-only, set-operation and multi-table results need no detail: the reason doesn't depend on it.
  const { notEditable } = result;
  const wantDetail = store !== null && result.status === 'rows' && !dataSource.readOnly && !notEditable && src !== null;
  const detailKey = src ? `${dsId}\u0000${src.schema}\u0000${src.table}` : '';

  const [load, setLoad] = useState<DetailLoad | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loadKey = `${detailKey}\u0000${attempt}`;
  useEffect(() => {
    if (!wantDetail || !src) return;
    let live = true;
    api.describeDbTable(dsId, src.schema, src.table).then(
      (detail) => { if (live) setLoad({ key: loadKey, status: 'ready', detail }); },
      (error: unknown) => { if (live) setLoad({ key: loadKey, status: 'error', error }); },
    );
    return () => { live = false; };
    // src is derived from loadKey's parts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantDetail, loadKey, dsId]);
  // Another table (or a retry) has no answer yet: loading.
  const current = load?.key === loadKey ? load : null;

  const editability = useMemo((): Editability | null => {
    if (store === null || result.status !== 'rows') return null;
    if (!wantDetail) return resultEditability(columns, null, dataSource, src ?? { schema: '', table: '' }, notEditable);
    if (current?.status !== 'ready') return null;
    return resultEditability(columns, current.detail, dataSource, src!, notEditable);
  }, [store, result.status, wantDetail, columns, current, dataSource, src, notEditable]);
  const e: Editable | null = editability?.editable ? editability : null;

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const detailError = wantDetail && current?.status === 'error' ? { error: current.error, retry } : null;

  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot);
  const { pending } = state;
  const count = pendingCount(pending);

  // Async work reads the latest values, never a closure's.
  const latest = useRef({ e, rows, order, reload, onEditLong, transaction });
  useEffect(() => { latest.current = { e, rows, order, reload, onEditLong, transaction }; });
  /** The tab to name in a request, read when it is sent: only while its transaction is open. */
  const intoTx = useCallback((): { tabId?: string } => {
    const tx = latest.current.transaction;
    return tx?.open ? { tabId: tx.tabId } : {};
  }, []);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // The question belongs to the changes it counted and to the transaction it was asked under
  // (txKey): editing the changes, or that transaction ending (or another opening), closes it, so
  // a Yes can never commit changes the user meant to send into a transaction, nor the reverse.
  const [asked, setConfirm] = useState<{ counts: SubmitConfirm; pending: PendingEdits; tx: string | null } | null>(null);
  const liveTx = txKey(transaction);
  const confirm = asked && asked.pending === pending && asked.tx === liveTx ? asked.counts : null;
  const askedRef = useRef(asked);
  useEffect(() => { askedRef.current = asked; });
  // Saved without a reload: said until the edits change (a new edit, or Undo of a revert).
  const [unreloaded, setUnreloaded] = useState<{ pending: PendingEdits; message: string } | null>(null);
  const notice = unreloaded !== null && unreloaded.pending === pending ? unreloaded.message : null;

  /** The changeset now; null when nothing is pending; a refusal (with its reason) otherwise. */
  const changesNow = useCallback((): { e: Editable; changes: DbRowChange[] } | { refused: string } | null => {
    const { e: ed, rows: rs, order: ord } = latest.current;
    if (!ed || !store) return null;
    const p = store.getSnapshot().pending;
    const n = pendingCount(p);
    if (n === 0) return null;
    if (n > MAX_CHANGES_PER_SUBMIT) {
      return { refused: `${n} changes are more than one submit can hold (${MAX_CHANGES_PER_SUBMIT}). Submit some of them first.` };
    }
    const conflict = changesetConflict(p, rs, ed);
    if (conflict) {
      // A row the view order doesn't hold (a stale order) is named by its loaded position.
      const view = (d: number) => { const at = ord ? ord.indexOf(d) : -1; return (at >= 0 ? at : d) + 1; };
      const [a, b] = [view(conflict.other), view(conflict.row)].sort((x, y) => x - y);
      return { refused: `Rows ${a} and ${b} have the same primary key, so they can’t both be changed.` };
    }
    return { e: ed, changes: toChangeset(p, rs, ed) };
  }, [store]);
  /** changesNow for a Submit: a refusal is toasted. */
  const changesToSend = useCallback(() => {
    const built = changesNow();
    if (built && 'refused' in built) { pushToast(built.refused, 'warn'); return null; }
    return built;
  }, [changesNow]);

  const send = useCallback(async (confirmed: boolean) => {
    if (!store || store.getSnapshot().submitting) return;
    const built = changesToSend();
    if (!built) return;
    const { e: ed, changes } = built;
    const sent = store.getSnapshot().pending;
    const sentTx = txKey(latest.current.transaction);
    store.setSubmitting(true);
    let res: DbChangesetResponse;
    try {
      res = await api.submitDbChanges(dsId, {
        schema: ed.schema, table: ed.table, changes, ...(confirmed ? { confirmed: true } : {}), ...intoTx(),
      });
    } catch (err) {
      store.setSubmitting(false);
      toastError(err, 'Couldn’t submit the changes');
      return;
    }
    store.setSubmitting(false);
    if (res.kind === 'applied') {
      // saved() reports the write even when the tab closed meanwhile (the table cache must go).
      const gone = store.isDisposed();
      store.saved();
      pushToast(savedMessage(res.updated + res.inserted + res.deleted, res.inTransaction === true), 'ok');
      if (!gone && mounted.current) {
        const reloaded = latest.current.reload();
        if (reloaded === false || typeof reloaded === 'string') {
          setUnreloaded({ pending: store.getSnapshot().pending, message: reloaded === false ? NOT_RELOADED_MESSAGE : reloaded });
        }
      }
    } else if (res.kind === 'failed') {
      // The result is gone (its tab closed or a new run started): nobody would see the bar.
      if (store.isDisposed()) toastError(new Error(failureLine(null, res.error)), 'Couldn’t save the changes');
      else store.setFailure({ change: res.change, message: res.error });
    } else if (res.kind === 'confirm') {
      if (mounted.current && !store.isDisposed()) {
        setConfirm({ counts: { target: res.target, updates: res.updates, inserts: res.inserts, deletes: res.deletes }, pending: sent, tx: sentTx });
      } else {
        pushToast(`The changes weren’t saved: ${res.target} now asks before each submit. Submit them again.`, 'warn');
      }
    }
  }, [store, dsId, changesToSend, intoTx]);

  const submit = useCallback(async () => {
    if (!store || store.getSnapshot().submitting) return;
    if (dataSource.color === 'prod') {
      const built = changesToSend();
      if (built) setConfirm({ counts: countsOf(built.changes, dataSource.name), pending: store.getSnapshot().pending, tx: txKey(latest.current.transaction) });
      return;
    }
    await send(false);
  }, [store, dataSource.color, dataSource.name, changesToSend, send]);

  const confirmSubmit = useCallback(async () => {
    const q = askedRef.current;
    setConfirm(null);
    // A Yes for a question that is no longer live (its transaction ended or another opened, or a
    // late click) sends nothing.
    if (!q || !store || q.pending !== store.getSnapshot().pending || q.tx !== txKey(latest.current.transaction)) return;
    await send(true);
  }, [send, store]);
  const dismissConfirm = useCallback(() => setConfirm(null), []);

  const preview = useCallback(async (): Promise<string[]> => {
    const built = changesNow();
    if (!built) return [];
    if ('refused' in built) throw new EditRefusedError(built.refused);
    const res = await api.submitDbChanges(dsId, {
      schema: built.e.schema, table: built.e.table, changes: built.changes, dryRun: true, ...intoTx(),
    });
    if (res.kind !== 'preview') throw new Error('The server didn’t return the SQL.');
    return res.statements;
  }, [dsId, changesNow, intoTx]);

  const revertAll = useCallback(() => {
    if (!store) return;
    const { pending: before, submitting } = store.getSnapshot();
    const n = pendingCount(before);
    if (n === 0) return;
    if (submitting) { pushToast(SAVING_MESSAGE, 'warn'); return; }
    store.reset();
    offerUndo({
      message: `Reverted ${changesLabel(n)}.`,
      undo: () => {
        // The store would refuse both silently.
        if (store.isDisposed()) { pushToast(UNDO_GONE_MESSAGE, 'warn'); return; }
        if (store.getSnapshot().submitting) { pushToast(UNDO_WHILE_SAVING_MESSAGE, 'warn'); return; }
        store.update(() => before);
      },
      durationMs: UNDO_WINDOW_LONG_MS,
    });
  }, [store]);

  const failure = state.failure;
  const failed = useMemo(
    () => (failure?.change != null ? changeTarget(pending, rows, failure.change) : null),
    [failure, pending, rows],
  );
  const failureText = useMemo(() => {
    if (!failure) return null;
    let label: string | null = null;
    if (failed?.kind === 'row') {
      // A row the view order doesn't hold (a stale order) gets no number rather than a wrong one.
      const at = order ? order.indexOf(failed.row) : failed.row;
      if (at >= 0) label = `Row ${at + 1}`;
    }
    else if (failed?.kind === 'added') label = `New row ${pending.added.findIndex((r) => r.id === failed.id) + 1}`;
    return failureLine(label, failure.message);
  }, [failure, failed, order, pending.added]);

  const grid = useMemo((): GridEditProps | undefined => {
    if (!e || !store) return undefined;
    /** Edits wait for a Submit in flight: its answer is about exactly what was sent. */
    const idle = (): boolean => {
      if (!store.getSnapshot().submitting) return true;
      pushToast(SAVING_MESSAGE, 'warn');
      return false;
    };
    return {
      editability: e,
      pending,
      failed,
      failedReason: failure?.message ?? null,
      onEdit: (edits) => { if (idle()) store.update((p) => edits.reduce((acc, x) => setCell(acc, x.row, x.col, x.value, rows[x.row]?.[x.col] ?? null, e), p)); },
      onEditAdded: (id, col, value) => { if (idle()) store.update((p) => setAddedCell(p, id, col, value, e)); },
      onAddRow: () => { if (idle()) store.update((p) => addRow(p, crypto.randomUUID())); },
      onDelete: (rs, ids) => { if (idle()) store.update((p) => deleteRows(p, rs, ids)); },
      onRevert: (rs, ids) => { if (idle()) store.update((p) => revertRows(p, rs, ids)); },
      loadFull: async (row, col) => {
        if (store.getSnapshot().submitting) throw new EditRefusedError(SAVING_MESSAGE);
        const loaded = rows[row];
        const req = loaded ? fullValueRequest(columns, loaded, col) : null;
        if (!req) throw new Error('This value has no primary key to load it by.');
        const v = await api.fetchDbCell(dsId, req);
        if (v.kind !== 'text') throw new Error('Binary values can’t be edited here.');
        // Remembered before resolving: the grid's commit needs it as the change's original.
        store.update((p) => rememberFull(p, row, col, v.value));
        return v.value;
      },
      onEditLong: (target, value) => {
        const column = columns[target.col];
        if (!column) return;
        latest.current.onEditLong?.({
          column,
          value,
          apply: (next) => {
            const { e: ed, rows: rs } = latest.current;
            if (!ed || !idle()) return;
            const p = store.getSnapshot().pending;
            if ('row' in target) {
              const loaded = rs[target.row]?.[target.col] ?? null;
              const why = editRefusal(p, target.row, target.col, next, loaded, ed);
              if (why) { pushToast(why, 'warn'); return; }
              store.update((q) => setCell(q, target.row, target.col, next, loaded, ed));
            } else {
              const why = editRefusal(p, null, target.col, next, null, ed);
              if (why) { pushToast(why, 'warn'); return; }
              store.update((q) => setAddedCell(q, target.id, target.col, next, ed));
            }
          },
        });
      },
      onSubmit: () => { void submit(); },
      onPasteSkipped: (n) => {
        pushToast(n === 1 ? '1 cell was skipped because it can’t be edited.' : `${n} cells were skipped because they can’t be edited.`, 'warn');
      },
    };
  }, [e, store, pending, failed, failure, rows, columns, dsId, submit]);

  return {
    editability, detailError, state, count, grid, failureText, notice, inTransaction: transaction?.open === true,
    submit, preview, revertAll, confirm, confirmSubmit, dismissConfirm,
  };
}
