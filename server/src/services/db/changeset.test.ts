import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbChangesetRequest, DbColumnInfo, DbRowChange, DbTableDetail } from '@argus/shared';
import { format } from 'mysql2';
import { displaySql, isTransactionalEngine, parseChangeset, planChangeset, type ChangesetPlan, type PlannedChange } from './changeset.js';
import { MAX_CHANGES_PER_SUBMIT } from './limits.js';

const col = (name: string, type: string, extra: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
  name, type, nullable: !extra.primaryKey, primaryKey: false, defaultValue: null, generated: false, autoIncrement: false, ...extra,
});
const pk = (name: string, type = 'int', extra: Partial<DbColumnInfo> = {}) => col(name, type, { primaryKey: true, ...extra });
const table = (columns: DbColumnInfo[], engine: string | null = 'InnoDB'): DbTableDetail => ({ columns, indexes: [], foreignKeys: [], engine });

const users = table([
  pk('id', 'int', { autoIncrement: true }),
  col('name', 'varchar(20)'),
  col('bio', 'text'),
  col('full', 'varchar(41)', { generated: true }),
  col('pic', 'longblob'),
]);
const req = (changes: DbRowChange[], over: Partial<DbChangesetRequest> = {}): DbChangesetRequest => ({ schema: 's', table: 't', changes, ...over });
const upd = (key: Record<string, string | number | null>, set: Record<string, string | null>, original?: Record<string, string | number | null>): DbRowChange =>
  ({ op: 'update', key, set, original: original ?? Object.fromEntries(Object.keys(set).map((k) => [k, 'old'])) });

function ok(plan: ChangesetPlan): PlannedChange[] {
  if (!plan.ok) assert.fail(`expected a plan, got ${plan.status} ${plan.error}`);
  return plan.statements;
}
function refused(plan: ChangesetPlan, status: 400 | 409, error: string) {
  assert.deepEqual(plan, { ok: false, status, error });
}

const PARSE_ERROR = 'Couldn’t read the changes. Reload the window and try again.';
const KEY_ERROR = 'Each change must name its row by the whole primary key.';
const Q_ERROR = 'This table’s name or one of its column names holds “?”, so its rows can’t be edited here.';

// ---------------------------------------------------------------- parseChangeset

const body = (changes: unknown, over: Record<string, unknown> = {}) => ({ schema: 's', table: 't', changes, ...over });
const goodUpdate = { op: 'update', key: { id: 1 }, set: { name: 'x' }, original: { name: 'y' } };

test('values are only strings, numbers or NULL', () => {
  assert.ok(parseChangeset(body([goodUpdate])));
  const bad: unknown[] = [{}, [], true, false, NaN, Infinity, -Infinity, undefined, () => 1, 1n];
  for (const v of bad) {
    assert.equal(parseChangeset(body([{ ...goodUpdate, key: { id: v } }])), null, `key ${String(v)}`);
    assert.equal(parseChangeset(body([{ ...goodUpdate, original: { name: v } }])), null, `original ${String(v)}`);
    assert.equal(parseChangeset(body([{ ...goodUpdate, set: { name: v } }])), null, `set ${String(v)}`);
    assert.equal(parseChangeset(body([{ op: 'insert', values: { name: v } }])), null, `values ${String(v)}`);
    assert.equal(parseChangeset(body([{ op: 'delete', key: { id: v } }])), null, `delete key ${String(v)}`);
  }
  // set / values: a number is not an edit value (literal strings end to end)
  assert.equal(parseChangeset(body([{ ...goodUpdate, set: { name: 5 } }])), null);
  assert.equal(parseChangeset(body([{ op: 'insert', values: { name: 5 } }])), null);
  // key / original take numbers and NULL
  assert.ok(parseChangeset(body([{ ...goodUpdate, key: { id: 7 }, original: { name: null } }])));
  assert.ok(parseChangeset(body([{ ...goodUpdate, original: { name: 3.5 } }])));
});

