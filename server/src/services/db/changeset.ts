import type { DbChangesetRequest, DbColumnInfo, DbEditValue, DbKeyValue, DbRowChange, DbTableDetail } from '@argus/shared';
import { format } from 'mysql2';
import { MAX_IDENT_CHARS, quoteIdent } from './classify.js';
import { isBinaryType } from './cellValue.js';
import { MAX_CHANGES_PER_SUBMIT } from './limits.js';

/**
 * Grid edits → INSERT / UPDATE / DELETE statements, one row each (Plan 4, Task 2).
 *
 * Every value travels as a `?` parameter; only identifiers reach the SQL text, and only
 * through `quoteIdent`, and only names taken from the table's own description (`detail`),
 * apart from the schema and table the caller described. mysql2's `query()` substitutes `?`
 * without regard to quotes or backticks, so a table whose schema, table or column names
 * hold a `?` is refused outright (ruling G4): a `?` in a quoted name would shift every
 * later parameter and could point an UPDATE / DELETE at a different row.
 *
 * Values are literal strings end to end (BIGINT, DECIMAL, DATETIME, JSON): never converted.
 */

export interface PlannedChange { change: number; op: 'update' | 'insert' | 'delete'; sql: string; params: DbKeyValue[] }
export type ChangesetPlan =
  | { ok: true; statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } }
  | { ok: false; status: 400 | 409; error: string };

export const PARSE_ERROR = 'Couldn’t read the changes. Reload the window and try again.';
/** MySQL's hard limit on the columns of one table: no real row change names more. */
const MAX_COLUMNS = 4096;

/** InnoDB and NDB roll back; MyISAM, MEMORY, CSV, ARCHIVE, Aria… don't (a failed submit would half-apply). */
const TRANSACTIONAL_ENGINE_RE = /^(innodb|ndbcluster)$/i;
export const isTransactionalEngine = (engine: string | null): boolean =>
  engine != null && TRANSACTIONAL_ENGINE_RE.test(engine);

// ---------------------------------------------------------------- parse (shape only)

/** A lone UTF-16 surrogate: mysql2 would write it as U+FFFD, silently changing the value. */
const LONE_SURROGATE = /\p{Cs}/u;
const isText = (v: unknown): v is string => typeof v === 'string' && !LONE_SURROGATE.test(v);
/** 1–64 characters (code points, as `quoteIdent` and MySQL count them). */
const isName = (v: unknown): v is string => {
  if (!isText(v) || v.length === 0) return false;
  const chars = [...v].length;
  return chars >= 1 && chars <= MAX_IDENT_CHARS;
};
const isEditValue = (v: unknown): v is DbEditValue => v === null || isText(v);
/**
 * A key / original value: a string, NULL, or a finite number. An integer past 2^53 is refused:
 * JSON.parse already rounded it, so it could name a different row.
 */
const isKeyValue = (v: unknown): v is DbKeyValue =>
  v === null || isText(v) || (typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));

/** A plain object of 0–max names → values, copied with own data properties only (`__proto__` stays a key). */
function record<T>(raw: unknown, isValue: (v: unknown) => v is T, max: number): Record<string, T> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > max) return null;
  for (const [k, v] of entries) if (!isName(k) || !isValue(v)) return null;
  return Object.fromEntries(entries) as Record<string, T>;
}

/** Every own key is one of `keys` (strict bodies: an unknown field is a 400, never ignored). */
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const BODY_KEYS = ['schema', 'table', 'changes', 'dryRun', 'confirmed', 'tabId'] as const;
/** A console tab id (a Submit from a console result). */
const TAB_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const CHANGE_KEYS = { insert: ['op', 'values'], update: ['op', 'key', 'set', 'original'], delete: ['op', 'key'] } as const;

