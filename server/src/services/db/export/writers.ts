/* Databases beta: export writers, streaming rows into a file in each export format. */
import { createWriteStream, type WriteStream } from 'fs';
import { rm } from 'fs/promises';
import { once } from 'events';
import type * as ExcelJS from 'exceljs';
import type { DbExportOptions, DbResultColumn } from '@argus/shared';
import { quoteIdent } from '../classify.js';

/** Excel's 1,048,576 rows, less the header row. */
export const XLSX_MAX_ROWS = 1048575;
export const XLSX_TOO_MANY_ROWS = 'XLSX holds at most 1,048,575 rows. Export as CSV instead.';
/** Excel's cell limit; a longer value makes Excel report the file as damaged, so it is cut. */
export const XLSX_MAX_CELL_CHARS = 32767;
/**
 * How much sheet XML may wait between exceljs and the zip before `row` waits. exceljs's sheet
 * stream writes on without backpressure, so without this gate a big export grows the main
 * process by about 1.25 KB a row (1–2 GB at Excel's row limit).
 */
export const XLSX_BACKLOG_BYTES = 8 * 1024 * 1024;
export const DELIMITER_MESSAGE = 'The delimiter and the quote must each be one character, not a line break, and different from each other.';

/** CSV's delimiter and quote: each one character, neither CR nor LF, and not the same. */
export function validDelimiters(delimiter: string, quote: string): boolean {
  const one = (c: string) => c.length === 1 && c !== '\r' && c !== '\n';
  return one(delimiter) && one(quote) && delimiter !== quote;
}

/** A full cell value as the export gets it: binary as a Buffer, never a 64 KB preview. */
export type ExportValue = string | number | null | Buffer;

export interface ExportWriter {
  begin(columns: DbResultColumn[]): Promise<void>;
  row(cells: ExportValue[]): Promise<void>;
  end(): Promise<void>;
  /** Stops writing and removes the file, finished or not. */
  abort(): Promise<void>;
  /**
   * Values changed to fit the format so far: cut to Excel's cell limit or stripped of characters
   * XML can't hold (XLSX only; 0 for the text formats). A value changed both ways counts once.
   */
  changedCells(): number;
}

/*
 * The text formats write exactly what Copy puts on the clipboard for the same rows
 * (client/src/app/database/copyFormats.ts), each line ending in a newline. The server cannot
 * import client code, so the rules are copied here; shared/test-fixtures/db-copy-export-parity.json
 * pins both sides to the same text and scripts/check-dep-sync.mjs keeps NUMBER_LITERAL in sync.
 */

const binaryText = (b: Buffer) => '0x' + b.toString('hex');

function plain(v: ExportValue, nullText: string): string {
  if (v === null) return nullText;
  if (Buffer.isBuffer(v)) return binaryText(v);
  return String(v);
}

/*
 * A spreadsheet runs a cell starting with one of these as a formula (CSV injection), so a file
 * export with `escapeFormulas` prefixes it with `'`. A number can't be a formula and stays as is.
 * Copy never escapes: what lands on the clipboard is the value.
 */
const FORMULA_START = /^[=+\-@\t\r]/;
const escapeFormula = (s: string) => (FORMULA_START.test(s) && !NUMBER_LITERAL.test(s) ? "'" + s : s);

/** A delimited field, quoted (RFC 4180) when it holds the delimiter, the quote or a line break. */
function field(s: string, delimiter: string, quote: string): string {
  return s.includes(delimiter) || s.includes(quote) || /[\r\n]/.test(s) ? quote + s.split(quote).join(quote + quote) + quote : s;
}

function markdownCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');
}

/** Column names made unique for JSON keys: a repeat gets `_2`, `_3`, … (skipping names in use). */
function uniqueNames(columns: readonly DbResultColumn[]): string[] {
  const used = new Set<string>();
  return columns.map((c) => {
    let name = c.name;
    for (let n = 2; used.has(name); n++) name = `${c.name}_${n}`;
    used.add(name);
    return name;
  });
}

/** BIGINT and DECIMAL arrive as strings and stay strings: a JSON number would round them. */
const jsonValue = (v: ExportValue) => (Buffer.isBuffer(v) ? binaryText(v) : v);