test('parse: op, changes, names and flags', () => {
  assert.equal(parseChangeset(body([{ ...goodUpdate, op: 'upsert' }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, op: 'UPDATE' }])), null);
  assert.equal(parseChangeset(body({ 0: goodUpdate, length: 1 })), null);
  assert.equal(parseChangeset(body('[]')), null);
  assert.equal(parseChangeset(body(null)), null);
  assert.equal(parseChangeset(null), null);
  assert.equal(parseChangeset('{}'), null);
  assert.equal(parseChangeset([]), null);
  assert.equal(parseChangeset(body([null])), null);
  assert.equal(parseChangeset(body([[]])), null);
  assert.equal(parseChangeset(body([goodUpdate], { schema: '' })), null);
  assert.equal(parseChangeset(body([goodUpdate], { table: 'x'.repeat(65) })), null);
  assert.equal(parseChangeset(body([goodUpdate], { schema: 5 })), null);
  assert.ok(parseChangeset(body([goodUpdate], { table: 'x'.repeat(64) })));
  assert.equal(parseChangeset(body([{ ...goodUpdate, set: { ['c'.repeat(65)]: 'x' } }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, set: { '': 'x' } }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, key: {} }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, key: [1] }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, set: null }])), null);
  assert.equal(parseChangeset(body([{ op: 'insert' }])), null);
  assert.equal(parseChangeset(body([{ op: 'delete' }])), null);
  assert.equal(parseChangeset(body([goodUpdate], { dryRun: 'yes' })), null);
  assert.equal(parseChangeset(body([goodUpdate], { confirmed: 1 })), null);
  assert.deepEqual(parseChangeset(body([goodUpdate], { dryRun: true, confirmed: false })), {
    schema: 's', table: 't', changes: [goodUpdate], dryRun: true, confirmed: false,
  });
  // an empty `changes` parses (planChangeset owns that refusal)
  assert.deepEqual(parseChangeset(body([])), { schema: 's', table: 't', changes: [] });
});

test('parse: a console tabId is kept when it is a plain id, else the body is refused', () => {
  assert.deepEqual(parseChangeset(body([goodUpdate], { tabId: 'c1-ab-9' })), { schema: 's', table: 't', changes: [goodUpdate], tabId: 'c1-ab-9' });
  for (const tabId of ['../x', '', 'a'.repeat(65), 'a b', 7, null]) {
    assert.equal(parseChangeset(body([goodUpdate], { tabId })), null, `tabId ${JSON.stringify(tabId)}`);
  }
});

test('parse: unknown keys are refused at every level (onlyKeys)', () => {
  assert.equal(parseChangeset(body([goodUpdate], { extra: 1 })), null, 'body');
  assert.equal(parseChangeset(body([{ ...goodUpdate, values: { name: 'x' } }])), null, 'update');
  assert.equal(parseChangeset(body([{ op: 'insert', values: { name: 'x' }, key: { id: 1 } }])), null, 'insert');
  assert.equal(parseChangeset(body([{ op: 'delete', key: { id: 1 }, set: {} }])), null, 'delete');
  assert.equal(parseChangeset(body([{ op: 'delete', key: { id: 1 }, original: undefined }])), null, 'delete with an undefined extra');
  assert.ok(parseChangeset(body([{ op: 'delete', key: { id: 1 } }], { dryRun: false, confirmed: true })));
  assert.ok(parseChangeset(body([{ op: 'insert', values: {} }])));
});

test('parse: names count characters, not UTF-16 units (emoji)', () => {
  const emoji64 = '🦊'.repeat(64);
  assert.ok(parseChangeset(body([goodUpdate], { table: emoji64 })));
  assert.equal(parseChangeset(body([goodUpdate], { table: '🦊'.repeat(65) })), null);
  assert.ok(parseChangeset(body([{ ...goodUpdate, set: { [emoji64]: '🦊' }, original: { [emoji64]: '🐻' } }])));
});

