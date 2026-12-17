import { describe, it, expect } from 'vitest';
import type { DbColumnInfo, DbResultColumn, DbTableDetail } from '@argus/shared';
import { isBinaryType, isTransactionalEngine, resultEditability as editabilityOf, sourceTable, type Editability } from './editability.js';

const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 'app', table: 'users', tableAlias: 'users', orgName: name, primaryKey: false, numeric: false, ...over,
});
const expr = (name: string): DbResultColumn => col(name, { schema: '', table: '', tableAlias: '', orgName: '' });
const info = (name: string, over: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
  name, type: 'varchar(255)', nullable: true, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false, ...over,
});
const table = (columns: DbColumnInfo[], engine: string | null = 'InnoDB'): DbTableDetail => ({ columns, indexes: [], foreignKeys: [], engine });

const users = table([info('id', { type: 'int', primaryKey: true, autoIncrement: true, nullable: false }), info('name'), info('email')]);
const rw = { readOnly: false };
/** The detail is the source table's unless a test says otherwise (mismatches are tested on their own). */
const resultEditability = (cols: DbResultColumn[], d: DbTableDetail | null, ds: { readOnly: boolean }, describes = sourceTable(cols) ?? { schema: 'app', table: 'users' }) =>
  editabilityOf(cols, d, ds, describes);

const reason = (e: Editability) => (e.editable ? null : e.reason);
const editable = (e: Editability) => {
  if (!e.editable) throw new Error(`not editable: ${e.reason}`);
  return e;
};

describe('sourceTable', () => {
  it('ignores computed columns and names the one table', () => {
    expect(sourceTable([col('id'), expr('u')])).toEqual({ schema: 'app', table: 'users' });
  });
  it('null without any table column', () => {
    expect(sourceTable([expr('a'), expr('b')])).toBeNull();
    expect(sourceTable([])).toBeNull();
  });
  it('null for a join of two tables', () => {
    expect(sourceTable([col('id'), col('title', { table: 'posts', tableAlias: 'posts' })])).toBeNull();
  });
  it('null for a self-join (one table under two aliases)', () => {
    expect(sourceTable([col('id', { tableAlias: 'a' }), col('id', { tableAlias: 'b' })])).toBeNull();
  });
  it('null for one table name in two schemas', () => {
    expect(sourceTable([col('id'), col('name', { schema: 'other' })])).toBeNull();
  });
});

describe('resultEditability: reasons, in order', () => {
  const cols = [col('id', { primaryKey: true }), col('name')];

  it('read-only data source first', () => {
    expect(reason(resultEditability(cols, null, { readOnly: true }))).toBe('Read-only: this data source is read-only.');
  });
  it('rows of a set operation (the server says so), whatever table the columns name', () => {
    const cols2 = [col('id', { primaryKey: true }), col('name')];
    expect(reason(editabilityOf(cols2, users, rw, { schema: 'app', table: 'users' }, 'set-operation')))
      .toBe('Read-only: rows from a UNION, INTERSECT or EXCEPT can’t be edited.');
    // After the data source's own reason, before the rest.
    expect(reason(editabilityOf(cols2, users, { readOnly: true }, { schema: 'app', table: 'users' }, 'set-operation')))
      .toBe('Read-only: this data source is read-only.');
    expect(editabilityOf(cols2, users, rw, { schema: 'app', table: 'users' }).editable).toBe(true);
  });
  it('not a single table', () => {
    expect(reason(resultEditability([expr('n')], users, rw))).toBe('Read-only: this result doesn’t come from a single table.');
    const join = [col('id'), col('title', { table: 'posts', tableAlias: 'posts' })];
    expect(reason(resultEditability(join, users, rw))).toBe('Read-only: this result doesn’t come from a single table.');
  });
  it('table detail missing', () => {
    expect(reason(resultEditability(cols, null, rw))).toBe('Read-only: the table can’t be found.');
  });
  it('no primary key', () => {
    expect(reason(resultEditability(cols, table([info('id'), info('name')]), rw))).toBe('Read-only: the table has no primary key.');
  });
  it('binary primary key', () => {
    const t = table([info('id', { type: 'binary(16)', primaryKey: true }), info('name')]);
    expect(reason(resultEditability(cols, t, rw))).toBe('Read-only: the table’s primary key is binary.');
  });
  it('a ? in a name is read-only', () => {
    const q = [col('id', { table: 'a?b', tableAlias: 'a?b' }), col('name', { table: 'a?b', tableAlias: 'a?b' })];
    expect(reason(resultEditability(q, users, rw))).toBe('Read-only: the table’s name or one of its column names holds “?”.');
    // A column of the table the result doesn't select still counts.
    const t = table([...users.columns, info('c?')]);
    expect(reason(resultEditability(cols, t, rw))).toBe('Read-only: the table’s name or one of its column names holds “?”.');
    const s = [col('id', { schema: 'x?' }), col('name', { schema: 'x?' })];
    expect(reason(resultEditability(s, users, rw))).toBe('Read-only: the table’s name or one of its column names holds “?”.');
  });
  it('engine that can’t roll back', () => {
    expect(reason(resultEditability(cols, table(users.columns, 'MyISAM'), rw))).toBe('Read-only: the table’s engine (MyISAM) can’t roll back a failed submit.');
    expect(reason(resultEditability(cols, table(users.columns, null), rw))).toBe('Read-only: the table’s engine (unknown) can’t roll back a failed submit.');
  });
  it('primary key not in the result', () => {
    expect(reason(resultEditability([col('name'), col('email')], users, rw))).toBe('Read-only: add the primary key (id) to the query to edit rows.');
    const t = table([info('a', { primaryKey: true }), info('b', { primaryKey: true }), info('name')]);
    expect(reason(resultEditability([col('a'), col('name')], t, rw))).toBe('Read-only: add the primary key (a, b) to the query to edit rows.');
  });
  it('the order holds when several apply', () => {
    // Read-only source and no PK and MyISAM: the data source wins.
    expect(reason(resultEditability(cols, table([info('id')], 'MyISAM'), { readOnly: true }))).toBe('Read-only: this data source is read-only.');
    // No PK and MyISAM: no PK first.
    expect(reason(resultEditability(cols, table([info('id')], 'MyISAM'), rw))).toBe('Read-only: the table has no primary key.');
    // ? and MyISAM: ? first.
    expect(reason(resultEditability(cols, table([...users.columns, info('c?')], 'MyISAM'), rw))).toMatch(/“\?”/);
    // MyISAM and PK missing: engine first.
    expect(reason(resultEditability([col('name')], table(users.columns, 'MyISAM'), rw))).toMatch(/engine/);
  });
});

