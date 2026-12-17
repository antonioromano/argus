import type { DbCellRequest, DbCellValue, DbTableDetail } from '@argus/shared';
import type { DbPool } from './drivers/types.js';
import { quoteIdent } from './classify.js';
import { FULL_VALUE_MAX_BYTES } from './limits.js';
import { METADATA_TIMEOUT_MS } from './drivers/mysql.js';

export type CellLookup = DbCellValue | 'not-found' | 'no-key' | 'too-large';

/** Column types whose values are bytes, not text (COLUMN_TYPE from information_schema). */
const BINARY_TYPE_RE = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|geometrycollection|geomcollection|point|multipoint|linestring|multilinestring|polygon|multipolygon)\b/i;
export const isBinaryType = (columnType: string): boolean => BINARY_TYPE_RE.test(columnType.trim());

/**
 * A cell's full value, looked up by the table's primary key on the metadata pool.
 *
 * Two reads: `OCTET_LENGTH` first, so a value over FULL_VALUE_MAX_BYTES is refused
 * before it is transferred, then the value. Both read the same expression: text
 * through `CAST(… AS CHAR CHARACTER SET utf8mb4)` (the pool has no dateStrings /
 * bigNumberStrings / jsonStrings, so DATETIME, DECIMAL, BIGINT and JSON must arrive
 * as the server's own text, never a Date, a number or a parsed object), binary
 * through `CAST(… AS BINARY)`. The value is always a string; binary is hex.
 *
 * `'no-key'`: the table has no primary key, the request's key columns are not
 * exactly its primary key, a key column is binary (its value can't be sent), or
 * an identifier holds a `?`.
 * Identifiers go through `quoteIdent`; values only ever as `?` parameters.
 */
export async function fetchCellValue(pool: DbPool, req: DbCellRequest, table: DbTableDetail): Promise<CellLookup> {
  const column = table.columns.find((c) => c.name === req.column);
  if (!column) return 'not-found';
  const pk = table.columns.filter((c) => c.primaryKey);
  const keys = Object.keys(req.key);
  if (pk.length === 0 || keys.length !== pk.length || !pk.every((c) => Object.hasOwn(req.key, c.name))) return 'no-key';
  if (pk.some((c) => isBinaryType(c.type))) return 'no-key';

  // These queries mix quoteIdent names with `?` parameters, and mysql2 substitutes `?` on the
  // client. Only mysql2 ^3.26.6 (pinned in the root package.json) skips a `?` inside backticks;
  // refusing such names keeps an older escaper from binding a value into a name (G4).
  if ([req.schema, req.table, column.name, ...pk.map((c) => c.name)].some((n) => n.includes('?'))) return 'no-key';

  const binary = isBinaryType(column.type);
  const expr = binary
    ? `CAST(${quoteIdent(column.name)} AS BINARY)`
    : `CAST(${quoteIdent(column.name)} AS CHAR CHARACTER SET utf8mb4)`;
  const from = `FROM ${quoteIdent(req.schema)}.${quoteIdent(req.table)} WHERE ${pk.map((c) => `${quoteIdent(c.name)} = ?`).join(' AND ')} LIMIT 2`;
  const params = pk.map((c) => req.key[c.name]);

  // quoteIdent names + `?` values in one query(): see the G4 note above.
  const lens = await pool.query<{ len: unknown }>(`SELECT OCTET_LENGTH(${expr}) AS len ${from}`, params, METADATA_TIMEOUT_MS);
  if (lens.length !== 1 || lens[0].len == null) return 'not-found';
  if (Number(lens[0].len) > FULL_VALUE_MAX_BYTES) return 'too-large';

  const rows = await pool.query<{ v: unknown }>(`SELECT ${expr} AS v ${from}`, params, METADATA_TIMEOUT_MS);
  if (rows.length !== 1 || rows[0].v == null) return 'not-found';
  const v = rows[0].v;
  // The value may have changed between the two reads.
  if (Buffer.isBuffer(v)) {
    if (v.length > FULL_VALUE_MAX_BYTES) return 'too-large';
    return { kind: 'binary', value: v.toString('hex'), bytes: v.length };
  }
  const text = typeof v === 'string' ? v : String(v);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > FULL_VALUE_MAX_BYTES) return 'too-large';
  return { kind: 'text', value: text, bytes };
}