test('parse: a lone surrogate is refused (it would be written as U+FFFD)', () => {
  assert.equal(parseChangeset(body([{ ...goodUpdate, set: { name: 'a\ud800b' } }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, original: { name: '\udc00' } }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, key: { id: 'x\ud83d' } }])), null);
  assert.equal(parseChangeset(body([{ op: 'insert', values: { ['n\ud800']: 'x' } }])), null);
  assert.equal(parseChangeset(body([goodUpdate], { table: 't\udfff' })), null);
  // a well-formed pair is fine
  assert.ok(parseChangeset(body([{ ...goodUpdate, set: { name: '\ud83e\udd8a' } }])));
});

test('parse: an integer past 2^53 in a key or original is refused (it was already rounded)', () => {
  assert.equal(parseChangeset(body([{ op: 'delete', key: { id: 9007199254740993 } }])), null);
  assert.equal(parseChangeset(body([{ op: 'delete', key: { id: 1e21 } }])), null);
  assert.equal(parseChangeset(body([{ ...goodUpdate, original: { name: -9007199254740993 } }])), null);
  assert.ok(parseChangeset(body([{ op: 'delete', key: { id: 9007199254740991 } }])));
  assert.ok(parseChangeset(body([{ op: 'delete', key: { id: '9007199254740993' } }])));
});

test('parse: __proto__ stays an own data property and fails the PK check', () => {
  const raw = JSON.parse('{"schema":"s","table":"t","changes":[{"op":"delete","key":{"__proto__":{"id":1}}}]}');
  assert.equal(parseChangeset(raw), null, 'an object value under __proto__ is still an object value');
  const raw2 = JSON.parse('{"schema":"s","table":"t","changes":[{"op":"delete","key":{"__proto__":"1"}},{"op":"update","key":{"id":1},"set":{"__proto__":"x"},"original":{"__proto__":"y"}}]}');
  const parsed = parseChangeset(raw2);
  assert.ok(parsed);
  const del = parsed.changes[0] as Extract<DbRowChange, { op: 'delete' }>;
  assert.ok(Object.hasOwn(del.key, '__proto__'));
  assert.equal(Object.getPrototypeOf(del.key), Object.prototype);
  assert.equal(({} as Record<string, unknown>).id, undefined, 'no prototype was touched');
  refused(planChangeset(parsed, users), 400, KEY_ERROR);
  // the update alone: `__proto__` is not a column of the table
  refused(planChangeset({ ...parsed, changes: [parsed.changes[1]] }, users), 400, 'Unknown column: __proto__.');
});

test('parse: the request is copied, not aliased', () => {
  const input = body([{ op: 'insert', values: { name: 'a' } }]);
  const parsed = parseChangeset(input);
  assert.ok(parsed);
  (input.changes as Array<{ values: Record<string, string> }>)[0].values.name = 'changed';
  assert.deepEqual(parsed.changes[0], { op: 'insert', values: { name: 'a' } });
});

// ---------------------------------------------------------------- refusals

test('refusal: no primary key', () => {
  refused(planChangeset(req([{ op: 'delete', key: { id: 1 } }]), table([col('id', 'int'), col('n', 'text')])), 409,
    'This table has no primary key, so its rows can’t be edited.');
});

test('refusal: binary primary key', () => {
  for (const t of ['binary(16)', 'varbinary(32)', 'BINARY(16)', 'bit(8)']) {
    refused(planChangeset(req([{ op: 'delete', key: { id: 'aa' } }]), table([pk('id', t), col('n', 'text')])), 409,
      'This table’s primary key is binary, so its rows can’t be edited here.');
  }
  // one binary column of a composite key is enough
  refused(planChangeset(req([{ op: 'delete', key: { a: 1, b: 'x' } }]), table([pk('a'), pk('b', 'varbinary(8)')])), 409,
    'This table’s primary key is binary, so its rows can’t be edited here.');
});

test('a ? in a name is refused', () => {
  const change: DbRowChange = { op: 'update', key: { id: 1 }, set: { name: 'x' }, original: { name: 'y' } };
  refused(planChangeset(req([change], { table: 'a?b' }), users), 409, Q_ERROR);
  refused(planChangeset(req([change], { schema: 's?' }), users), 409, Q_ERROR);
  // a column the request doesn't even touch
  refused(planChangeset(req([change]), table([...users.columns, col('c?', 'text')])), 409, Q_ERROR);
  refused(planChangeset(req([{ op: 'insert', values: {} }]), table([pk('id?')])), 409, Q_ERROR);
});

