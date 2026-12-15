import type { DbCell, DbEditValue, DbKeyValue, DbRowChange } from '@argus/shared';
import type { Editability } from './editability.js';

/**
 * Databases beta (Plan 4): a result's pending grid changes, as plain immutable values.
 *
 * Loaded rows are keyed by their **data** row index (the index in the result's rows, which
 * Load more only appends to), never by view position: sorting the grid or moving the active
 * cell can't move an edit to another row. Every update copies the maps it changes.
 */

/**
 * Most row changes in one Submit: a copy of the server's limit (server code can't be imported
 * here), pinned by scripts/check-dep-sync.mjs. Above it Submit refuses before sending.
 */
export const MAX_CHANGES_PER_SUBMIT = 5000;

export interface AddedRow { id: string; values: ReadonlyMap<number, DbEditValue> }
export interface PendingEdits {
  /** data row index → column index → new value */
  updates: ReadonlyMap<number, ReadonlyMap<number, DbEditValue>>;
  deleted: ReadonlySet<number>;
  added: readonly AddedRow[];
  /** Full values fetched for truncated cells before editing ("row:col" → value); used as the original. */
  full: ReadonlyMap<string, string>;
}

export const NO_EDITS: PendingEdits = Object.freeze({
  updates: new Map<number, ReadonlyMap<number, DbEditValue>>(), deleted: new Set<number>(), added: [], full: new Map<string, string>(),
});

const cellKey = (row: number, col: number) => `${row}:${col}`;

/** A lone UTF-16 surrogate: the server refuses it (mysql2 would write U+FFFD, silently changing the value). */
const LONE_SURROGATE = /\p{Cs}/u;
const sendable = (v: DbEditValue): boolean => v === null || !LONE_SURROGATE.test(v);

/**
 * The loaded value as the server will compare it: text or NULL. A truncated cell is its
 * remembered full value, or undefined when that was never fetched (it can't be an original).
 */
function loadedValue(p: PendingEdits, row: number, col: number, loaded: DbCell): DbKeyValue | undefined {
  if (loaded !== null && typeof loaded === 'object') return loaded.kind === 'text' ? p.full.get(cellKey(row, col)) : undefined;
  return loaded;
}

const sameValue = (value: DbEditValue, loaded: DbKeyValue): boolean =>
  value === null || loaded === null ? value === loaded : value === String(loaded);

/**
 * A key or original as it goes out: text or NULL, as the server binds it. A JS number past 2^53
 * (a DOUBLE holding 1e20) would be refused by the server's parser; its text is accepted.
 */
const asText = (v: DbKeyValue): string | null => (v === null ? null : String(v));

type EditableResult = Extract<Editability, { editable: true }>;

/**
 * Why setCell (`row` = data row index) or setAddedCell (`row` = null; `loaded` ignored) would
 * refuse this edit, as a sentence for the user; null when it wouldn't. `e` gives the result's and
 * the column's own read-only reasons.
 */
export function editRefusal(p: PendingEdits, row: number | null, col: number, value: DbEditValue, loaded: DbCell, e: Editability): string | null {
  if (!e.editable) return e.reason;
  if (!e.cellEditable[col]) return e.cellReason[col] ?? 'This column can’t be edited.';
  if (row !== null && p.deleted.has(row)) return 'This row will be deleted when you submit. Revert it to edit it.';
  if (!sendable(value)) return 'This value holds a broken character, so it can’t be saved. Retype or paste it again.';
  if (row !== null && loaded !== null && typeof loaded === 'object') {
    if (loaded.kind === 'binary') return 'Binary values can’t be edited here.';
    if (!p.full.has(cellKey(row, col))) return 'This value isn’t loaded in full yet. Load it, then edit it.';
  }
  return null;
}

/**
 * Edit one loaded cell. Refused (returns `p`): a column `e` says can't be edited, a deleted row, a value the server would refuse,
 * a truncated cell whose full value isn't remembered (rememberFull first), a binary cell.
 * A value equal to the loaded one drops the edit.
 */
