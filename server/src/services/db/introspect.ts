import type { DbColumnInfo, DbForeignKeyInfo, DbIndexInfo, DbObjectInfo, DbObjectKind, DbPage, DbSchemaInfo, DbTableDetail } from '@argus/shared';
import type { DbPool } from './drivers/types.js';
import { METADATA_TIMEOUT_MS } from './drivers/mysql.js';

/** Items per metadata page; queries fetch one extra row to learn `hasMore`. */
export const METADATA_PAGE = 500;
export const SYSTEM_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys'] as const;

// Identifiers only ever reach SQL as `?` parameters against information_schema
// (never interpolated, never LIKE), so odd names cannot alter the statement.
// Columns are read by alias so MySQL 8's upper-case result names don't leak.

function toPage<T>(rows: T[], offset: number): DbPage<T> {
  return { items: rows.slice(0, METADATA_PAGE), offset, hasMore: rows.length > METADATA_PAGE };
}

export async function listSchemas(pool: DbPool, offset: number): Promise<DbPage<DbSchemaInfo>> {
  const marks = SYSTEM_SCHEMAS.map(() => '?').join(', ');
  const rows = await pool.query<{ name: string; isSystem: number | string }>(
    `SELECT SCHEMA_NAME AS name, (SCHEMA_NAME IN (${marks})) AS isSystem
       FROM information_schema.SCHEMATA
      ORDER BY SCHEMA_NAME IN (${marks}), SCHEMA_NAME
      LIMIT ${METADATA_PAGE + 1} OFFSET ?`,
    [...SYSTEM_SCHEMAS, ...SYSTEM_SCHEMAS, offset],
    METADATA_TIMEOUT_MS,
  );
  return toPage(rows.map(r => ({ name: String(r.name), system: Number(r.isSystem) === 1 })), offset);
}

export async function listObjects(pool: DbPool, schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>> {
  // Fixed literals, never input. MySQL 8 reports information_schema's own
  // tables as SYSTEM VIEW; without it that schema's folders would be empty.
  const types = kind === 'view' ? "'VIEW', 'SYSTEM VIEW'" : "'BASE TABLE'";
  const rows = await pool.query<{ name: string }>(
    `SELECT TABLE_NAME AS name
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN (${types})
      ORDER BY TABLE_NAME
      LIMIT ${METADATA_PAGE + 1} OFFSET ?`,
    [schema, offset],
    METADATA_TIMEOUT_MS,
  );
  return toPage(rows.map(r => ({ name: String(r.name), kind })), offset);
}

export async function describeTable(pool: DbPool, schema: string, table: string): Promise<DbTableDetail | null> {
  const p = [schema, table];
  const [cols, idx, fks, tables] = await Promise.all([
    pool.query<{ name: string; type: string; nullable: string; columnKey: string; defaultValue: string | null; extra: string | null }>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS columnKey, COLUMN_DEFAULT AS defaultValue,
              EXTRA AS extra
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        ORDER BY ORDINAL_POSITION`, p, METADATA_TIMEOUT_MS),
    pool.query<{ name: string; nonUnique: number | string; column: string | null; seq: number | string }>(
      `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS \`column\`, SEQ_IN_INDEX AS seq
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        ORDER BY INDEX_NAME, SEQ_IN_INDEX`, p, METADATA_TIMEOUT_MS),
    pool.query<{ name: string; column: string; refSchema: string; refTable: string; refColumn: string }>(
      `SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS \`column\`, REFERENCED_TABLE_SCHEMA AS refSchema,
              REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`, p, METADATA_TIMEOUT_MS),
    pool.query<{ engine: string | null }>(
      `SELECT ENGINE AS engine
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, p, METADATA_TIMEOUT_MS),
  ]);
  if (cols.length === 0) return null;

  const columns: DbColumnInfo[] = cols.map(c => ({
    name: String(c.name),
    type: String(c.type),
    nullable: c.nullable === 'YES',
    primaryKey: c.columnKey === 'PRI',
    defaultValue: c.defaultValue == null ? null : String(c.defaultValue),
    ...columnExtra(c.extra),
  }));

  const indexes = new Map<string, DbIndexInfo>();
  for (const r of [...idx].sort((a, b) => Number(a.seq) - Number(b.seq))) {
    const cur = indexes.get(r.name) ?? { name: String(r.name), unique: Number(r.nonUnique) === 0, columns: [] };
    // A functional key part (MySQL 8) has no column. EXPRESSION isn't selected: 5.7 has no such column.
    cur.columns.push(r.column == null ? '(expression)' : String(r.column));
    indexes.set(r.name, cur);
  }
  const foreignKeys = new Map<string, DbForeignKeyInfo>();
  for (const r of fks) {
    const cur = foreignKeys.get(r.name) ?? { name: String(r.name), columns: [], refSchema: String(r.refSchema), refTable: String(r.refTable), refColumns: [] };
    cur.columns.push(String(r.column));
    cur.refColumns.push(String(r.refColumn));
    foreignKeys.set(r.name, cur);
  }
  const engine = tables[0]?.engine;
  return { columns, indexes: [...indexes.values()], foreignKeys: [...foreignKeys.values()], engine: engine == null ? null : String(engine) };
}

/**
 * COLUMNS.EXTRA: `VIRTUAL GENERATED` / `STORED GENERATED` mark a generated column; MySQL 8's
 * `DEFAULT_GENERATED` only marks an expression default (the column is writable), so it is matched
 * as whole words, never as a substring.
 */
function columnExtra(extra: string | null): { generated: boolean; autoIncrement: boolean } {
  const text = String(extra ?? '');
  return { generated: /\b(virtual|stored) generated\b/i.test(text), autoIncrement: /\bauto_increment\b/i.test(text) };
}