test('refusal: non-transactional engine', () => {
  const del: DbRowChange[] = [{ op: 'delete', key: { id: 1 } }];
  refused(planChangeset(req(del), table(users.columns, 'MyISAM')), 409,
    'This table’s engine (MyISAM) can’t roll back a failed submit, so its rows can’t be edited here.');
  refused(planChangeset(req(del), table(users.columns, null)), 409,
    'This table’s engine (unknown) can’t roll back a failed submit, so its rows can’t be edited here.');
  refused(planChangeset(req(del), table(users.columns, 'MEMORY')), 409,
    'This table’s engine (MEMORY) can’t roll back a failed submit, so its rows can’t be edited here.');
  assert.equal(isTransactionalEngine('InnoDB'), true);
  assert.equal(isTransactionalEngine('innodb'), true);
  assert.equal(isTransactionalEngine('ndbcluster'), true);
  assert.equal(isTransactionalEngine('NDBCLUSTER'), true);
  assert.equal(isTransactionalEngine('Aria'), false);
  assert.equal(isTransactionalEngine('CSV'), false);
  assert.equal(isTransactionalEngine(' InnoDB'), false);
  assert.equal(isTransactionalEngine(''), false);
  assert.equal(isTransactionalEngine(null), false);
});

test('refusal: table checks come before change checks', () => {
  refused(planChangeset(req([]), table([col('id', 'int')])), 409, 'This table has no primary key, so its rows can’t be edited.');
  refused(planChangeset(req([], { table: '?' }), users), 409, Q_ERROR);
});

test('refusal: empty or too many changes', () => {
  refused(planChangeset(req([]), users), 400, 'There are no changes to submit.');
  const many: DbRowChange[] = Array.from({ length: MAX_CHANGES_PER_SUBMIT + 1 }, () => ({ op: 'insert', values: {} }));
  refused(planChangeset(req(many), users), 400, 'A submit can hold at most 5000 changes.');
  assert.equal(ok(planChangeset(req(many.slice(1)), users)).length, MAX_CHANGES_PER_SUBMIT);
});

test('refusal: the key must be the whole primary key, never NULL', () => {
  const two = table([pk('a'), pk('b', 'varchar(10)'), col('n', 'text')]);
  const cases: Array<Record<string, string | number | null>> = [
    { a: 1 }, // partial
    { a: 1, b: 'x', n: 'extra' }, // extra column
    { a: 1, c: 'x' }, // wrong column
    { a: 1, b: null }, // NULL key value
    { A: 1, b: 'x' }, // names are exact
  ];
  for (const key of cases) {
    refused(planChangeset(req([{ op: 'delete', key }]), two), 400, KEY_ERROR);
    refused(planChangeset(req([{ op: 'update', key, set: { n: 'v' }, original: { n: 'o' } }]), two), 400, KEY_ERROR);
  }
  // the bad key is in the second change: still refused, nothing planned
  refused(planChangeset(req([{ op: 'delete', key: { a: 1, b: 'x' } }, { op: 'delete', key: { a: 2 } }]), two), 400, KEY_ERROR);
  // inherited names are not keys
  const proto = table([pk('constructor'), col('n', 'text')]);
  refused(planChangeset(req([{ op: 'delete', key: {} }]), proto), 400, KEY_ERROR);
  ok(planChangeset(req([{ op: 'delete', key: { constructor: 1 } }]), proto));
});

test('refusal: unknown column', () => {
  refused(planChangeset(req([upd({ id: 1 }, { nope: 'x' })]), users), 400, 'Unknown column: nope.');
  refused(planChangeset(req([{ op: 'insert', values: { name: 'a', toString: 'x' } }]), users), 400, 'Unknown column: toString.');
  refused(planChangeset(req([{ op: 'insert', values: { NAME: 'a' } }]), users), 400, 'Unknown column: NAME.');
});