function parseChange(raw: unknown): DbRowChange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (c.op !== 'insert' && c.op !== 'update' && c.op !== 'delete') return null;
  if (!onlyKeys(c, CHANGE_KEYS[c.op])) return null;
  if (c.op === 'insert') {
    const values = record(c.values, isEditValue, MAX_COLUMNS);
    return values ? { op: 'insert', values } : null;
  }
  const key = record(c.key, isKeyValue, MAX_COLUMNS);
  if (!key || Object.keys(key).length === 0) return null;
  if (c.op === 'delete') return { op: 'delete', key };
  const set = record(c.set, isEditValue, MAX_COLUMNS);
  const original = record(c.original, isKeyValue, MAX_COLUMNS);
  return set && original ? { op: 'update', key, set, original } : null;
}

/** Shape only (types, sizes, names 1–64, no unknown keys); null → 400 `Couldn’t read the changes. Reload the window and try again.` */
export function parseChangeset(body: unknown): DbChangesetRequest | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!onlyKeys(b, BODY_KEYS)) return null;
  if (!isName(b.schema) || !isName(b.table) || !Array.isArray(b.changes)) return null;
  if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') return null;
  if (b.confirmed !== undefined && typeof b.confirmed !== 'boolean') return null;
  if (b.tabId !== undefined && (typeof b.tabId !== 'string' || !TAB_ID_RE.test(b.tabId))) return null;
  const changes: DbRowChange[] = [];
  for (const raw of b.changes) {
    const c = parseChange(raw);
    if (!c) return null;
    changes.push(c);
  }
  const out: DbChangesetRequest = { schema: b.schema, table: b.table, changes };
  if (b.dryRun !== undefined) out.dryRun = b.dryRun;
  if (b.confirmed !== undefined) out.confirmed = b.confirmed;
  if (b.tabId !== undefined) out.tabId = b.tabId;
  return out;
}

// ---------------------------------------------------------------- plan

/** Types whose `=` / `<=>` round trip is unreliable: no optimistic check on them. */
const NO_COMPARE_RE = /^(float|double|real|json)\b/i;
const comparable = (c: DbColumnInfo): boolean => !NO_COMPARE_RE.test(c.type.trim()) && !isBinaryType(c.type);

type Refusal = Extract<ChangesetPlan, { ok: false }>;
const refuse = (status: 400 | 409, error: string): Refusal => ({ ok: false, status, error });

const own = <T>(o: Record<string, T>, k: string): boolean => Object.hasOwn(o, k);
/** The names a change writes (`set` / `values`). */
const written = (c: DbRowChange): string[] => (c.op === 'update' ? Object.keys(c.set) : c.op === 'insert' ? Object.keys(c.values) : []);
/** 7 and '7' name the same row. */
const keyText = (v: DbKeyValue): string | null => (v === null ? null : String(v));

