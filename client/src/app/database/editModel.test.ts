import { describe, it, expect } from 'vitest';
import type { DbCell, DbCellLong, DbColumnInfo, DbResultColumn, DbTableDetail } from '@argus/shared';
import {
  NO_EDITS, addRow, changeTarget, changesetConflict, deleteRows, editRefusal, pasteTargets, pendingCount, rememberFull, revertRows, setAddedCell,
  setCell, toChangeset, DuplicateRowError, type PendingEdits,
} from './editModel.js';
import { resultEditability, type Editability } from './editability.js';

const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 'app', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});
const info = (name: string, over: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
  name, type: 'varchar(255)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false, ...over,
});
const detail: DbTableDetail = {
  columns: [info('a', { type: 'int', primaryKey: true }), info('b', { primaryKey: true }), info('name'), info('note', { type: 'text' })],
  indexes: [], foreignKeys: [], engine: 'InnoDB',
};
// Result order differs from the table's: name, b, note, a.
const columns = [col('name'), col('b'), col('note'), col('a', { numeric: true })];
const editability = (() => {
  const e: Editability = resultEditability(columns, detail, { readOnly: false }, { schema: 'app', table: 't' });
  if (!e.editable) throw new Error(e.reason);
  return e;
})();
const long: DbCellLong = { kind: 'text', preview: 'abc…', bytes: 70000, truncated: true };
const rows: DbCell[][] = [
  ['ann', 'x', null, 1],
  ['bob', 'y', long, 2],
  ['cy', 'z', 'n', 3],
];

describe('setCell', () => {
  it('editing back to the original drops the edit', () => {
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    expect(p.updates.get(0)?.get(0)).toBe('anna');
    p = setCell(p, 0, 0, 'ann', 'ann', editability);
    expect(p.updates.size).toBe(0);
    expect(pendingCount(p)).toBe(0);
  });
  it('a number equals its String(n)', () => {
    expect(setCell(NO_EDITS, 0, 3, '42', 42, editability)).toBe(NO_EDITS);
    let p = setCell(NO_EDITS, 0, 3, '43', 42, editability);
    p = setCell(p, 0, 3, '42', 42, editability);
    expect(p.updates.size).toBe(0);
  });
  it('NULL equals only NULL', () => {
    expect(setCell(NO_EDITS, 0, 2, null, null, editability)).toBe(NO_EDITS);
    let p = setCell(NO_EDITS, 0, 2, 'x', null, editability);
    p = setCell(p, 0, 2, null, null, editability);
    expect(p.updates.size).toBe(0);
  });
  it('empty string is not NULL', () => {
    expect(setCell(NO_EDITS, 0, 2, '', null, editability).updates.get(0)?.get(2)).toBe('');
    expect(setCell(NO_EDITS, 0, 0, null, '', editability).updates.get(0)?.get(0)).toBeNull();
    expect(setCell(NO_EDITS, 0, 0, 'NULL', null, editability).updates.get(0)?.get(0)).toBe('NULL');
  });
  it('two edits to one row stay one touched row', () => {
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    p = setCell(p, 0, 2, 'hi', null, editability);
    expect(pendingCount(p)).toBe(1);
    expect([...p.updates.get(0)!.entries()]).toEqual([[0, 'anna'], [2, 'hi']]);
  });
  it('delete then edit is a no-op', () => {
    const p = deleteRows(NO_EDITS, [1], []);
    expect(setCell(p, 1, 0, 'bo', 'bob', editability)).toBe(p);
  });
  it('a truncated cell needs its full value first', () => {
    expect(setCell(NO_EDITS, 1, 2, 'new', long, editability)).toBe(NO_EDITS);
    let p = rememberFull(NO_EDITS, 1, 2, 'abcdef');
    p = setCell(p, 1, 2, 'new', long, editability);
    expect(p.updates.get(1)?.get(2)).toBe('new');
    // Equal to the remembered full value: no edit.
    expect(setCell(p, 1, 2, 'abcdef', long, editability).updates.size).toBe(0);
  });
  it('a value with a lone surrogate is refused', () => {
    expect(setCell(NO_EDITS, 0, 0, 'a\uD800b', 'ann', editability)).toBe(NO_EDITS);
  });
  it('never mutates its input', () => {
    const p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    const q = setCell(p, 0, 2, 'hi', null, editability);
    expect(p.updates.get(0)?.size).toBe(1);
    expect(q.updates.get(0)?.size).toBe(2);
    expect(NO_EDITS.updates.size).toBe(0);
  });
});