test('refusal: generated column', () => {
  refused(planChangeset(req([upd({ id: 1 }, { full: 'x' })]), users), 400, 'full is a generated column, so it can’t be set.');
  refused(planChangeset(req([{ op: 'insert', values: { full: null } }]), users), 400, 'full is a generated column, so it can’t be set.');
});

test('refusal: binary column', () => {
  refused(planChangeset(req([upd({ id: 1 }, { pic: 'ff00' })]), users), 400, 'pic holds binary data, which can’t be edited here.');
  refused(planChangeset(req([{ op: 'insert', values: { pic: null } }]), users), 400, 'pic holds binary data, which can’t be edited here.');
  const geo = table([pk('id'), col('loc', 'point'), col('b', 'bit(1)')]);
  refused(planChangeset(req([{ op: 'insert', values: { loc: 'POINT(1 1)' } }]), geo), 400, 'loc holds binary data, which can’t be edited here.');
});

test('refusal: update shape (empty set, original keys ≠ set keys)', () => {
  refused(planChangeset(req([{ op: 'update', key: { id: 1 }, set: {}, original: {} }]), users), 400, PARSE_ERROR);
  refused(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { name: 'x' }, original: {} }]), users), 400, PARSE_ERROR);
  refused(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { name: 'x' }, original: { name: 'a', bio: 'b' } }]), users), 400, PARSE_ERROR);
  refused(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { name: 'x' }, original: { bio: 'b' } }]), users), 400, PARSE_ERROR);
  // the PK's own original must agree with the key it names
  refused(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { id: '2' }, original: { id: 3 } }]), users), 400, PARSE_ERROR);
});

test('refusal: the same row in two changes', () => {
  const dup = 'A row appears in more than one change.';
  refused(planChangeset(req([upd({ id: 1 }, { name: 'a' }), upd({ id: 1 }, { bio: 'b' })]), users), 400, dup);
  // delete plus update on the same row
  refused(planChangeset(req([{ op: 'delete', key: { id: 1 } }, upd({ id: 1 }, { name: 'a' })]), users), 400, dup);
  refused(planChangeset(req([{ op: 'delete', key: { id: 1 } }, { op: 'delete', key: { id: 1 } }]), users), 400, dup);
  // 7 and '7' name the same row
  refused(planChangeset(req([{ op: 'delete', key: { id: 7 } }, upd({ id: '7' }, { name: 'a' })]), users), 400, dup);
  // composite keys: key order in the object doesn't matter
  const two = table([pk('a'), pk('b', 'varchar(9)')]);
  refused(planChangeset(req([{ op: 'delete', key: { a: 1, b: 'x' } }, { op: 'delete', key: { b: 'x', a: 1 } }]), two), 400, dup);
  // …and values that only concatenate alike are different rows
  ok(planChangeset(req([{ op: 'delete', key: { a: 1, b: '2,x' } }, { op: 'delete', key: { a: 12, b: 'x' } }]), table([pk('a', 'varchar(9)'), pk('b', 'varchar(9)')])));
  ok(planChangeset(req([{ op: 'delete', key: { a: '1', b: '"' } }, { op: 'delete', key: { a: '1"', b: '' } }]), table([pk('a', 'varchar(9)'), pk('b', 'varchar(9)')])));
  // inserts name no key: two identical inserts are two rows
  assert.equal(ok(planChangeset(req([{ op: 'insert', values: { name: 'a' } }, { op: 'insert', values: { name: 'a' } }]), users)).length, 2);
});

test('refusal order within changes: key before unknown before generated before binary before shape before duplicates', () => {
  const later = [upd({ id: 2 }, { nope: 'x' }), { op: 'delete', key: {} } as DbRowChange];
  refused(planChangeset(req(later), users), 400, KEY_ERROR);
  refused(planChangeset(req([upd({ id: 2 }, { pic: 'x' }), upd({ id: 3 }, { nope: 'x' })]), users), 400, 'Unknown column: nope.');
  refused(planChangeset(req([upd({ id: 2 }, { pic: 'x' }), upd({ id: 3 }, { full: 'x' })]), users), 400, 'full is a generated column, so it can’t be set.');
  refused(planChangeset(req([upd({ id: 1 }, { name: 'x' }), upd({ id: 1 }, { pic: 'x' })]), users), 400, 'pic holds binary data, which can’t be edited here.');
});