/*
 * SQL text assumes the server's default sql_mode (no NO_BACKSLASH_ESCAPES): a backslash is
 * written doubled. `'` is written doubled too, which closes no string in either mode, so the
 * quoting stays injection-safe under NO_BACKSLASH_ESCAPES; only backslashes would read doubled.
 */
const NUMBER_LITERAL = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** A value as a MySQL literal. Numbers stay bare only in a numeric column, as a finite plain literal. */
function sqlValue(v: ExportValue, column: DbResultColumn): string {
  if (v === null) return 'NULL';
  if (Buffer.isBuffer(v)) return v.length ? binaryText(v) : "X''";
  const s = String(v);
  if (column.numeric && NUMBER_LITERAL.test(s) && Number.isFinite(Number(s))) return s;
  return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}

/** The one table every column comes from (same schema, table and alias), else null. */
function sourceTable(columns: readonly DbResultColumn[]): { schema: string; table: string } | null {
  const first = columns[0];
  if (!first || !first.table) return null;
  const same = columns.every((c) => c.table === first.table && c.schema === first.schema && c.tableAlias === first.tableAlias && c.orgName);
  return same ? { schema: first.schema, table: first.table } : null;
}

/** mysql2's type names for DATETIME and TIMESTAMP (the `2` forms are the fractional-second wire types). */
const DATETIME_TYPES: ReadonlySet<string> = new Set(['DATETIME', 'DATETIME2', 'TIMESTAMP', 'TIMESTAMP2']);
const MYSQL_DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

/** Per column: turns a value into what the file holds before format quoting (`dates: 'iso'`). */
function dateMappers(columns: readonly DbResultColumn[], opts: DbExportOptions): ((v: ExportValue) => ExportValue)[] {
  const iso = (v: ExportValue) => (typeof v === 'string' ? v.replace(MYSQL_DATETIME, '$1T$2') : v);
  const same = (v: ExportValue) => v;
  return columns.map((c) => (opts.dates === 'iso' && DATETIME_TYPES.has(c.type.toUpperCase()) ? iso : same));
}

/** A text format: what goes before the rows, each row's line(s), and what goes after. */
interface TextFormat {
  begin(columns: DbResultColumn[]): string;
  row(cells: ExportValue[]): string;
  end(): string;
}

function textFormat(opts: DbExportOptions): TextFormat {
  const nullText = opts.nullAs === 'NULL' ? 'NULL' : '';
  let columns: DbResultColumn[] = [];
  switch (opts.format) {
    case 'csv':
    case 'tsv': {
      const [delimiter, quote] = opts.format === 'csv' ? [opts.delimiter, opts.quote] : ['\t', '"'];
      const escape = opts.escapeFormulas ? escapeFormula : (s: string) => s;
      const line = (cells: string[]) => cells.map((s) => field(escape(s), delimiter, quote)).join(delimiter) + '\n';
      return {
        begin: (cols) => (opts.headers ? line(cols.map((c) => c.name)) : ''),
        row: (cells) => line(cells.map((v) => plain(v, nullText))),
        end: () => '',
      };
    }
    case 'markdown': {
      const line = (cells: string[]) => '| ' + cells.map(markdownCell).join(' | ') + ' |\n';
      return {
        begin: (cols) => (opts.headers ? line(cols.map((c) => c.name)) + line(cols.map(() => '---')) : ''),
        row: (cells) => line(cells.map((v) => plain(v, nullText))),
        end: () => '',
      };
    }
    case 'json':
    case 'jsonl': {
      let names: string[] = [];
      let first = true;
      const value = (cells: ExportValue[]) =>
        opts.headers ? Object.fromEntries(names.map((n, i) => [n, jsonValue(cells[i] ?? null)])) : cells.map(jsonValue);
      if (opts.format === 'jsonl') {
        return {
          begin: (cols) => { names = uniqueNames(cols); return ''; },
          row: (cells) => JSON.stringify(value(cells)) + '\n',
          end: () => '',
        };
      }
      // The same text as JSON.stringify(rows, null, 2), one element at a time.
      return {
        begin: (cols) => { names = uniqueNames(cols); return '['; },
        row: (cells) => {
          const lead = first ? '\n  ' : ',\n  ';
          first = false;
          return lead + JSON.stringify(value(cells), null, 2).replace(/\n/g, '\n  ');
        },
        end: () => (first ? ']\n' : '\n]\n'),
      };
    }
    case 'sql': {
      let prefix = '';
      return {
        begin: (cols) => {
          columns = cols;
          const src = sourceTable(cols);
          const target = src ? (src.schema ? quoteIdent(src.schema) + '.' : '') + quoteIdent(src.table) : quoteIdent('result');
          prefix = `INSERT INTO ${target} (${cols.map((c) => quoteIdent(src ? c.orgName : c.name)).join(', ')}) VALUES (`;
          return '';
        },
        row: (cells) => prefix + columns.map((c, i) => sqlValue(cells[i] ?? null, c)).join(', ') + ');\n',
        end: () => '',
      };
    }
    case 'xlsx':
      throw new Error('XLSX is not a text format.');
  }
}

