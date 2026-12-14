/* Databases beta: the text the grid's Copy and Copy as… put on the clipboard. */
import type { DbResultColumn } from '@argus/shared';

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'markdown' | 'sql-insert' | 'sql-update' | 'lines';
export type CopyValue = string | number | null | { binaryHex: string };
export interface CopyInput { columns: DbResultColumn[]; rows: CopyValue[][]; headers: boolean }

const MAX_IDENT_CHARS = 64;

/**
 * A MySQL identifier in backticks, with backticks inside doubled. A copy of the server's
 * `quoteIdent` (server/src/services/db/classify.ts): the server cannot import from the client.
 */
export function quoteIdent(name: string): string {
  const chars = [...name].length;
  if (chars === 0) throw new Error('An identifier cannot be empty.');
  if (chars > MAX_IDENT_CHARS) throw new Error(`An identifier is at most ${MAX_IDENT_CHARS} characters.`);
  return '`' + name.replace(/`/g, '``') + '`';
}

/** Hex digits of a binary value, without the `0x` the server's preview carries. */
const hexDigits = (v: { binaryHex: string }) => v.binaryHex.replace(/^0x/i, '');
const binaryText = (v: { binaryHex: string }) => '0x' + hexDigits(v);

/** A value as plain text; NULL as `nullText`. */
function plain(v: CopyValue, nullText: string): string {
  if (v === null) return nullText;
  if (typeof v === 'object') return binaryText(v);
  return String(v);
}

/** A delimited field, quoted (RFC 4180) when it holds the delimiter, a quote or a line break. */
function field(v: CopyValue, delimiter: string): string {
  const s = plain(v, '');
  return s.includes(delimiter) || /["\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function delimited(input: CopyInput, delimiter: string): string {
  const lines = input.rows.map((row) => row.map((v) => field(v, delimiter)).join(delimiter));
  if (input.headers) lines.unshift(input.columns.map((c) => field(c.name, delimiter)).join(delimiter));
  return lines.join('\n');
}

function markdownCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');
}

function markdown(input: CopyInput): string {
  const line = (cells: string[]) => '| ' + cells.map(markdownCell).join(' | ') + ' |';
  const lines = input.rows.map((row) => line(row.map((v) => plain(v, ''))));
  if (input.headers) lines.unshift(line(input.columns.map((c) => c.name)), line(input.columns.map(() => '---')));
  return lines.join('\n');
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
const jsonValue = (v: CopyValue) => (v !== null && typeof v === 'object' ? binaryText(v) : v);

function json(input: CopyInput): string {
  if (!input.headers) return JSON.stringify(input.rows.map((row) => row.map(jsonValue)), null, 2);
  const names = uniqueNames(input.columns);
  return JSON.stringify(input.rows.map((row) => Object.fromEntries(names.map((n, i) => [n, jsonValue(row[i] ?? null)]))), null, 2);
}

const NUMBER_LITERAL = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** A value as a MySQL literal. Numbers stay bare only in a numeric column and only as a plain literal. */
function sqlValue(v: CopyValue, column: DbResultColumn): string {
  if (v === null) return 'NULL';
  if (typeof v === 'object') {
    const hex = hexDigits(v);
    return hex ? '0x' + hex : "X''";
  }
  const s = String(v);
  if (column.numeric && NUMBER_LITERAL.test(s)) return s;
  return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}

/** The one table every column comes from (same schema, table and alias), else null. */
function sourceTable(columns: readonly DbResultColumn[]): { schema: string; table: string } | null {
  const first = columns[0];
  if (!first || !first.table) return null;
  const same = columns.every((c) => c.table === first.table && c.schema === first.schema && c.tableAlias === first.tableAlias && c.orgName);
  return same ? { schema: first.schema, table: first.table } : null;
}

function tableRef(src: { schema: string; table: string }): string {
  return (src.schema ? quoteIdent(src.schema) + '.' : '') + quoteIdent(src.table);
}

function sqlInsert(input: CopyInput): string {
  const src = sourceTable(input.columns);
  const target = src ? tableRef(src) : quoteIdent('result');
  const names = input.columns.map((c) => quoteIdent(src ? c.orgName : c.name)).join(', ');
  return input.rows
    .map((row) => `INSERT INTO ${target} (${names}) VALUES (${input.columns.map((c, i) => sqlValue(row[i] ?? null, c)).join(', ')});`)
    .join('\n');
}

function sqlUpdate(input: CopyInput): string {
  const src = sourceTable(input.columns);
  if (!src || !canCopyAsUpdate(input.columns)) return '';
  const target = tableRef(src);
  const assign = (row: CopyValue[], keys: boolean, sep: string) =>
    input.columns
      .map((c, i) => [c, i] as const)
      .filter(([c]) => c.primaryKey === keys)
      .map(([c, i]) => `${quoteIdent(c.orgName)} = ${sqlValue(row[i] ?? null, c)}`)
      .join(sep);
  return input.rows.map((row) => `UPDATE ${target} SET ${assign(row, false, ', ')} WHERE ${assign(row, true, ' AND ')};`).join('\n');
}

function lines(input: CopyInput): string {
  const out = input.rows.map((row) => row.map((v) => plain(v, 'NULL')).join('\t'));
  if (input.headers) out.unshift(input.columns.map((c) => c.name).join('\t'));
  return out.join('\n');
}

/** The rows (already cut to the selection, in view order) as text in `format`. */
export function formatCopy(format: CopyFormat, input: CopyInput): string {
  switch (format) {
    case 'tsv': return delimited(input, '\t');
    case 'csv': return delimited(input, ',');
    case 'json': return json(input);
    case 'markdown': return markdown(input);
    case 'sql-insert': return sqlInsert(input);
    case 'sql-update': return sqlUpdate(input);
    case 'lines': return lines(input);
  }
}

/**
 * Whether the selected columns can be copied as UPDATE statements: they all come from one
 * table under one alias, each column at most once, with at least one primary-key column of
 * that table (the WHERE) and at least one other column (the SET).
 */
export function canCopyAsUpdate(columns: DbResultColumn[]): boolean {
  if (!sourceTable(columns)) return false;
  if (new Set(columns.map((c) => c.orgName)).size !== columns.length) return false;
  return columns.some((c) => c.primaryKey) && columns.some((c) => !c.primaryKey);
}

/** The columns' names, one per line, for "Copy column name(s)". */
export function columnNames(columns: DbResultColumn[]): string {
  return columns.map((c) => c.name).join('\n');
}