// ---------------------------------------------------------------- shapes

test('shape: composite key and a backtick in a column name', () => {
  const t = table([pk('a'), pk('b', 'varchar(5)'), col('we`ird', 'varchar(10)')]);
  const [s] = ok(planChangeset(req([{ op: 'update', key: { b: 'k', a: 1 }, set: { 'we`ird': 'new' }, original: { 'we`ird': 'orig' } }]), t));
  assert.deepEqual(s, {
    change: 0, op: 'update',
    sql: 'UPDATE `s`.`t` SET `we``ird` = ? WHERE `a` = ? AND `b` = ? AND `we``ird` <=> ?',
    params: ['new', '1', 'k', 'orig'],
  });
});

test('shape: no optimistic check for float, double, real or json', () => {
  const t = table([pk('id'), col('f', 'float'), col('d', 'double unsigned'), col('r', 'REAL'), col('j', 'json'), col('ts', 'datetime(3)')]);
  const [s] = ok(planChangeset(req([{
    op: 'update', key: { id: 1 },
    set: { ts: '2024-01-02 03:04:05.123', j: '{"a": 1}', r: '1.5', d: '2.5', f: '0.1' },
    original: { ts: null, j: '{}', r: 1, d: 2, f: 0.1 },
  }]), t));
  assert.equal(s.sql, 'UPDATE `s`.`t` SET `f` = ?, `d` = ?, `r` = ?, `j` = ?, `ts` = ? WHERE `id` = ? AND `ts` <=> ?');
  assert.deepEqual(s.params, ['0.1', '2.5', '1.5', '{"a": 1}', '2024-01-02 03:04:05.123', '1', null]);
});

test('shape: decimal, bigint and text keep the optimistic check; NULL original compares NULL-safe', () => {
  const t = table([pk('id', 'bigint unsigned'), col('n', 'decimal(10,2)'), col('t', 'varchar(9)')]);
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: '18446744073709551615' }, set: { n: '0.10', t: null }, original: { n: '0.1', t: null } }]), t));
  assert.equal(s.sql, 'UPDATE `s`.`t` SET `n` = ?, `t` = ? WHERE `id` = ? AND `n` <=> ? AND `t` <=> ?');
  assert.deepEqual(s.params, ['0.10', null, '18446744073709551615', '0.1', null]);
});

test('shape: editing the primary key uses the old key in WHERE', () => {
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: 5 }, set: { id: '6', name: 'n' }, original: { id: 5, name: 'o' } }]), users));
  assert.equal(s.sql, 'UPDATE `s`.`t` SET `id` = ?, `name` = ? WHERE `id` = ? AND `name` <=> ?');
  assert.deepEqual(s.params, ['6', 'n', '5', 'o']);
  // original id given as a string of the same key is fine
  ok(planChangeset(req([{ op: 'update', key: { id: 5 }, set: { id: '6' }, original: { id: '5' } }]), users));
});

test('shape: inserts', () => {
  const [empty] = ok(planChangeset(req([{ op: 'insert', values: {} }]), users));
  assert.deepEqual(empty, { change: 0, op: 'insert', sql: 'INSERT INTO `s`.`t` () VALUES ()', params: [] });
  // omits the auto-increment id; columns follow the table, not the request
  const [s] = ok(planChangeset(req([{ op: 'insert', values: { bio: null, name: 'n' } }]), users));
  assert.equal(s.sql, 'INSERT INTO `s`.`t` (`name`, `bio`) VALUES (?, ?)');
  assert.deepEqual(s.params, ['n', null]);
  // an explicit id is allowed too
  const [withId] = ok(planChangeset(req([{ op: 'insert', values: { id: '9', name: '' } }]), users));
  assert.equal(withId.sql, 'INSERT INTO `s`.`t` (`id`, `name`) VALUES (?, ?)');
  assert.deepEqual(withId.params, ['9', '']);
});