/** Removes the file at `path` once `stream` has let go of it. */
async function discard(stream: WriteStream, path: string): Promise<void> {
  if (!stream.closed) {
    const closed = once(stream, 'close').catch(() => {});
    stream.destroy();
    await closed;
  }
  await rm(path, { force: true });
}

class TextWriter implements ExportWriter {
  private readonly stream: WriteStream;
  private failure: Error | null = null;
  private map: ((v: ExportValue) => ExportValue)[] = [];

  constructor(private readonly path: string, private readonly opts: DbExportOptions, private readonly format: TextFormat) {
    this.stream = createWriteStream(path);
    this.stream.on('error', (err) => { this.failure ??= err; });
  }

  async begin(columns: DbResultColumn[]): Promise<void> {
    this.throwIfFailed();
    if (this.stream.pending) await once(this.stream, 'ready');
    this.map = dateMappers(columns, this.opts);
    await this.write(this.format.begin(columns));
  }

  async row(cells: ExportValue[]): Promise<void> {
    await this.write(this.format.row(cells.map((v, i) => (this.map[i] ? this.map[i](v) : v))));
  }

  async end(): Promise<void> {
    await this.write(this.format.end());
    this.throwIfFailed();
    const closed = once(this.stream, 'close');
    this.stream.end();
    await closed;
    if (this.failure) throw this.failure;
  }

  async abort(): Promise<void> {
    await discard(this.stream, this.path);
  }

  changedCells(): number {
    return 0;
  }

  private async write(chunk: string): Promise<void> {
    this.throwIfFailed();
    if (chunk === '') return;
    // Wait for the disk when the stream's buffer is full, so a big export holds little memory.
    if (!this.stream.write(chunk)) await once(this.stream, 'drain');
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
    if (this.stream.destroyed) throw new Error('The export file was closed.');
  }
}

/** The parts of exceljs's streaming WorkbookWriter its typings leave out. */
interface WorkbookInternals { stream: WriteStream; zip: { abort(): void; on(event: 'error', fn: (err: Error) => void): void } }
/** exceljs 4's sheet stream (a StreamBuf), piped into the zip through a readable-stream PassThrough. */
interface SheetInternals { stream: { pipes?: BacklogStream[] } }
interface BacklogStream {
  _writableState?: { length: number };
  _readableState?: { length: number };
  once(event: 'drain', fn: () => void): unknown;
  removeListener(event: 'drain', fn: () => void): unknown;
}

/** Characters XML 1.0 can't hold; exceljs drops them without a word, so the writer does it and counts. */
const XML_ILLEGAL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

class XlsxWriter implements ExportWriter {
  private workbook: ExcelJS.stream.xlsx.WorkbookWriter | null = null;
  private internals: WorkbookInternals | null = null;
  private sheet: ExcelJS.Worksheet | null = null;
  private backlog: BacklogStream | null = null;
  private rows = 0;
  private changed = 0;
  private failure: Error | null = null;
  private aborted = false;
  /** Wakes a `row` waiting on the backlog when the export fails or is aborted. */
  private wake: (() => void) | null = null;
  private map: ((v: ExportValue) => ExportValue)[] = [];

  constructor(private readonly path: string, private readonly opts: DbExportOptions, private readonly maxRows: number) {}