export function setCell(p: PendingEdits, row: number, col: number, value: DbEditValue, loaded: DbCell, e: EditableResult): PendingEdits {
  if (p.deleted.has(row) || !sendable(value) || !e.cellEditable[col]) return p;
  const original = loadedValue(p, row, col, loaded);
  if (original === undefined) return p;
  const current = p.updates.get(row);
  const cols = new Map(current);
  if (sameValue(value, original)) {
    if (!cols.has(col)) return p;
    cols.delete(col);
  } else {
    if (cols.get(col) === value && cols.has(col)) return p;
    cols.set(col, value);
  }
  const updates = new Map(p.updates);
  if (cols.size === 0) updates.delete(row);
  else updates.set(row, cols);
  return { ...p, updates };
}

/**
 * Set one cell of an added row; unknown id, a value the server would refuse, or a
 * column that can't be edited (generated, binary, computed) → `p`.
 */
export function setAddedCell(p: PendingEdits, id: string, col: number, value: DbEditValue, e: EditableResult): PendingEdits {
  const at = p.added.findIndex((r) => r.id === id);
  if (at < 0 || !sendable(value) || !e.cellEditable[col]) return p;
  const values = new Map(p.added[at]!.values);
  values.set(col, value);
  const added = p.added.slice();
  added[at] = { id, values };
  return { ...p, added };
}

export function addRow(p: PendingEdits, id: string): PendingEdits {
  if (p.added.some((r) => r.id === id)) return p;
  return { ...p, added: [...p.added, { id, values: new Map() }] };
}

/**
 * Added rows are removed; loaded rows are marked deleted and lose their pending edits (the
 * server refuses a delete and an update of one row in one submit).
 */
export function deleteRows(p: PendingEdits, rows: number[], addedIds: string[]): PendingEdits {
  const deleted = new Set(p.deleted);
  const updates = new Map(p.updates);
  for (const r of rows) {
    deleted.add(r);
    updates.delete(r);
  }
  const gone = new Set(addedIds);
  return { ...p, deleted, updates, added: p.added.filter((r) => !gone.has(r.id)) };
}

/** Rows back to how they were loaded; added rows removed. Remembered full values stay (still true). */
export function revertRows(p: PendingEdits, rows: number[], addedIds: string[]): PendingEdits {
  const deleted = new Set(p.deleted);
  const updates = new Map(p.updates);
  for (const r of rows) {
    deleted.delete(r);
    updates.delete(r);
  }
  const gone = new Set(addedIds);
  return { ...p, deleted, updates, added: p.added.filter((r) => !gone.has(r.id)) };
}

export function rememberFull(p: PendingEdits, row: number, col: number, value: string): PendingEdits {
  const full = new Map(p.full);
  full.set(cellKey(row, col), value);
  return { ...p, full };
}

/** Rows touched: updated + deleted + added. */
export function pendingCount(p: PendingEdits): number {
  return p.updates.size + p.deleted.size + p.added.length;
}

/**
 * Where a pasted matrix goes. `block` is the selection as consecutive **view** positions (rows
 * and columns, top-left first); the caller maps each target to a data row and an editable
 * column, and skips what falls outside. One value fills the whole block; a larger matrix
 * fills its own size from the block's top-left, past the block if it must (positions continue
 * consecutively); a smaller one fills only its own size.
 */
export function pasteTargets(matrix: string[][], block: { rows: number[]; cols: number[] }): { row: number; col: number; value: string }[] {
  const top = block.rows[0];
  const left = block.cols[0];
  if (top === undefined || left === undefined || matrix.length === 0) return [];
  const out: { row: number; col: number; value: string }[] = [];
  if (matrix.length === 1 && matrix[0]!.length === 1) {
    const value = matrix[0]![0]!;
    for (const row of block.rows) for (const col of block.cols) out.push({ row, col, value });
    return out;
  }
  const rowAt = (i: number) => block.rows[i] ?? block.rows[block.rows.length - 1]! + (i - block.rows.length + 1);
  const colAt = (j: number) => block.cols[j] ?? block.cols[block.cols.length - 1]! + (j - block.cols.length + 1);
  matrix.forEach((line, i) => line.forEach((value, j) => out.push({ row: rowAt(i), col: colAt(j), value })));
  return out;
}

type Target = { kind: 'row'; row: number; op: 'delete' | 'update' } | { kind: 'added'; id: string };

/** The changes in request order: loaded rows by data row index (deletes and updates), then added rows. */
function targets(p: PendingEdits): Target[] {
  const touched = [...new Set([...p.deleted, ...p.updates.keys()])].sort((a, b) => a - b);
  return [
    ...touched.map((row): Target => ({ kind: 'row', row, op: p.deleted.has(row) ? 'delete' : 'update' })),
    ...p.added.map((r): Target => ({ kind: 'added', id: r.id })),
  ];
}