describe('added rows', () => {
  it('addRow, setAddedCell, deleting an added row removes it', () => {
    let p = addRow(NO_EDITS, 'n1');
    p = addRow(p, 'n2');
    expect(addRow(p, 'n1')).toBe(p);
    p = setAddedCell(p, 'n1', 0, 'dee', editability);
    p = setAddedCell(p, 'n1', 2, null, editability);
    expect(setAddedCell(p, 'nope', 0, 'x', editability)).toBe(p);
    expect(p.added[0].values.get(2)).toBeNull();
    expect(pendingCount(p)).toBe(2);
    p = deleteRows(p, [], ['n1']);
    expect(p.added.map((r) => r.id)).toEqual(['n2']);
    expect(p.deleted.size).toBe(0);
  });
});

describe('deleteRows / revertRows / pendingCount', () => {
  it('delete drops the row’s edits, so a row is never both updated and deleted', () => {
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    p = deleteRows(p, [0, 2], []);
    expect([...p.deleted].sort()).toEqual([0, 2]);
    expect(p.updates.size).toBe(0);
    expect(pendingCount(p)).toBe(2);
  });
  it('revertRows undoes edits, deletes and added rows', () => {
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    p = setCell(p, 2, 0, 'cyd', 'cy', editability);
    p = deleteRows(p, [1], []);
    p = addRow(addRow(p, 'n1'), 'n2');
    expect(pendingCount(p)).toBe(5);
    p = revertRows(p, [0, 1], ['n2']);
    expect([...p.updates.keys()]).toEqual([2]);
    expect(p.deleted.size).toBe(0);
    expect(p.added.map((r) => r.id)).toEqual(['n1']);
    expect(pendingCount(p)).toBe(2);
  });
});

describe('pasteTargets', () => {
  const block = (rs: number[], cs: number[]) => ({ rows: rs, cols: cs });
  it('a single value fills the block', () => {
    const t = pasteTargets([['v']], block([4, 5], [1, 2]));
    expect(t).toEqual([
      { row: 4, col: 1, value: 'v' }, { row: 4, col: 2, value: 'v' },
      { row: 5, col: 1, value: 'v' }, { row: 5, col: 2, value: 'v' },
    ]);
  });
  it('a 2×2 matrix into a 3×3 block fills 2×2', () => {
    const t = pasteTargets([['a', 'b'], ['c', 'd']], block([0, 1, 2], [0, 1, 2]));
    expect(t).toEqual([
      { row: 0, col: 0, value: 'a' }, { row: 0, col: 1, value: 'b' },
      { row: 1, col: 0, value: 'c' }, { row: 1, col: 1, value: 'd' },
    ]);
  });
  it('a matrix bigger than the block fills from the top-left over the matrix size', () => {
    const t = pasteTargets([['a', 'b'], ['c', 'd']], block([7], [3]));
    expect(t).toEqual([
      { row: 7, col: 3, value: 'a' }, { row: 7, col: 4, value: 'b' },
      { row: 8, col: 3, value: 'c' }, { row: 8, col: 4, value: 'd' },
    ]);
  });
  it('ragged and empty matrices', () => {
    expect(pasteTargets([['a', 'b'], ['c']], block([0], [0]))).toEqual([
      { row: 0, col: 0, value: 'a' }, { row: 0, col: 1, value: 'b' }, { row: 1, col: 0, value: 'c' },
    ]);
    expect(pasteTargets([], block([0], [0]))).toEqual([]);
    expect(pasteTargets([['a']], block([], []))).toEqual([]);
  });
});

