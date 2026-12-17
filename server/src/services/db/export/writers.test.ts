import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, access } from 'fs/promises';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import v8 from 'v8';
import vm from 'vm';
import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import ExcelJS from 'exceljs';
import type { DbExportOptions, DbResultColumn } from '@argus/shared';
import { openWriter, validDelimiters, XLSX_MAX_ROWS, XLSX_MAX_CELL_CHARS, type ExportValue } from './writers.js';

/*
 * The fixture pins Copy (client/src/app/database/copyFormats.ts) and these writers to the same
 * text: an export of a result reads the same as copying it, plus a final newline.
 */
const fixture = JSON.parse(readFileSync(new URL('../../../../../shared/test-fixtures/db-copy-export-parity.json', import.meta.url), 'utf8')) as {
  columns: DbResultColumn[];
  rows: (string | number | null | { binaryHex: string })[][];
  expected: Record<string, string>;
};
const rows: ExportValue[][] = fixture.rows.map((row) =>
  row.map((v) => (v !== null && typeof v === 'object' ? Buffer.from(v.binaryHex.replace(/^0x/, ''), 'hex') : v)),
);

const opts = (over: Partial<DbExportOptions> = {}): DbExportOptions => ({
  // Copy never escapes formulas, so the parity fixture runs with escaping off.
  format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: false, ...over,
});

let dir = '';
let n = 0;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'argus-export-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

async function write(o: DbExportOptions, columns: DbResultColumn[], data: ExportValue[][], ext = o.format): Promise<string> {
  const file = path.join(dir, `out-${n++}.${ext}`);
  const w = openWriter(file, o);
  await w.begin(columns);
  for (const row of data) await w.row(row);
  await w.end();
  return file;
}
const text = async (o: DbExportOptions, columns = fixture.columns, data = rows) => readFile(await write(o, columns, data), 'utf8');
const exists = (file: string) => access(file).then(() => true, () => false);

const col = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VAR_STRING', schema: '', table: '', tableAlias: '', orgName: '', primaryKey: false, numeric: false, ...over,
});

describe('writers escape the same way as copy', () => {
  const formats = { csv: 'csv', tsv: 'tsv', markdown: 'markdown', json: 'json', 'sql-insert': 'sql' } as const;
  for (const [copyFormat, format] of Object.entries(formats)) {
    for (const headers of [true, false]) {
      it(`${format}${headers ? '' : ' without headers'}`, async () => {
        const expected = fixture.expected[`${copyFormat}${headers ? '' : ':noHeaders'}`];
        assert.equal(await text(opts({ format, headers })), expected + '\n');
      });
    }
  }
});