describe('resultEditability: editable results', () => {
  it('SELECT * → every cell editable, keyCols in PK order', () => {
    const e = editable(resultEditability([col('id'), col('name'), col('email')], users, rw));
    expect(e).toMatchObject({ schema: 'app', table: 'users', keyCols: [0], cellEditable: [true, true, true], target: ['id', 'name', 'email'] });
    expect(e.detail).toBe(users);
  });
  it('composite key in PK order, not result order', () => {
    const t = table([info('a', { primaryKey: true }), info('b', { primaryKey: true }), info('v')]);
    const e = editable(resultEditability([col('v'), col('b'), col('a')], t, rw));
    expect(e.keyCols).toEqual([2, 1]);
  });
  it('SELECT id, name, UPPER(name) AS u → editable with u read-only', () => {
    const e = editable(resultEditability([col('id'), col('name'), expr('u')], users, rw));
    expect(e.cellEditable).toEqual([true, true, false]);
    expect(e.target).toEqual(['id', 'name', null]);
  });
  it('SELECT id AS x, name → editable (orgName id)', () => {
    const e = editable(resultEditability([col('x', { orgName: 'id' }), col('name')], users, rw));
    expect(e.keyCols).toEqual([0]);
    expect(e.target).toEqual(['id', 'name']);
  });
  it('SELECT id, name, name → both name cells read-only', () => {
    const e = editable(resultEditability([col('id'), col('name'), col('name')], users, rw));
    expect(e.cellEditable).toEqual([true, false, false]);
    expect(e.target).toEqual(['id', null, null]);
  });
  it('SELECT id, id, name → key from the first, neither id cell editable', () => {
    const e = editable(resultEditability([col('id'), col('id'), col('name')], users, rw));
    expect(e.keyCols).toEqual([0]);
    expect(e.cellEditable).toEqual([false, false, true]);
  });
  it('generated and binary cells read-only', () => {
    const t = table([info('id', { type: 'int', primaryKey: true }), info('full', { generated: true }), info('avatar', { type: 'mediumblob' }), info('bits', { type: 'bit(8)' }), info('name')]);
    const e = editable(resultEditability([col('id'), col('full'), col('avatar'), col('bits'), col('name')], t, rw));
    expect(e.cellEditable).toEqual([true, false, false, false, true]);
  });
  it('a result column the table doesn’t describe is read-only', () => {
    const e = editable(resultEditability([col('id'), col('gone')], users, rw));
    expect(e.cellEditable).toEqual([true, false]);
  });
  it('a detail for another table is not this table’s', () => {
    const cs = [col('id'), col('name')];
    expect(reason(resultEditability(cs, users, rw, { schema: 'app', table: 'posts' }))).toBe('Read-only: the table can’t be found.');
    expect(reason(resultEditability(cs, users, rw, { schema: 'other', table: 'users' }))).toBe('Read-only: the table can’t be found.');
    expect(resultEditability(cs, users, rw, { schema: 'app', table: 'users' }).editable).toBe(true);
  });
  it('each read-only cell carries its reason', () => {
    const t = table([info('id', { type: 'int', primaryKey: true }), info('full', { generated: true }), info('avatar', { type: 'blob' }), info('name')]);
    const e = editable(resultEditability([col('id'), col('full'), col('avatar'), col('name'), col('name'), expr('u'), col('gone')], t, rw));
    expect(e.cellReason).toEqual([
      null,
      'full is a generated column, so it can’t be edited.',
      'avatar holds binary data, which can’t be edited here.',
      'name is in the result twice, so it can’t be edited.',
      'name is in the result twice, so it can’t be edited.',
      'u isn’t a column of the table, so it can’t be edited.',
      'gone isn’t a column of the table, so it can’t be edited.',
    ]);
  });
  it('engines: InnoDB and ndbcluster in any case', () => {
    for (const engine of ['InnoDB', 'innodb', 'NDBCLUSTER']) expect(resultEditability([col('id')], table(users.columns, engine), rw).editable).toBe(true);
  });
});

describe('server mirrors', () => {
  it('isBinaryType', () => {
    for (const t of ['binary(16)', 'VARBINARY(3)', 'blob', 'longblob', 'bit(1)', 'point', 'geometry', ' polygon ']) expect(isBinaryType(t)).toBe(true);
    for (const t of ['varchar(10)', 'text', 'int', 'bigint unsigned', 'json', 'pointer_t']) expect(isBinaryType(t)).toBe(false);
  });
  it('isTransactionalEngine', () => {
    expect(isTransactionalEngine('InnoDB')).toBe(true);
    for (const e of ['MyISAM', 'MEMORY', 'Aria', 'CSV', '', null]) expect(isTransactionalEngine(e)).toBe(false);
  });
});
