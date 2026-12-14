import type { DbCell, DbCellRequest, DbResultColumn } from '@argus/shared';

/** Column types whose values arrive as hex: they can't be sent back as a key. */
const BINARY_TYPE = /binary|blob|^bit\b|geometry|point|polygon|linestring/i;

/**
 * Databases beta: how "Show full value" finds a cell again. The cell's column must come from a
 * table, and the result must hold at least one primary-key column of that same table under the
 * same alias (a self-join, `FROM t a JOIN t b`, has two rows of `t` per result row); the key is
 * every such column's value in the row. Null (the viewer disables the button) when there is no
 * such key, when a key column shows up twice for that alias (no way to tell which row is meant),
 * or when a key value is binary or itself cut short.
 */
export function fullValueRequest(columns: readonly DbResultColumn[], row: readonly DbCell[], colIndex: number): DbCellRequest | null {
  const col = columns[colIndex];
  if (!col || !col.table || !col.orgName) return null;
  const key: DbCellRequest['key'] = {};
  let found = false;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    if (!c.primaryKey || c.table !== col.table || c.schema !== col.schema || c.tableAlias !== col.tableAlias || !c.orgName) continue;
    if (Object.hasOwn(key, c.orgName)) return null;
    const v = row[i] ?? null;
    if (BINARY_TYPE.test(c.type) || (v !== null && typeof v === 'object')) return null;
    key[c.orgName] = v;
    found = true;
  }
  return found ? { schema: col.schema, table: col.table, column: col.orgName, key } : null;
}