describe('text formats', () => {
  it('nullAs NULL spells NULL out in CSV, TSV and Markdown, leaving empty strings empty', async () => {
    const cols = [col('a'), col('b')];
    const data: ExportValue[][] = [[null, '']];
    assert.equal(await text(opts({ format: 'csv', nullAs: 'NULL' }), cols, data), 'a,b\nNULL,\n');
    assert.equal(await text(opts({ format: 'tsv', nullAs: 'NULL' }), cols, data), 'a\tb\nNULL\t\n');
    assert.equal(await text(opts({ format: 'markdown', nullAs: 'NULL', headers: false }), cols, data), '| NULL |  |\n');
    // JSON and SQL keep a real NULL whatever the option.
    assert.deepEqual(JSON.parse(await text(opts({ format: 'json', nullAs: 'NULL' }), cols, data)), [{ a: null, b: '' }]);
  });

  it('CSV takes its delimiter and quote character from the options', async () => {
    const cols = [col('a'), col('b')];
    const out = await text(opts({ format: 'csv', delimiter: ';', quote: "'" }), cols, [["x;y", "it's"], ['a,"b"', 'l1\nl2']]);
    assert.equal(out, "a;b\n'x;y';'it''s'\na,\"b\";'l1\nl2'\n");
  });

  it('dates iso changes DATETIME and TIMESTAMP values only', async () => {
    const cols = [col('d', { type: 'DATETIME' }), col('t', { type: 'TIMESTAMP' }), col('day', { type: 'DATE' }), col('s')];
    const value = '2024-01-02 03:04:05.123';
    const data: ExportValue[][] = [[value, '2024-01-02 03:04:05', '2024-01-02', value]];
    assert.equal(await text(opts({ format: 'csv', dates: 'iso', headers: false }), cols, data), `2024-01-02T03:04:05.123,2024-01-02T03:04:05,2024-01-02,${value}\n`);
    assert.equal(await text(opts({ format: 'csv', headers: false }), cols, data), `${value},2024-01-02 03:04:05,2024-01-02,${value}\n`);
  });

  it('JSON is one valid array, also when empty', async () => {
    assert.deepEqual(JSON.parse(await text(opts({ format: 'json' }))), JSON.parse(fixture.expected.json!));
    assert.equal(await text(opts({ format: 'json' }), fixture.columns, []), '[]\n');
  });

  it('JSON lines: one object per line, duplicate names suffixed; arrays without headers', async () => {
    const out = await text(opts({ format: 'jsonl' }), [col('id'), col('id')], [[1, 'x'], [2, null]]);
    assert.equal(out, '{"id":1,"id_2":"x"}\n{"id":2,"id_2":null}\n');
    const lines = (await text(opts({ format: 'jsonl', headers: false }))).trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines, JSON.parse(fixture.expected['json:noHeaders']!));
  });

  it('SQL with no source table inserts into `result`, and refuses a name SQL cannot hold', async () => {
    assert.equal(await text(opts({ format: 'sql' }), [col('n', { numeric: true })], [[3]]), 'INSERT INTO `result` (`n`) VALUES (3);\n');
    const w = openWriter(path.join(dir, 'bad.sql'), opts({ format: 'sql' }));
    await assert.rejects(w.begin([col('x'.repeat(65))]), /64/);
    await w.abort();
  });
});