export function planChangeset(req: DbChangesetRequest, detail: DbTableDetail): ChangesetPlan {
  const pk = detail.columns.filter((c) => c.primaryKey);
  if (pk.length === 0) return refuse(409, 'This table has no primary key, so its rows can’t be edited.');
  if (pk.some((c) => isBinaryType(c.type))) return refuse(409, 'This table’s primary key is binary, so its rows can’t be edited here.');
  if ([req.schema, req.table, ...detail.columns.map((c) => c.name)].some((n) => n.includes('?'))) {
    return refuse(409, 'This table’s name or one of its column names holds “?”, so its rows can’t be edited here.');
  }
  if (!isTransactionalEngine(detail.engine)) {
    return refuse(409, `This table’s engine (${detail.engine || 'unknown'}) can’t roll back a failed submit, so its rows can’t be edited here.`);
  }
  const { changes } = req;
  if (changes.length === 0) return refuse(400, 'There are no changes to submit.');
  if (changes.length > MAX_CHANGES_PER_SUBMIT) return refuse(400, `A submit can hold at most ${MAX_CHANGES_PER_SUBMIT} changes.`);

  const byName = new Map(detail.columns.map((c) => [c.name, c]));
  const keyed = changes.filter((c): c is Exclude<DbRowChange, { op: 'insert' }> => c.op !== 'insert');

  // One pass per condition, in the order of the refusal table: the first match wins.
  for (const c of keyed) {
    const names = Object.keys(c.key);
    if (names.length !== pk.length || !pk.every((p) => own(c.key, p.name) && c.key[p.name] !== null)) {
      return refuse(400, 'Each change must name its row by the whole primary key.');
    }
  }
  for (const c of changes) for (const n of written(c)) if (!byName.has(n)) return refuse(400, `Unknown column: ${n}.`);
  for (const c of changes) for (const n of written(c)) if (byName.get(n)!.generated) return refuse(400, `${n} is a generated column, so it can’t be set.`);
  for (const c of changes) for (const n of written(c)) if (isBinaryType(byName.get(n)!.type)) return refuse(400, `${n} holds binary data, which can’t be edited here.`);
  for (const c of changes) {
    if (c.op !== 'update') continue;
    const set = Object.keys(c.set);
    if (set.length === 0 || Object.keys(c.original).length !== set.length || !set.every((n) => own(c.original, n))) return refuse(400, PARSE_ERROR);
    // An edited key column: its original must be the key the change names.
    if (pk.some((p) => own(c.set, p.name) && keyText(c.original[p.name]) !== keyText(c.key[p.name]))) return refuse(400, PARSE_ERROR);
  }
  const seen = new Set<string>();
  for (const c of keyed) {
    const id = JSON.stringify(pk.map((p) => keyText(c.key[p.name])));
    if (seen.has(id)) return refuse(400, 'A row appears in more than one change.');
    seen.add(id);
  }

  const T = `${quoteIdent(req.schema)}.${quoteIdent(req.table)}`;
  const whereKey = pk.map((p) => `${quoteIdent(p.name)} = ?`).join(' AND ');
  // Keys and originals bind as text, never as JS numbers: against a VARCHAR column `= 5` coerces
  // loosely ('5', '05', ' 5', '5x' all match), so one DELETE / UPDATE could hit several rows.
  // '5' still compares exactly against INT / DECIMAL / BIGINT columns. (`set` / `values` are
  // already strings or NULL: parseChangeset admits nothing else.)
  const keyParams = (key: Record<string, DbKeyValue>) => pk.map((p) => keyText(key[p.name]));
  // Columns in table order, never the request object's order.
  const pick = (o: Record<string, unknown>) => detail.columns.filter((col) => own(o, col.name));

  const deletes: PlannedChange[] = [];
  const updates: PlannedChange[] = [];
  const inserts: PlannedChange[] = [];
  changes.forEach((c, change) => {
    if (c.op === 'delete') {
      deletes.push({ change, op: 'delete', sql: `DELETE FROM ${T} WHERE ${whereKey}`, params: keyParams(c.key) });
    } else if (c.op === 'update') {
      const cols = pick(c.set);
      // Optimistic check: each edited column still holds what was loaded. The key columns are
      // already matched by the key itself.
      const checked = cols.filter((col) => !col.primaryKey && comparable(col));
      const sql = `UPDATE ${T} SET ${cols.map((col) => `${quoteIdent(col.name)} = ?`).join(', ')} WHERE ${whereKey}`
        + checked.map((col) => ` AND ${quoteIdent(col.name)} <=> ?`).join('');
      const params: DbKeyValue[] = [...cols.map((col) => c.set[col.name]), ...keyParams(c.key), ...checked.map((col) => keyText(c.original[col.name]))];
      updates.push({ change, op: 'update', sql, params });
    } else {
      const cols = pick(c.values);
      const sql = cols.length === 0
        ? `INSERT INTO ${T} () VALUES ()`
        : `INSERT INTO ${T} (${cols.map((col) => quoteIdent(col.name)).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      inserts.push({ change, op: 'insert', sql, params: cols.map((col) => c.values[col.name]) });
    }
  });
  return {
    ok: true,
    statements: [...deletes, ...updates, ...inserts],
    counts: { updates: updates.length, inserts: inserts.length, deletes: deletes.length },
  };
}

/**
 * The statement as mysql2 will send it (`format` from 'mysql2'), for the preview only: never
 * execute it. Run `sql` with `params` instead: the connection's own formatter follows the
 * server's NO_BACKSLASH_ESCAPES status flag (mysql2 ^3.26.6), while this standalone `format`
 * always escapes with backslashes (the server's default mode).
 */
export function displaySql(p: PlannedChange): string {
  return format(p.sql, p.params);
}