describe('toChangeset', () => {
  it('keys for a composite PK, one UPDATE with every edited column', () => {
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    p = setCell(p, 0, 2, 'hi', null, editability);
    expect(toChangeset(p, rows, editability)).toEqual([
      { op: 'update', key: { a: '1', b: 'x' }, set: { name: 'anna', note: 'hi' }, original: { name: 'ann', note: null } },
    ]);
  });
  it('original from full for a truncated cell; never the preview', () => {
    let p = rememberFull(NO_EDITS, 1, 2, 'abcdef');
    p = setCell(p, 1, 2, 'new', long, editability);
    expect(toChangeset(p, rows, editability)).toEqual([
      { op: 'update', key: { a: '2', b: 'y' }, set: { note: 'new' }, original: { note: 'abcdef' } },
    ]);
  });
  it('an edited key column: original is the loaded key', () => {
    const p = setCell(NO_EDITS, 2, 3, '30', 3, editability);
    expect(toChangeset(p, rows, editability)).toEqual([
      { op: 'update', key: { a: '3', b: 'z' }, set: { a: '30' }, original: { a: '3' } },
    ]);
  });
  it('deletes, updates in data-row order, then inserts with only the given columns', () => {
    let p = addRow(NO_EDITS, 'n1');
    p = setAddedCell(p, 'n1', 0, 'dee', editability);
    p = setAddedCell(p, 'n1', 2, null, editability);
    p = setCell(p, 2, 0, 'cyd', 'cy', editability);
    p = deleteRows(p, [0], []);
    const changes = toChangeset(p, rows, editability);
    expect(changes).toEqual([
      { op: 'delete', key: { a: '1', b: 'x' } },
      { op: 'update', key: { a: '3', b: 'z' }, set: { name: 'cyd' }, original: { name: 'cy' } },
      { op: 'insert', values: { name: 'dee', note: null } },
    ]);
    expect(changeTarget(p, rows, 0)).toEqual({ kind: 'row', row: 0 });
    expect(changeTarget(p, rows, 1)).toEqual({ kind: 'row', row: 2 });
    expect(changeTarget(p, rows, 2)).toEqual({ kind: 'added', id: 'n1' });
    expect(changeTarget(p, rows, 3)).toBeNull();
  });
  it('an added row with no values inserts defaults', () => {
    expect(toChangeset(addRow(NO_EDITS, 'n1'), rows, editability)).toEqual([{ op: 'insert', values: {} }]);
  });
  it('sends only the keys the server accepts', () => {
    const p = deleteRows(setCell(NO_EDITS, 2, 0, 'cyd', 'cy', editability), [0], []);
    for (const c of toChangeset(addRow(p, 'n1'), rows, editability)) {
      const keys = Object.keys(c).sort();
      if (c.op === 'insert') expect(keys).toEqual(['op', 'values']);
      if (c.op === 'delete') expect(keys).toEqual(['key', 'op']);
      if (c.op === 'update') expect(keys).toEqual(['key', 'op', 'original', 'set']);
    }
  });
  it('stays keyed by data row: the same pending edits after the view order changes', () => {
    // The view order is the grid's business; the model never sees it.
    const p: PendingEdits = setCell(NO_EDITS, 2, 0, 'cyd', 'cy', editability);
    const loadMore = [...rows, ['dan', 'w', null, 4]];
    expect(toChangeset(p, loadMore, editability)).toEqual(toChangeset(p, rows, editability));
  });
});

