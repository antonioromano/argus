import { describe, it, expect } from 'vitest';
import Papa from 'papaparse';
import type { DbResultColumn } from '@argus/shared';
import { canCopyAsUpdate, columnNames, formatCopy, quoteIdent, type CopyInput } from './copyFormats.js';

const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 'app', table: 'users', tableAlias: 'users', orgName: name, primaryKey: false, numeric: false, ...over,
});
const text = (...names: string[]) => names.map((n) => col(n, { table: '', tableAlias: '', orgName: '', schema: '' }));
const input = (columns: DbResultColumn[], rows: CopyInput['rows'], headers = true): CopyInput => ({ columns, rows, headers });

const tricky = ['a,b', 'q"q', 'l1\nl2', 't\tt', '', null];
const trickyCols = text('c1', 'c2', 'c3', 'c4', 'c5', 'c6');

describe('escaping round-trips through papaparse', () => {
  for (const [format, delimiter] of [['csv', ','], ['tsv', '\t']] as const) {
    it(format, () => {
      const out = formatCopy(format, input(trickyCols, [tricky, tricky]));
      const parsed = Papa.parse<string[]>(out, { delimiter });
      expect(parsed.errors).toEqual([]);
      const expected = tricky.map((v) => v ?? '');
      expect(parsed.data).toEqual([['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], expected, expected]);
    });
  }
});

describe('headers', () => {
  const cols = text('a', 'b');
  const rows = [[1, 'x']];
  it('TSV and CSV with and without the header row', () => {
    expect(formatCopy('tsv', input(cols, rows))).toBe('a\tb\n1\tx');
    expect(formatCopy('tsv', input(cols, rows, false))).toBe('1\tx');
    expect(formatCopy('csv', input(cols, rows))).toBe('a,b\n1,x');
    expect(formatCopy('csv', input(cols, rows, false))).toBe('1,x');
  });

  it('JSON as objects with headers, arrays without', () => {
    expect(JSON.parse(formatCopy('json', input(cols, rows)))).toEqual([{ a: 1, b: 'x' }]);
    expect(JSON.parse(formatCopy('json', input(cols, rows, false)))).toEqual([[1, 'x']]);
  });

  it('lines: one row per line, tab-joined, NULL spelled out', () => {
    expect(formatCopy('lines', input(cols, [[1, null], ['y', 'z']], false))).toBe('1\tNULL\ny\tz');
    expect(formatCopy('lines', input(cols, [[1, null]]))).toBe('a\tb\n1\tNULL');
  });
});

describe('value rules', () => {
  const cols = text('a', 'b', 'c');
  const rows: CopyInput['rows'] = [[null, '', { binaryHex: '0xdead' }]];
  it('NULL is empty in TSV, CSV and Markdown; null in JSON', () => {
    expect(formatCopy('tsv', input(cols, rows, false))).toBe('\t\t0xdead');
    expect(formatCopy('csv', input(cols, rows, false))).toBe(',,0xdead');
    expect(formatCopy('markdown', input(cols, rows))).toBe('| a | b | c |\n| --- | --- | --- |\n|  |  | 0xdead |');
    expect(JSON.parse(formatCopy('json', input(cols, rows)))).toEqual([{ a: null, b: '', c: '0xdead' }]);
  });

  it('keeps BIGINT and DECIMAL strings exact in JSON', () => {
    expect(formatCopy('json', input(text('n'), [['9007199254740993']]))).toContain('"9007199254740993"');
  });
});

describe('markdown', () => {
  it('escapes pipes and newlines', () => {
    const out = formatCopy('markdown', input(text('x|y'), [['a|b'], ['l1\nl2'], ['r1\r\nr2']]));
    expect(out).toBe('| x\\|y |\n| --- |\n| a\\|b |\n| l1<br>l2 |\n| r1<br>r2 |');
  });

  it('without headers is the body rows only', () => {
    expect(formatCopy('markdown', input(text('a'), [['1']], false))).toBe('| 1 |');
  });
});

describe('json', () => {
  it('suffixes duplicate column names', () => {
    const out = JSON.parse(formatCopy('json', input(text('id', 'id', 'id', 'id_2'), [[1, 2, 3, 4]])));
    expect(out).toEqual([{ id: 1, id_2: 2, id_3: 3, id_2_2: 4 }]);
  });
});

describe('sql formats quote identifiers and values', () => {
  const t = (name: string, over: Partial<DbResultColumn> = {}) => col(name, { schema: 'my db', table: 'we`ird', tableAlias: 'w', ...over });
  const cols = [
    t('id', { primaryKey: true, numeric: true, type: 'BIGINT' }),
    t('name'),
    t('note'),
    t('blob', { type: 'BLOB' }),
    t('code'),
  ];
  const rows: CopyInput['rows'] = [
    ['9007199254740993', "O'Brien", 'back\\slash', { binaryHex: '0xCAFE' }, '9007199254740993'],
    [2, null, '', { binaryHex: '' }, '7'],
  ];

  it('INSERT, one per row, into the one source table', () => {
    expect(formatCopy('sql-insert', input(cols, rows))).toBe([
      "INSERT INTO `my db`.`we``ird` (`id`, `name`, `note`, `blob`, `code`) VALUES (9007199254740993, 'O''Brien', 'back\\\\slash', 0xCAFE, '9007199254740993');",
      "INSERT INTO `my db`.`we``ird` (`id`, `name`, `note`, `blob`, `code`) VALUES (2, NULL, '', X'', '7');",
    ].join('\n'));
  });

  it('INSERT into `result` when columns come from several tables or none', () => {
    const mixed = [col('a'), col('b', { table: 'orders', tableAlias: 'orders' })];
    expect(formatCopy('sql-insert', input(mixed, [[1, 2]]))).toBe("INSERT INTO `result` (`a`, `b`) VALUES ('1', '2');");
    const computed = [col('n', { table: '', tableAlias: '', orgName: '', schema: '', numeric: true })];
    expect(formatCopy('sql-insert', input(computed, [[3]]))).toBe('INSERT INTO `result` (`n`) VALUES (3);');
  });

  it('INSERT uses the real column name under an alias', () => {
    expect(formatCopy('sql-insert', input([col('user_name', { orgName: 'name' })], [['x']]))).toBe("INSERT INTO `app`.`users` (`name`) VALUES ('x');");
  });

  it('quotes a numeric-looking value that is not a number literal in a numeric column', () => {
    expect(formatCopy('sql-insert', input([col('n', { numeric: true })], [['1); DROP TABLE x; --']]))).toBe("INSERT INTO `app`.`users` (`n`) VALUES ('1); DROP TABLE x; --');");
  });

  it('UPDATE sets the non-key columns where the key matches', () => {
    expect(formatCopy('sql-update', input(cols, rows.slice(0, 1)))).toBe(
      "UPDATE `my db`.`we``ird` SET `name` = 'O''Brien', `note` = 'back\\\\slash', `blob` = 0xCAFE, `code` = '9007199254740993' WHERE `id` = 9007199254740993;",
    );
  });

  it('UPDATE joins a composite key with AND', () => {
    const c = [col('a', { primaryKey: true, numeric: true }), col('b', { primaryKey: true }), col('v')];
    expect(formatCopy('sql-update', input(c, [[1, 'k', null]]))).toBe("UPDATE `app`.`users` SET `v` = NULL WHERE `a` = 1 AND `b` = 'k';");
  });
});

describe('canCopyAsUpdate', () => {
  it('true for one table with a key column and something to set', () => {
    expect(canCopyAsUpdate([col('id', { primaryKey: true }), col('name')])).toBe(true);
  });

  it('false for a join (two tables)', () => {
    expect(canCopyAsUpdate([col('id', { primaryKey: true }), col('total', { table: 'orders', tableAlias: 'orders' })])).toBe(false);
  });

  it('false for a self-join (one table, two aliases)', () => {
    expect(canCopyAsUpdate([col('id', { primaryKey: true, tableAlias: 'a' }), col('name', { tableAlias: 'b' })])).toBe(false);
  });

  it('false without a key column', () => {
    expect(canCopyAsUpdate([col('name'), col('email')])).toBe(false);
  });

  it('false for computed columns, nothing to set, or a column twice', () => {
    expect(canCopyAsUpdate(text('a'))).toBe(false);
    expect(canCopyAsUpdate([col('id', { primaryKey: true })])).toBe(false);
    expect(canCopyAsUpdate([col('id', { primaryKey: true }), col('name'), col('name2', { orgName: 'name' })])).toBe(false);
    expect(canCopyAsUpdate([])).toBe(false);
  });
});

describe('columnNames', () => {
  it('joins the result names with newlines', () => {
    expect(columnNames([col('id'), col('user_name', { orgName: 'name' })])).toBe('id\nuser_name');
  });
});

describe('quoteIdent', () => {
  it('backticks a name and doubles backticks inside, like the server', () => {
    expect(quoteIdent('a')).toBe('`a`');
    expect(quoteIdent('we`ird')).toBe('`we``ird`');
    expect(() => quoteIdent('')).toThrow();
    expect(() => quoteIdent('x'.repeat(65))).toThrow();
  });
});