  async begin(columns: DbResultColumn[]): Promise<void> {
    // Loaded here, not at server start: exceljs takes ~230 ms to import.
    const { default: excel } = await import('exceljs');
    if (this.aborted) throw new Error('The export was stopped.');
    const workbook = new excel.stream.xlsx.WorkbookWriter({ filename: this.path, useStyles: false, useSharedStrings: false });
    const internals = workbook as unknown as WorkbookInternals;
    this.workbook = workbook;
    this.internals = internals;
    const fail = (err: Error) => { this.failure ??= err; this.wake?.(); };
    internals.stream.on('error', fail);
    internals.zip.on('error', fail);
    if (internals.stream.pending) await once(internals.stream, 'ready');
    this.throwIfFailed();
    this.map = dateMappers(columns, this.opts);
    this.sheet = workbook.addWorksheet('Export');
    const backlog = (this.sheet as unknown as SheetInternals).stream.pipes?.[0];
    if (!backlog?._writableState || !backlog._readableState) throw new Error('XLSX export is unavailable: exceljs changed its stream internals.');
    this.backlog = backlog;
    if (this.opts.headers) this.sheet.addRow(columns.map((c) => c.name.replace(XML_ILLEGAL, ''))).commit();
  }

  async row(cells: ExportValue[]): Promise<void> {
    this.throwIfFailed();
    if (!this.sheet) throw new Error('The export has not begun.');
    if (this.rows >= this.maxRows) throw new Error(XLSX_TOO_MANY_ROWS);
    this.rows++;
    const nullValue = this.opts.nullAs === 'NULL' ? 'NULL' : null;
    this.sheet.addRow(cells.map((v, i) => {
      const value = this.map[i] ? this.map[i](v) : v;
      if (value === null) return nullValue;
      return typeof value === 'number' ? value : this.fit(Buffer.isBuffer(value) ? binaryText(value) : value);
    })).commit();
    await this.waitForBacklog();
  }

  async end(): Promise<void> {
    this.throwIfFailed();
    if (!this.workbook) throw new Error('The export has not begun.');
    this.sheet?.commit();
    await this.workbook.commit();
    this.throwIfFailed();
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.failure ??= new Error('The export was stopped.');
    this.wake?.();
    if (!this.internals) return; // nothing created yet
    try { this.internals.zip.abort(); } catch { /* already finished */ }
    await discard(this.internals.stream, this.path);
  }

  changedCells(): number {
    return this.changed;
  }

  /** A string as Excel can hold it: no XML-illegal characters, at most XLSX_MAX_CELL_CHARS long. */
  private fit(s: string): string {
    let out = s.replace(XML_ILLEGAL, '');
    if (out.length > XLSX_MAX_CELL_CHARS) {
      // Back off a high surrogate so a character is never split in half.
      const end = /[\uD800-\uDBFF]/.test(out[XLSX_MAX_CELL_CHARS - 1]!) ? XLSX_MAX_CELL_CHARS - 1 : XLSX_MAX_CELL_CHARS;
      out = out.slice(0, end);
    }
    if (out !== s) this.changed++;
    return out;
  }

  /** Waits while more than XLSX_BACKLOG_BYTES of sheet XML is queued for the zip. */
  private async waitForBacklog(): Promise<void> {
    const b = this.backlog;
    if (!b) return;
    while (!this.failure && b._writableState!.length + b._readableState!.length > XLSX_BACKLOG_BYTES) {
      await new Promise<void>((resolve) => {
        const done = () => { b.removeListener('drain', done); this.wake = null; resolve(); };
        this.wake = done;
        b.once('drain', done);
      });
    }
    this.throwIfFailed();
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }
}

/**
 * A writer for `opts.format` into a new file at `path`, replaced if there: created now for the
 * text formats, at `begin` for XLSX. Throws for a delimiter or quote `validDelimiters` refuses.
 */
export function openWriter(path: string, opts: DbExportOptions, limits: { xlsxMaxRows?: number } = {}): ExportWriter {
  if (!validDelimiters(opts.delimiter, opts.quote)) throw new Error(DELIMITER_MESSAGE);
  if (opts.format === 'xlsx') return new XlsxWriter(path, opts, limits.xlsxMaxRows ?? XLSX_MAX_ROWS);
  return new TextWriter(path, opts, textFormat(opts));
}
