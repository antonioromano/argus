/* Databases beta: the text the grid's Copy and Copy as… put on the clipboard. */
import type { DbResultColumn } from '@argus/shared';

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'markdown' | 'sql-insert' | 'sql-update' | 'lines';
export type CopyValue = string | number | null | { binaryHex: string };
export interface CopyInput {
  columns: DbResultColumn[];
  rows: CopyValue[][];
  headers: boolean;
  /** SQL UPDATE only: the table's full primary key (column names), from its table detail. */
  primaryKey?: readonly string[];
}

/** Most characters in a MySQL identifier (classify.ts MAX_IDENT_CHARS; pinned by scripts/check-dep-sync.mjs). */
export const MAX_IDENT_CHARS = 64;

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

/*
 * The server's export writers (server/src/services/db/export/writers.ts) copy these rules so an
 * export reads the same as Copy; shared/test-fixtures/db-copy-export-parity.json pins both.
 *
 * SQL text assumes the server's default sql_mode (no NO_BACKSLASH_ESCAPES): a backslash is
 * written doubled. `'` is written doubled too, which closes no string in either mode, so the
 * quoting stays injection-safe under NO_BACKSLASH_ESCAPES; only backslashes would read doubled.
 */

const NUMBER_LITERAL = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const HEX = /^[0-9a-f]*$/i;

/** A value as a MySQL literal. Numbers stay bare only in a numeric column, as a finite plain literal. */
function sqlValue(v: CopyValue, column: DbResultColumn): string {
  if (v === null) return 'NULL';
  if (typeof v === 'object') {
    const hex = hexDigits(v);
    if (!HEX.test(hex)) throw new Error('A binary value isn’t hex, so it can’t be written as SQL.');
    return hex ? '0x' + hex : "X''";
  }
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
  const plan = canCopyAsUpdate(input.columns, input.columns.map((_, i) => i), input.primaryKey ?? null);
  if (!plan.ok) throw new Error(notCopiedAsUpdate(plan.reason));
  const target = tableRef(sourceTable(input.columns)!);
  const key = new Set(input.primaryKey);
  const assign = (row: CopyValue[], keys: boolean, sep: string) =>
    input.columns
      .map((c, i) => [c, i] as const)
      .filter(([c]) => key.has(c.orgName) === keys)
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

/** canCopyAsUpdate's reason when no primary key was given; callers may say why instead. */
export const PRIMARY_KEY_NOT_LOADED = 'The table’s primary key isn’t loaded';

export type UpdatePlan = { ok: true; cols: number[] } | { ok: false; reason: string };

/** "Not copied as SQL UPDATE: …" with the reason (a sentence on its own, in a tooltip) after the colon, lower-cased. */
export function notCopiedAsUpdate(reason: string): string {
  return `Not copied as SQL UPDATE: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
}

const sameSource = (a: DbResultColumn, b: DbResultColumn) =>
  a.table === b.table && a.schema === b.schema && a.tableAlias === b.tableAlias;

/**
 * Whether the selected columns can be copied as UPDATE statements, and which result columns
 * to copy: the selected ones to SET, then the table's whole primary key for the WHERE.
 *
 * `primaryKey` is the table's full key from its table detail (null: not loaded); the result's
 * own primaryKey flags are not trusted for this. The selected columns must all come from one
 * table under one alias, each at most once, with at least one outside the key. Every key column
 * must be in the result exactly once under that same alias (as fullValue.ts matches them),
 * selected or not. A WHERE that misses part of a composite key would update many rows.
 */
export function canCopyAsUpdate(columns: readonly DbResultColumn[], selected: readonly number[], primaryKey: readonly string[] | null): UpdatePlan {
  const picked = selected.map((i) => columns[i]).filter((c): c is DbResultColumn => c !== undefined);
  if (picked.length === 0) return { ok: false, reason: 'Select a column to set' };
  if (!sourceTable(picked)) return { ok: false, reason: 'Needs columns from one table' };
  if (primaryKey === null) return { ok: false, reason: PRIMARY_KEY_NOT_LOADED };
  if (primaryKey.length === 0) return { ok: false, reason: 'The table has no primary key' };
  const src = picked[0]!;
  const keyCols: number[] = [];
  for (const name of primaryKey) {
    const at = columns.flatMap((c, i) => (sameSource(c, src) && c.orgName === name ? [i] : []));
    if (at.length === 0) return { ok: false, reason: `The primary key column \`${name}\` isn’t in the result` };
    if (at.length > 1) return { ok: false, reason: `The primary key column \`${name}\` is in the result twice` };
    keyCols.push(at[0]!);
  }
  const key = new Set(primaryKey);
  const set = selected.filter((i) => !key.has(columns[i]!.orgName));
  if (set.length === 0) return { ok: false, reason: 'Select a column outside the primary key' };
  if (new Set(set.map((i) => columns[i]!.orgName)).size !== set.length) return { ok: false, reason: 'A column is selected twice' };
  return { ok: true, cols: [...set, ...keyCols] };
}

/** The columns' names, one per line, for "Copy column name(s)". */
export function columnNames(columns: DbResultColumn[]): string {
  return columns.map((c) => c.name).join('\n');
}