/**
 * The request's `changes`: one per touched row (all of a row's edits in one UPDATE). Keys are
 * the loaded key values as text (the server binds them as text; see asText). `original`
 * is each edited column's loaded value, the remembered full value for a truncated cell; a
 * truncated cell without one throws (setCell never lets that state exist), as does a key that
 * isn't a plain value. Two touched loaded rows with one key throw DuplicateRowError (check
 * changesetConflict first to show it). Added rows send only the columns given a value.
 */
export function toChangeset(p: PendingEdits, rows: DbCell[][], e: Extract<Editability, { editable: true }>): DbRowChange[] {
  const conflict = changesetConflict(p, rows, e);
  if (conflict) throw new DuplicateRowError(conflict);
  // keyCols is in PK order, like the table's own key columns.
  const pk = e.detail.columns.filter((c) => c.primaryKey).map((c) => c.name);
  const name = (col: number): string => {
    const n = e.target[col];
    if (n == null) throw new Error(`Column ${col} can’t be edited.`);
    return n;
  };
  const keyOf = (row: number): Record<string, DbKeyValue> => {
    const loaded = rows[row];
    if (!loaded) throw new Error(`Row ${row} isn’t loaded.`);
    const key: Record<string, DbKeyValue> = {};
    e.keyCols.forEach((col, k) => {
      const v = loaded[col] ?? null;
      if (v !== null && typeof v === 'object') throw new Error('A key value isn’t a plain value.');
      key[pk[k]!] = asText(v);
    });
    return key;
  };
  return targets(p).map((t): DbRowChange => {
    if (t.kind === 'added') {
      const values: Record<string, DbEditValue> = {};
      for (const [col, v] of p.added.find((r) => r.id === t.id)!.values) values[name(col)] = v;
      return { op: 'insert', values };
    }
    const key = keyOf(t.row);
    if (t.op === 'delete') return { op: 'delete', key };
    const set: Record<string, DbEditValue> = {};
    const original: Record<string, DbKeyValue> = {};
    for (const [col, v] of p.updates.get(t.row)!) {
      const was = loadedValue(p, t.row, col, rows[t.row]![col] ?? null);
      if (was === undefined) throw new Error('A truncated value was edited without its full value.');
      set[name(col)] = v;
      original[name(col)] = asText(was);
    }
    return { op: 'update', key, set, original };
  });
}

/** Two touched loaded rows (data row indexes) that share one primary key: `row` comes later in the changes. */
export interface RowConflict { row: number; other: number }

export class DuplicateRowError extends Error {
  readonly conflict: RowConflict;
  constructor(conflict: RowConflict) {
    super(`Rows ${conflict.other + 1} and ${conflict.row + 1} have the same primary key, so they can’t both be changed.`);
    this.name = 'DuplicateRowError';
    this.conflict = conflict;
  }
}

/**
 * The first pair of touched loaded rows naming one row of the table (rows can shift between
 * Load more pages, so one row can be loaded twice). The server refuses such a submit ("A row
 * appears in more than one change."); keys compare as text, 7 and '7' alike, as it does.
 */
export function changesetConflict(p: PendingEdits, rows: DbCell[][], e: Extract<Editability, { editable: true }>): RowConflict | null {
  const seen = new Map<string, number>();
  for (const t of targets(p)) {
    if (t.kind !== 'row') continue;
    const loaded = rows[t.row];
    if (!loaded) continue;
    const id = JSON.stringify(e.keyCols.map((col) => {
      const v = loaded[col] ?? null;
      return v !== null && typeof v === 'object' ? v.preview : asText(v);
    }));
    const other = seen.get(id);
    if (other !== undefined) return { row: t.row, other };
    seen.set(id, t.row);
  }
  return null;
}

/** For the failure banner: the view label of `changes[i]` built by toChangeset ("Row 12" / "New row 2"). */
export function changeTarget(p: PendingEdits, _rows: DbCell[][], change: number): { kind: 'row'; row: number } | { kind: 'added'; id: string } | null {
  const t = targets(p)[change];
  if (!t) return null;
  return t.kind === 'row' ? { kind: 'row', row: t.row } : { kind: 'added', id: t.id };
}