describe('xlsx', () => {
  it('opens back with the same cell values', async () => {
    const file = await write(opts({ format: 'xlsx' }), fixture.columns, rows);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheet = wb.worksheets[0]!;
    const values = (r: number) => Array.from({ length: fixture.columns.length }, (_, i) => sheet.getRow(r).getCell(i + 1).value ?? null);
    assert.deepEqual(values(1), fixture.columns.map((c) => c.name));
    assert.deepEqual(values(2), [1, 'a,b', 'q"q', '0xcafe', '12.50']);
    assert.deepEqual(values(3), [2, 't\tt', 'l1\nl2', '0x', null]);
    // XML reads a CR LF line break back as LF (XML line-end normalization; Excel does the same).
    assert.deepEqual(values(4), ['9007199254740993', null, "O'Brien \\ a|b\nend", null, '-1e3']);
    assert.equal(sheet.rowCount, 4);
  });

  it('writes NULL as text when asked, and no header row without headers', async () => {
    const file = await write(opts({ format: 'xlsx', headers: false, nullAs: 'NULL' }), [col('a')], [[null]]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    assert.equal(wb.worksheets[0]!.getRow(1).getCell(1).value, 'NULL');
    assert.equal(wb.worksheets[0]!.rowCount, 1);
  });

  it('cuts values longer than Excel\'s 32,767-character cell limit and counts them', async () => {
    assert.equal(XLSX_MAX_CELL_CHARS, 32767);
    const file = path.join(dir, 'cut.xlsx');
    const w = openWriter(file, opts({ format: 'xlsx' }));
    const long = 'x'.repeat(40000);
    // A surrogate pair straddling the limit is dropped whole, never split.
    const emoji = 'y'.repeat(32766) + '\u{1F600}';
    await w.begin([col('a'), col('b')]);
    await w.row([long, 'short']);
    await w.row([emoji, Buffer.alloc(20000)]);
    await w.row(['x'.repeat(32767), null]);
    await w.end();
    assert.equal(w.changedCells(), 3);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheet = wb.worksheets[0]!;
    assert.equal(sheet.getRow(2).getCell(1).value, 'x'.repeat(32767));
    assert.equal(sheet.getRow(2).getCell(2).value, 'short');
    assert.equal(sheet.getRow(3).getCell(1).value, 'y'.repeat(32766));
    assert.equal(String(sheet.getRow(3).getCell(2).value).length, 32767);
    assert.equal(sheet.getRow(4).getCell(1).value, 'x'.repeat(32767));
  });

  it('text formats never cut', async () => {
    const file = path.join(dir, 'nocut.csv');
    const w = openWriter(file, opts());
    await w.begin([col('a')]);
    await w.row(['x'.repeat(40000)]);
    await w.end();
    assert.equal(w.changedCells(), 0);
    assert.equal((await readFile(file, 'utf8')).length, 'a\n'.length + 40000 + 1);
  });

  it('the row cap rejects the row past it', async () => {
    assert.equal(XLSX_MAX_ROWS, 1048575);
    const file = path.join(dir, 'cap.xlsx');
    const w = openWriter(file, opts({ format: 'xlsx' }), { xlsxMaxRows: 2 });
    await w.begin([col('a')]);
    await w.row(['1']);
    await w.row(['2']);
    await assert.rejects(w.row(['3']), { message: 'XLSX holds at most 1,048,575 rows. Export as CSV instead.' });
    await w.abort();
    assert.equal(await exists(file), false);
  });
});

describe('abort', () => {
  for (const format of ['csv', 'json', 'xlsx'] as const) {
    it(`removes the ${format} file`, async () => {
      const file = path.join(dir, `abort.${format}`);
      const w = openWriter(file, opts({ format }));
      await w.begin(fixture.columns);
      await w.row(rows[0]!);
      await w.abort();
      assert.equal(await exists(file), false);
    });
  }

  it('removes a file already finished', async () => {
    const file = await write(opts(), fixture.columns, rows);
    const w = openWriter(file, opts());
    await w.begin(fixture.columns);
    await w.abort();
    assert.equal(await exists(file), false);
  });
});

describe('write errors', () => {
  it('begin rejects when the file cannot be opened', async () => {
    const w = openWriter(path.join(dir, 'missing-dir', 'x.csv'), opts());
    await assert.rejects(w.begin(fixture.columns), /ENOENT/);
    await w.abort();
  });

  it('a big export waits for the disk (drain) and stays whole', async () => {
    const big = 'x'.repeat(10_000);
    const data: ExportValue[][] = Array.from({ length: 300 }, (_, i) => [i, big]);
    const out = await text(opts({ headers: false }), [col('i'), col('v')], data);
    assert.equal(out.split('\n').length, 301);
    assert.equal(out.length, data.reduce((s, r) => s + String(r[0]).length + 1 + big.length + 1, 0));
  });
});

describe('escapeFormulas (CSV and TSV files)', () => {
  const cols = [col('a'), col('b'), col('c')];
  const risky: ExportValue[][] = [['=1+2', '+x', '@sum'], ['-cmd', '\tt', '\rr'], [-5, '-1.5e3', 'ok'], [null, '', 'a=b']];

  it('prefixes a cell starting with = + - @ TAB or CR with a quote mark, numbers excepted', async () => {
    assert.equal(
      await text(opts({ format: 'csv', escapeFormulas: true, headers: false }), cols, risky),
      "'=1+2,'+x,'@sum\n'-cmd,'\tt,\"'\rr\"\n-5,-1.5e3,ok\n,,a=b\n",
    );
    assert.equal(
      await text(opts({ format: 'tsv', escapeFormulas: true, headers: false }), cols, risky),
      "'=1+2\t'+x\t'@sum\n'-cmd\t\"'\tt\"\t\"'\rr\"\n-5\t-1.5e3\tok\n\t\ta=b\n",
    );
  });

  it('escapes header names too', async () => {
    assert.equal(await text(opts({ format: 'csv', escapeFormulas: true }), [col('=HYPERLINK("x")')], [['1']]), '"\'=HYPERLINK(""x"")"\n1\n');
  });

  it('is off: the value is written as is; other formats never escape', async () => {
    assert.equal(await text(opts({ format: 'csv', headers: false }), [col('a')], [['=1+2']]), '=1+2\n');
    assert.equal(await text(opts({ format: 'markdown', escapeFormulas: true, headers: false }), [col('a')], [['=1+2']]), '| =1+2 |\n');
    assert.deepEqual(JSON.parse(await text(opts({ format: 'json', escapeFormulas: true }), [col('a')], [['=1+2']])), [{ a: '=1+2' }]);
  });
});

describe('delimiter and quote', () => {
  it('each one character, neither CR nor LF, and different', () => {
    assert.equal(validDelimiters(',', '"'), true);
    assert.equal(validDelimiters('\t', "'"), true);
    for (const [d, q] of [['', '"'], [',,', '"'], ['\n', '"'], [',', '\r'], [',', ','], ['"', '"']]) {
      assert.equal(validDelimiters(d!, q!), false, JSON.stringify([d, q]));
      assert.throws(() => openWriter(path.join(dir, 'never.csv'), opts({ delimiter: d!, quote: q! })), /delimiter/);
    }
  });

  it('a refused writer creates no file', async () => {
    const file = path.join(dir, 'refused.csv');
    assert.throws(() => openWriter(file, opts({ delimiter: '\n' })));
    assert.equal(await exists(file), false);
  });
});

describe('xlsx changes values to fit Excel', () => {
  it('drops XML-illegal control characters and counts each value once, with cuts', async () => {
    const file = path.join(dir, 'ctrl.xlsx');
    const w = openWriter(file, opts({ format: 'xlsx', headers: false }));
    await w.begin([col('a'), col('b'), col('c')]);
    await w.row(['a\x00b', 'esc\x1b[0m', 'tab\tnl\ncr\r ok']);
    await w.row(['bell\x07' + 'x'.repeat(40000), 'del\x7f', 'plain']);
    await w.end();
    assert.equal(w.changedCells(), 4);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheet = wb.worksheets[0]!;
    assert.equal(sheet.getRow(1).getCell(1).value, 'ab');
    assert.equal(sheet.getRow(1).getCell(2).value, 'esc[0m');
    assert.equal(sheet.getRow(1).getCell(3).value, 'tab\tnl\ncr\n ok');
    assert.equal(sheet.getRow(2).getCell(1).value, 'bell' + 'x'.repeat(XLSX_MAX_CELL_CHARS - 4));
    assert.equal(sheet.getRow(2).getCell(2).value, 'del');
  });
});

describe('begin after abort', () => {
  for (const format of ['csv', 'xlsx'] as const) {
    it(`${format} rejects and leaves no file`, async () => {
      const file = path.join(dir, `late.${format}`);
      const w = openWriter(file, opts({ format }));
      await w.abort();
      await assert.rejects(w.begin([col('a')]));
      assert.equal(await exists(file), false);
    });
  }

  it('xlsx: an abort while begin is loading exceljs wins', async () => {
    const file = path.join(dir, 'race.xlsx');
    const w = openWriter(file, opts({ format: 'xlsx' }));
    const begun = w.begin([col('a')]);
    await w.abort();
    await assert.rejects(begun);
    assert.equal(await exists(file), false);
  });
});

describe('loading', () => {
  it('importing the writers does not load exceljs (it loads on the first XLSX export)', () => {
    const writers = fileURLToPath(new URL('./writers.ts', import.meta.url));
    const script = `
      import { createRequire } from 'module';
      const require = createRequire(import.meta.url);
      await import(${JSON.stringify(writers)});
      const loaded = Object.keys(require.cache).some((k) => k.includes('/node_modules/exceljs/'));
      process.stdout.write(String(loaded));`;
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: path.dirname(writers), encoding: 'utf8' });
    assert.equal(out, 'false');
  });
});

describe('xlsx memory', () => {
  it('a big export stays within a bounded backlog instead of growing with the rows', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const used = () => { gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
    const cols = Array.from({ length: 20 }, (_, i) => col(`c${i}`));
    const row = cols.map((_, i) => `value-${i}-${'-'.repeat(20)}`);
    const w = openWriter(path.join(dir, 'big.xlsx'), opts({ format: 'xlsx' }));
    await w.begin(cols);
    const base = used();
    let peak = 0;
    // Unbounded, 100k of these rows held ~110 MB in exceljs's sheet stream (about 1.25 KB a row).
    for (let i = 0; i < 100_000; i++) {
      await w.row(row);
      if (i % 5000 === 4999) peak = Math.max(peak, used() - base);
    }
    await w.end();
    assert.ok(peak < 48 * 1024 * 1024, `peak growth ${Math.round(peak / 1e6)} MB`);
  });
});