test('shape: delete by the whole key only', () => {
  const t = table([pk('b', 'varchar(3)'), col('x', 'text'), pk('a')]);
  const [s] = ok(planChangeset(req([{ op: 'delete', key: { a: 2, b: 'z' } }]), t));
  assert.deepEqual(s, { change: 0, op: 'delete', sql: 'DELETE FROM `s`.`t` WHERE `b` = ? AND `a` = ?', params: ['z', '2'] });
});

test('order: deletes, updates, inserts; change keeps the request index', () => {
  const plan = planChangeset(req([
    { op: 'insert', values: { name: 'i0' } },
    upd({ id: 1 }, { name: 'u1' }),
    { op: 'delete', key: { id: 2 } },
    { op: 'insert', values: { name: 'i3' } },
    { op: 'delete', key: { id: 4 } },
    upd({ id: 5 }, { name: 'u5' }),
  ]), users);
  const st = ok(plan);
  assert.deepEqual(st.map((s) => [s.op, s.change]), [['delete', 2], ['delete', 4], ['update', 1], ['update', 5], ['insert', 0], ['insert', 3]]);
  assert.deepEqual((plan as Extract<ChangesetPlan, { ok: true }>).counts, { updates: 2, inserts: 2, deletes: 2 });
});

test('literal strings reach params unchanged', () => {
  const t = table([pk('id', 'bigint'), col('n', 'decimal(5,2)'), col('d', 'datetime(3)'), col('j', 'json'), col('e', 'text')]);
  const values = { id: '9007199254740993', n: '0.10', d: '2024-01-02 03:04:05.123', j: '{"a": 1}', e: '🦊 é\u0000\n' };
  const [ins] = ok(planChangeset(req([{ op: 'insert', values }]), t));
  assert.deepEqual(ins.params, Object.values(values));
  for (const p of ins.params) assert.equal(typeof p, 'string');
  const [u] = ok(planChangeset(req([{ op: 'update', key: { id: '9007199254740993' }, set: { n: '0.10' }, original: { n: '0.1' } }]), t));
  assert.deepEqual(u.params, ['0.10', '9007199254740993', '0.1']);
});

test('the string NULL is not NULL', () => {
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { name: 'NULL', bio: null }, original: { name: null, bio: 'NULL' } }]), users));
  assert.deepEqual(s.params, ['NULL', null, '1', null, 'NULL']);
  assert.equal(displaySql(s), "UPDATE `s`.`t` SET `name` = 'NULL', `bio` = NULL WHERE `id` = '1' AND `name` <=> NULL AND `bio` <=> 'NULL'");
});

test('a huge value passes through as one param', () => {
  const big = 'x'.repeat(4 * 1024 * 1024);
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { bio: big }, original: { bio: big.slice(1) } }]), users));
  assert.equal(s.sql.length < 200, true);
  assert.equal(s.params[0], big);
});

// ---------------------------------------------------------------- injection

test('values never reach the SQL text; only names do, through quoteIdent', () => {
  const nasty = ["'; DROP TABLE t; --", '`) OR 1=1 -- ', '\\', "\\'", '?', '??', '%s', '/*', '\u0000', '🦊'];
  const t = table([pk('id', 'varchar(64)'), col('name', 'text'), col('bio', 'text')]);
  for (const v of nasty) {
    const st = ok(planChangeset(req([
      { op: 'delete', key: { id: v } },
      { op: 'update', key: { id: `${v}2` }, set: { name: v }, original: { name: v } },
      { op: 'insert', values: { id: v, bio: v } },
    ]), t));
    for (const s of st) {
      assert.equal(s.sql.includes(v) && !/^[?`]+$/.test(v), false, `${JSON.stringify(v)} leaked into ${s.sql}`);
      // every placeholder is a lone `?` and their count equals the params
      assert.equal((s.sql.match(/\?/g) ?? []).length, s.params.length);
      assert.equal(/\?\?/.test(s.sql), false);
    }
  }
});

test('a hostile column name is quoted, never executed', () => {
  const name = 'x` = 1; DROP TABLE t; -- ';
  const t = table([pk('id'), col(name, 'text')]);
  const [s] = ok(planChangeset(req([{ op: 'insert', values: { [name]: 'v' } }]), t));
  assert.equal(s.sql, 'INSERT INTO `s`.`t` (`x`` = 1; DROP TABLE t; -- `) VALUES (?)');
  const [u] = ok(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { [name]: 'v' }, original: { [name]: 'o' } }], { schema: 'a`b', table: '`' }), t));
  assert.equal(u.sql, 'UPDATE `a``b`.```` SET `x`` = 1; DROP TABLE t; -- ` = ? WHERE `id` = ? AND `x`` = 1; DROP TABLE t; -- ` <=> ?');
});