describe('review fixes', () => {
  it('keys and originals go out as text, so a number past 2^53 is never sent as a number', () => {
    const d: DbTableDetail = { columns: [info('id', { type: 'double', primaryKey: true }), info('x', { type: 'double' }), info('name')], indexes: [], foreignKeys: [], engine: 'InnoDB' };
    const cs = [col('id', { numeric: true }), col('x', { numeric: true }), col('name')];
    const e = resultEditability(cs, d, { readOnly: false }, { schema: 'app', table: 't' });
    if (!e.editable) throw new Error(e.reason);
    const data: DbCell[][] = [[1e20, 1e20, 'a']];
    let p = setCell(NO_EDITS, 0, 1, '5', 1e20, e);
    p = setCell(p, 0, 2, 'b', 'a', e);
    expect(toChangeset(p, data, e)).toEqual([
      { op: 'update', key: { id: '100000000000000000000' }, set: { x: '5', name: 'b' }, original: { x: '100000000000000000000', name: 'a' } },
    ]);
    // NULL stays NULL.
    expect(toChangeset(setCell(NO_EDITS, 0, 2, 'v', null, e), [[1, null, null]], e)[0]).toMatchObject({ original: { name: null } });
  });

  it('two loaded rows with one key (7 and "7") are a conflict, named by data row', () => {
    const data: DbCell[][] = [['ann', 'x', null, 7], ['bob', 'x', null, '7'], ['cy', 'z', null, 3]];
    let p = setCell(NO_EDITS, 0, 0, 'anna', 'ann', editability);
    expect(changesetConflict(p, data, editability)).toBeNull();
    p = deleteRows(p, [1], []);
    expect(changesetConflict(p, data, editability)).toEqual({ row: 1, other: 0 });
    expect(() => toChangeset(p, data, editability)).toThrow(DuplicateRowError);
    try { toChangeset(p, data, editability); } catch (err) { expect((err as DuplicateRowError).conflict).toEqual({ row: 1, other: 0 }); }
    // ('1','2,x') and ('12','x') don't collide.
    const tricky: DbCell[][] = [['a', '2,x', null, 1], ['b', 'x', null, 12]];
    expect(changesetConflict(deleteRows(NO_EDITS, [0, 1], []), tricky, editability)).toBeNull();
  });

  it('setCell and setAddedCell refuse a column that can’t be edited', () => {
    const d: DbTableDetail = { columns: [info('id', { type: 'int', primaryKey: true }), info('full', { generated: true })], indexes: [], foreignKeys: [], engine: 'InnoDB' };
    const e = resultEditability([col('id'), col('full')], d, { readOnly: false }, { schema: 'app', table: 't' });
    if (!e.editable) throw new Error(e.reason);
    const p = addRow(NO_EDITS, 'n1');
    expect(setAddedCell(p, 'n1', 1, 'x', e)).toBe(p);
    expect(setAddedCell(p, 'n1', 0, '9', e).added[0].values.get(0)).toBe('9');
    expect(setCell(NO_EDITS, 0, 1, 'x', 'old', e)).toBe(NO_EDITS);
    expect(setCell(NO_EDITS, 0, 0, '9', 1, e).updates.get(0)?.get(0)).toBe('9');
  });

  it('editRefusal says why setCell / setAddedCell would refuse', () => {
    expect(editRefusal(NO_EDITS, 0, 0, 'anna', 'ann', editability)).toBeNull();
    expect(editRefusal(deleteRows(NO_EDITS, [0], []), 0, 0, 'x', 'ann', editability)).toBe('This row will be deleted when you submit. Revert it to edit it.');
    expect(editRefusal(NO_EDITS, 0, 0, 'a\uD800', 'ann', editability)).toBe('This value holds a broken character, so it can’t be saved. Retype or paste it again.');
    expect(editRefusal(NO_EDITS, 1, 2, 'x', long, editability)).toBe('This value isn’t loaded in full yet. Load it, then edit it.');
    expect(editRefusal(rememberFull(NO_EDITS, 1, 2, 'abc'), 1, 2, 'x', long, editability)).toBeNull();
    const bin: DbCellLong = { kind: 'binary', preview: '0x00', bytes: 1, truncated: false };
    expect(editRefusal(NO_EDITS, 0, 0, 'x', bin, editability)).toBe('Binary values can’t be edited here.');
    expect(editRefusal(NO_EDITS, 0, 0, 'x', 'ann', { editable: false, reason: 'Read-only: the table has no primary key.' })).toBe('Read-only: the table has no primary key.');
    // Added rows: row null.
    expect(editRefusal(NO_EDITS, null, 0, 'x', null, editability)).toBeNull();
    const d: DbTableDetail = { columns: [info('id', { type: 'int', primaryKey: true }), info('full', { generated: true }), info('name')], indexes: [], foreignKeys: [], engine: 'InnoDB' };
    const cs = [col('id'), col('full'), col('name'), col('name'), col('u', { schema: '', table: '', tableAlias: '', orgName: '' })];
    const e = resultEditability(cs, d, { readOnly: false }, { schema: 'app', table: 't' });
    expect(editRefusal(NO_EDITS, null, 1, 'x', null, e)).toBe('full is a generated column, so it can’t be edited.');
    expect(editRefusal(NO_EDITS, 0, 2, 'x', 'a', e)).toBe('name is in the result twice, so it can’t be edited.');
    expect(editRefusal(NO_EDITS, 0, 4, 'x', 'a', e)).toBe('u isn’t a column of the table, so it can’t be edited.');
  });
});
