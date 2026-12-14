/* Databases beta: which cells of the result grid are selected. */

/** Row indexes are view (sorted) positions; columns are result column indexes. */
export type GridSelection =
  | { kind: 'cells'; anchor: { row: number; col: number }; focus: { row: number; col: number } }
  | { kind: 'rows'; from: number; to: number }
  | { kind: 'columns'; from: number; to: number }
  | { kind: 'all' };

/** `lo..hi` (either order) cut to `0..count-1`, ascending; empty when nothing is left. */
function span(a: number, b: number, count: number): number[] {
  const lo = Math.max(0, Math.min(a, b));
  const hi = Math.min(count - 1, Math.max(a, b));
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}

/**
 * The selected rows and columns, in order. `rowCount` is the number of loaded rows: a selection
 * that reaches past them is clamped (ruling G14), and copying never fetches more.
 */
export function selectedBlock(sel: GridSelection, rowCount: number, colCount: number): { rows: number[]; cols: number[] } {
  const allRows = span(0, rowCount - 1, rowCount);
  const allCols = span(0, colCount - 1, colCount);
  switch (sel.kind) {
    case 'cells':
      return { rows: span(sel.anchor.row, sel.focus.row, rowCount), cols: span(sel.anchor.col, sel.focus.col, colCount) };
    case 'rows':
      return { rows: span(sel.from, sel.to, rowCount), cols: allCols };
    case 'columns':
      return { rows: allRows, cols: span(sel.from, sel.to, colCount) };
    case 'all':
      return { rows: allRows, cols: allCols };
  }
}