test('a ? in a value never shifts a param', () => {
  const t = table([pk('id', 'varchar(9)'), col('a', 'text'), col('b', 'text')]);
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: '?' }, set: { a: '?', b: 'b?' }, original: { a: '??', b: null } }]), t));
  assert.equal(displaySql(s), "UPDATE `s`.`t` SET `a` = '?', `b` = 'b?' WHERE `id` = '?' AND `a` <=> '??' AND `b` <=> NULL");
});

test('displaySql is what mysql2 sends', () => {
  const [s] = ok(planChangeset(req([{ op: 'update', key: { id: 3 }, set: { name: "O'Brien", bio: 'C:\\path' }, original: { name: null, bio: "\\'" } }]), users));
  const shown = displaySql(s);
  assert.equal(shown, format(s.sql, s.params));
  assert.equal(shown, "UPDATE `s`.`t` SET `name` = 'O\\'Brien', `bio` = 'C:\\\\path' WHERE `id` = '3' AND `name` <=> NULL AND `bio` <=> '\\\\\\''");
  const [ins] = ok(planChangeset(req([{ op: 'insert', values: {} }]), users));
  assert.equal(displaySql(ins), 'INSERT INTO `s`.`t` () VALUES ()');
});

test('numeric keys and originals bind as text, so a number never matches several rows', () => {
  // VARCHAR PK: `id = 5` would match '5', '05', ' 5' and '5x'; `id = '5'` matches only '5'.
  const t = table([pk('id', 'varchar(10)'), col('name', 'varchar(9)'), col('n', 'int')]);
  const st = ok(planChangeset(req([
    { op: 'delete', key: { id: 5 } },
    { op: 'update', key: { id: 6 }, set: { name: 'x', n: '8' }, original: { name: 0, n: 7 } },
    { op: 'update', key: { id: 0.5 }, set: { name: 'y' }, original: { name: -1.25 } },
  ]), t));
  for (const s of st) for (const p of s.params) assert.ok(p === null || typeof p === 'string', `${String(p)} is ${typeof p}`);
  assert.deepEqual(st.map((s) => s.params), [['5'], ['x', '8', '6', '0', '7'], ['y', '0.5', '-1.25']]);
  // the SQL mysql2 sends quotes them (a real format probe, not a string we built)
  assert.equal(format(st[0].sql, st[0].params), "DELETE FROM `s`.`t` WHERE `id` = '5'");
  assert.equal(format(st[1].sql, st[1].params), "UPDATE `s`.`t` SET `name` = 'x', `n` = '8' WHERE `id` = '6' AND `name` <=> '0' AND `n` <=> '7'");
  assert.equal(format(st[2].sql, st[2].params), "UPDATE `s`.`t` SET `name` = 'y' WHERE `id` = '0.5' AND `name` <=> '-1.25'");
  // a BIGINT key stays exact text, never through Number()
  const big = table([pk('id', 'bigint unsigned'), col('v', 'text')]);
  const [d] = ok(planChangeset(req([{ op: 'delete', key: { id: '18446744073709551615' } }]), big));
  assert.equal(format(d.sql, d.params), "DELETE FROM `s`.`t` WHERE `id` = '18446744073709551615'");
  // NULL originals stay NULL (not the text 'null')
  const [u] = ok(planChangeset(req([{ op: 'update', key: { id: 1 }, set: { v: 'a' }, original: { v: null } }]), big));
  assert.deepEqual(u.params, ['a', '1', null]);
});
