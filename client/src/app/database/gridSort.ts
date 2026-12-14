import type { DbCell } from '@argus/shared';

/*
 * Databases beta: client-side sort of a result's loaded rows (the grid's header click).
 *
 * Values are compared as the server sent them. DECIMAL, BIGINT, dates and JSON arrive as literal
 * strings and are never turned into a Number: numeric columns go through `compareDecimal`, which
 * compares the digits themselves, so 9007199254740993 still sorts after 9007199254740992.
 */

export type SortDir = 'asc' | 'desc';

/** A cell as text: null for SQL NULL, the preview for a long or binary value. */
export function cellText(c: DbCell): string | null {
  if (c === null) return null;
  if (typeof c === 'string') return c;
  if (typeof c === 'number') return String(c);
  return c.preview;
}

const DECIMAL = /^\s*([+-])?(\d*)(?:\.(\d*))?\s*$/;

interface Decimal { sign: -1 | 0 | 1; int: string; frac: string }

function parseDecimal(s: string): Decimal | null {
  const m = DECIMAL.exec(s);
  if (!m) return null;
  const rawInt = m[2] ?? '';
  const rawFrac = m[3] ?? '';
  if (rawInt === '' && rawFrac === '') return null;
  const int = rawInt.replace(/^0+/, '');
  const frac = rawFrac.replace(/0+$/, '');
  if (int === '' && frac === '') return { sign: 0, int, frac };
  return { sign: m[1] === '-' ? -1 : 1, int, frac };
}

function compareMagnitude(a: Decimal, b: Decimal): number {
  if (a.int.length !== b.int.length) return a.int.length - b.int.length;
  if (a.int !== b.int) return a.int < b.int ? -1 : 1;
  const len = Math.max(a.frac.length, b.frac.length);
  const fa = a.frac.padEnd(len, '0');
  const fb = b.frac.padEnd(len, '0');
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

/**
 * Compares two plain decimal literals (`-12.50`, `0007`) digit by digit, with no loss of
 * precision. NaN when either side is not a plain decimal (an exponent, `Infinity`, text).
 */
export function compareDecimal(a: string, b: string): number {
  const da = parseDecimal(a);
  const db = parseDecimal(b);
  if (!da || !db) return NaN;
  if (da.sign !== db.sign) return da.sign - db.sign;
  if (da.sign === 0) return 0;
  return da.sign * compareMagnitude(da, db);
}

const collator = new Intl.Collator(undefined, { numeric: true });

function compareNumeric(a: string, b: string): number {
  const d = compareDecimal(a, b);
  if (!Number.isNaN(d)) return d;
  // Not plain decimals (an exponent such as a FLOAT's `1e+21`): no exact form to keep.
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return collator.compare(a, b);
}

/**
 * The row indexes of `rows` ordered by column `col`. NULLs come first ascending and last
 * descending; ties keep their loaded order in both directions.
 */
export function sortOrder(rows: DbCell[][], col: number, dir: SortDir, numeric: boolean): number[] {
  const keys = rows.map((r) => cellText(r[col] ?? null));
  const cmp = numeric ? compareNumeric : (a: string, b: string) => collator.compare(a, b);
  const sign = dir === 'asc' ? 1 : -1;
  const order = rows.map((_, i) => i);
  order.sort((i, j) => {
    const a = keys[i] ?? null;
    const b = keys[j] ?? null;
    let c: number;
    if (a === null || b === null) c = a === b ? 0 : a === null ? -1 : 1;
    else c = cmp(a, b);
    return c === 0 ? i - j : sign * c;
  });
  return order;
}
