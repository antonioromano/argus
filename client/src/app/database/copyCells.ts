import type { DbCell, DbCellLong, DbCellRequest, DbCellValue, DbResultColumn } from '@argus/shared';
import { api } from '../../services/api.js';
import { formatCopy, type CopyFormat, type CopyValue } from './copyFormats.js';
import { fullValueRequest } from './fullValue.js';
import { selectedBlock, type GridSelection } from './gridSelection.js';

/*
 * Databases beta: what the grid's Copy puts on the clipboard.
 *
 * A value the server cut at 64 KB is fetched in full by primary key before copying (4 at a
 * time). One that can't be (no usable key in the result, a `?` in a name, ruling G4, or the
 * fetch fails) is copied as its preview, and `unfetched` counts it so the caller can say so.
 */

export interface CopyCellsInput {
  dataSourceId: string;
  /** Every column of the result: a cut value is looked up by the key columns, selected or not. */
  columns: DbResultColumn[];
  /** The selected rows, whole, in view order, with their values as loaded (unsorted cells). */
  rows: DbCell[][];
  /** The selected column indexes, in order; every column when absent. */
  cols?: readonly number[];
  format: CopyFormat;
  headers: boolean;
  /** SQL UPDATE only: the table's full primary key (see canCopyAsUpdate). */
  primaryKey?: readonly string[];
}

type FetchCell = (dataSourceId: string, req: DbCellRequest) => Promise<DbCellValue>;

const CONCURRENCY = 4;

/**
 * The data rows and columns a selection covers: rows clamped to the loaded ones (ruling G14)
 * and mapped back through the grid's sort (`order[view]` = data row; null is the identity).
 */
export function selectedData(sel: GridSelection, order: readonly number[] | null, rowCount: number, colCount: number): { rows: number[]; cols: number[] } {
  const block = selectedBlock(sel, rowCount, colCount);
  return { rows: block.rows.map((v) => (order ? order[v] ?? v : v)), cols: block.cols };
}

const isCut = (c: DbCell): c is DbCellLong => c !== null && typeof c === 'object' && c.truncated;

function asCopyValue(c: DbCell): CopyValue {
  if (c === null || typeof c !== 'object') return c;
  return c.kind === 'binary' ? { binaryHex: c.preview } : c.preview;
}

const fetched = (v: DbCellValue): CopyValue => (v.kind === 'binary' ? { binaryHex: v.value } : v.value);

const colsOf = (input: CopyCellsInput) => input.cols ?? input.columns.map((_, i) => i);

function format(input: CopyCellsInput, cols: readonly number[], values: CopyValue[][]): string {
  return formatCopy(input.format, { columns: cols.map((c) => input.columns[c]!), rows: values, headers: input.headers, primaryKey: input.primaryKey });
}

/** The copy text now, or null when a selected value is cut short and must be fetched first. */
export function copyTextNow(input: CopyCellsInput): string | null {
  const cols = colsOf(input);
  if (input.rows.some((r) => cols.some((c) => isCut(r[c] ?? null)))) return null;
  return format(input, cols, input.rows.map((r) => cols.map((c) => asCopyValue(r[c] ?? null))));
}

/** G4: a `?` in a name the lookup would quote could shift mysql2's placeholders. */
const holdsQuestionMark = (req: DbCellRequest) =>
  [req.schema, req.table, req.column, ...Object.keys(req.key)].some((n) => n.includes('?'));

/** The copy text with every cut value fetched in full where it can be; `unfetched` counts the rest. */
export async function copyCells(input: CopyCellsInput, fetchCell: FetchCell = api.fetchDbCell): Promise<{ text: string; unfetched: number }> {
  const cols = colsOf(input);
  const values = input.rows.map((r) => cols.map((c) => asCopyValue(r[c] ?? null)));
  const jobs: { r: number; i: number; req: DbCellRequest | null }[] = [];
  input.rows.forEach((row, r) => cols.forEach((c, i) => {
    if (!isCut(row[c] ?? null)) return;
    const req = fullValueRequest(input.columns, row, c);
    jobs.push({ r, i, req: req && !holdsQuestionMark(req) ? req : null });
  }));

  let unfetched = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      if (!job.req) { unfetched++; continue; }
      try {
        values[job.r]![job.i] = fetched(await fetchCell(input.dataSourceId, job.req));
      } catch {
        unfetched++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
  return { text: format(input, cols, values), unfetched };
}
