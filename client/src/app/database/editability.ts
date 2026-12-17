import type { DataSourceView, DbNotEditable, DbResultColumn, DbTableDetail } from '@argus/shared';

/**
 * Databases beta (Plan 4): may a result's cells be edited, and how each maps to its table.
 *
 * The server's `planChangeset` stays the authority; these checks mirror its refusals so the
 * grid shows a read-only banner instead of letting a Submit fail. The two server patterns
 * below are copies (server code can't be imported here) pinned by scripts/check-dep-sync.mjs.
 */

/** Column types whose values are bytes, not text (COLUMN_TYPE from information_schema). */
const BINARY_TYPE_RE = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|geometrycollection|geomcollection|point|multipoint|linestring|multilinestring|polygon|multipolygon)\b/i;
export const isBinaryType = (columnType: string): boolean => BINARY_TYPE_RE.test(columnType.trim());

/** InnoDB and NDB roll back; MyISAM, MEMORY, CSV, ARCHIVE, Aria… don't (a failed submit would half-apply). */
const TRANSACTIONAL_ENGINE_RE = /^(innodb|ndbcluster)$/i;
export const isTransactionalEngine = (engine: string | null): boolean => engine != null && TRANSACTIONAL_ENGINE_RE.test(engine);

export type Editability =
  | {
    editable: true; schema: string; table: string;
    /** Result column indexes of the PK columns, in PK order. */
    keyCols: number[];
    /** Per result column: may this cell be edited. */
    cellEditable: boolean[];
    /** Per result column: the table column it edits (orgName), or null. */
    target: (string | null)[];
    /** The table as describeTable returned it (types, generated, auto-increment). */
    detail: DbTableDetail;
    /** Per result column: why the cell can't be edited (a sentence for the user), null when it can. */
    cellReason: (string | null)[];
  }
  | { editable: false; reason: string };

const fromTable = (c: DbResultColumn): boolean => c.table !== '';
const sameSource = (a: DbResultColumn, b: DbResultColumn): boolean =>
  a.table === b.table && a.schema === b.schema && a.tableAlias === b.tableAlias;

/**
 * The single source table of a result, or null (no table column, or several tables). Computed
 * columns (no origin table) don't count; one table under two aliases (a self-join) is two.
 */
export function sourceTable(columns: DbResultColumn[]): { schema: string; table: string } | null {
  const tabled = columns.filter(fromTable);
  const first = tabled[0];
  if (!first || !tabled.every((c) => sameSource(c, first))) return null;
  return { schema: first.schema, table: first.table };
}

const readOnly = (reason: string): Editability => ({ editable: false, reason: `Read-only: ${reason}` });

/**
 * `detail` is the source table's description (SchemaTreeStore.describe), null while it can't
 * be had. The result is editable only with the table's whole primary key in it, matched by
 * orgName under the source alias (as fullValue.ts and canCopyAsUpdate match), so every change
 * names exactly one row.
 */
export function resultEditability(
  columns: DbResultColumn[], detail: DbTableDetail | null, ds: Pick<DataSourceView, 'readOnly'>,
  /** The table `detail` describes: a detail of any other table counts as missing. */
  describes: { schema: string; table: string },
  /** The server's word that the rows can't be edited (DbResultEvent `columns`), whatever the columns say. */
  notEditable?: DbNotEditable,
): Editability {
  if (ds.readOnly) return readOnly('this data source is read-only.');
  // A set operation may mix rows of other tables under the first one's column metadata.
  if (notEditable === 'set-operation') return readOnly('rows from a UNION, INTERSECT or EXCEPT can’t be edited.');
  const src = sourceTable(columns);
  if (!src) return readOnly('this result doesn’t come from a single table.');
  const otherTable = describes.schema !== src.schema || describes.table !== src.table;
  if (!detail || otherTable) return readOnly('the table can’t be found.');
  const pk = detail.columns.filter((c) => c.primaryKey);
  if (pk.length === 0) return readOnly('the table has no primary key.');
  if (pk.some((c) => isBinaryType(c.type))) return readOnly('the table’s primary key is binary.');
  if ([src.schema, src.table, ...detail.columns.map((c) => c.name)].some((n) => n.includes('?'))) {
    return readOnly('the table’s name or one of its column names holds “?”.');
  }
  if (!isTransactionalEngine(detail.engine)) return readOnly(`the table’s engine (${detail.engine || 'unknown'}) can’t roll back a failed submit.`);

  // Every result column here that has a table comes from the source (sourceTable said so).
  const at = (name: string) => columns.flatMap((c, i) => (fromTable(c) && c.orgName === name ? [i] : []));
  // Names the whole key, even when only part of it is missing.
  if (pk.some((p) => at(p.name).length === 0)) return readOnly(`add the primary key (${pk.map((p) => p.name).join(', ')}) to the query to edit rows.`);
  // A key column shown twice holds the same value twice: either copy names the row.
  const keyCols = pk.map((p) => at(p.name)[0]!);

  const byName = new Map(detail.columns.map((c) => [c.name, c]));
  const cellReason = columns.map((c): string | null => {
    const info = fromTable(c) && c.orgName ? byName.get(c.orgName) : undefined;
    if (!info) return `${c.name} isn’t a column of the table, so it can’t be edited.`;
    if (info.generated) return `${c.name} is a generated column, so it can’t be edited.`;
    if (isBinaryType(info.type)) return `${c.name} holds binary data, which can’t be edited here.`;
    // Shown twice: an edit to one copy would contradict the other.
    if (at(c.orgName).length > 1) return `${c.name} is in the result twice, so it can’t be edited.`;
    return null;
  });
  const target = columns.map((c, i) => (cellReason[i] === null ? c.orgName : null));
  return {
    editable: true, schema: src.schema, table: src.table, keyCols,
    cellEditable: target.map((t) => t !== null), target, detail, cellReason,
  };
}
