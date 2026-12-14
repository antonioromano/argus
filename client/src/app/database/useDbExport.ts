import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import type { DataSourceView, DbCell, DbExportOptions, DbExportRequest, DbExportStatus, DbResultColumn } from '@argus/shared';
import { api, DbExportConfirmError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { myWindowId } from '../../utils/windowId.js';
import { selectedData } from './copyCells.js';
import { dbExports, EXPORT_FAILED } from './exportTracker.js';
import type { GridSelection } from './gridSelection.js';

export { exportDoneMessage, EXPORT_POLL_MS } from './exportTracker.js';

/*
 * Databases beta: one results panel's export. `start` sends the request (the server opens the
 * save dialog as a sheet on this window, so the renderer never sees a path), then hands the
 * running export to the window's tracker (exportTracker), which polls it and says how it ended
 * even after this panel or its tab is gone. `active` is this panel's running export, by `key`
 * (the tab's run store), so a table tab shown again finds its export.
 *
 * One export at a time per panel: from the moment `start` is called (the save dialog is still
 * open) until the export ends, `exporting` is true and another `start` does nothing. While
 * `paused` (a hidden console) the panel doesn't follow progress. A prod whole export the server
 * wants confirmed comes back as `needsConfirm` for the caller to ask about.
 */

/**
 * The most bytes the export route parses (server routes/databases.ts EXPORT_BODY_LIMIT; pinned
 * by scripts/check-dep-sync.mjs). A rows body over it is a 413, so the sheet points to Whole result.
 */
export const EXPORT_BODY_MAX_BYTES = 33554432;
/** Room left for the options, the column list and the JSON around the rows. */
const BODY_MARGIN = 0.95;

/** An upper bound on a string's bytes inside JSON: UTF-8, with quotes and escapes. */
function jsonBytes(text: string): number {
  let n = text.length + 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20) n += 5;
    else if (c === 0x22 || c === 0x5c) n += 1;
    else if (c >= 0x800) n += 2;
    else if (c >= 0x80) n += 1;
  }
  return n;
}

function cellBytes(c: DbCell): number {
  if (c === null) return 4;
  if (typeof c === 'number') return 24;
  if (typeof c === 'string') return jsonBytes(c);
  return jsonBytes(c.preview) + 64;
}

/**
 * Whether these rows (only the columns `cols`) would make an export body too large to send.
 * Stops counting at the limit, so a huge result costs no more than the limit to check.
 */
export function rowsTooLarge(rows: readonly DbCell[][], cols: readonly number[], max = EXPORT_BODY_MAX_BYTES): boolean {
  const budget = max * BODY_MARGIN;
  let n = 0;
  for (const row of rows) {
    n += 2 + cols.length;
    for (const c of cols) n += cellBytes(row[c] ?? null);
    if (n > budget) return true;
  }
  return false;
}

/** The server's words (writers.ts DELIMITER_MESSAGE; pinned by scripts/check-dep-sync.mjs). */
export const DELIMITER_MESSAGE = 'The delimiter and the quote must each be one character, not a line break, and different from each other.';

/** The server's rule (writers.ts validDelimiters; pinned by scripts/check-dep-sync.mjs): one character each, not CR or LF, not the same. */
export function validDelimiters(delimiter: string, quote: string): boolean {
  const one = (c: string) => c.length === 1 && c !== '\r' && c !== '\n';
  return one(delimiter) && one(quote) && delimiter !== quote;
}

export interface DbExportHandle {
  active: DbExportStatus | null;
  /** An export is starting (the save dialog is open) or running: another one waits. */
  exporting: boolean;
  /** A request the server wants confirmed (prod, whole result); resend it with `confirmed: true`. */
  needsConfirm: DbExportRequest | null;
  start(req: DbExportRequest): Promise<void>;
  cancel(): Promise<void>;
  dismissConfirm(): void;
}

const noSubscribe = () => () => {};

export function useDbExport(dataSource: DataSourceView, opts: { key?: object; paused?: boolean } = {}): DbExportHandle {
  const [ownKey] = useState<object>(() => ({}));
  const key = opts.key ?? ownKey;
  const paused = opts.paused ?? false;
  const active = useSyncExternalStore(paused ? noSubscribe : dbExports.subscribe, () => dbExports.forKey(key));
  const [needsConfirm, setNeedsConfirm] = useState<DbExportRequest | null>(null);
  const pending = useRef(false);
  const [starting, setStarting] = useState(false);

  const start = useCallback(async (req: DbExportRequest) => {
    if (pending.current || dbExports.forKey(key)) return;
    pending.current = true;
    setStarting(true);
    setNeedsConfirm(null);
    try {
      const s = await api.startDbExport(dataSource.id, { ...req, windowId: myWindowId });
      if (!('canceled' in s)) dbExports.track(s, key);
    } catch (err) {
      if (err instanceof DbExportConfirmError) setNeedsConfirm(req);
      else toastError(err, EXPORT_FAILED);
    } finally {
      pending.current = false;
      setStarting(false);
    }
  }, [dataSource.id, key]);

  const activeId = active?.id ?? null;
  const cancel = useCallback(async () => {
    if (activeId) await dbExports.cancel(activeId);
  }, [activeId]);

  const dismissConfirm = useCallback(() => setNeedsConfirm(null), []);

  return { active, exporting: starting || active !== null, needsConfirm, start, cancel, dismissConfirm };
}

/** What the Export sheet hands back: the rows to take and how to write them. */
export interface ExportChoice {
  scope: 'selection' | 'loaded' | 'whole';
  options: DbExportOptions;
}

export interface ExportContext {
  name: string;
  /** The result's columns and loaded rows (unsorted), and the grid's sort (`order[view]` = data row). */
  columns: DbResultColumn[];
  rows: DbCell[][];
  order: readonly number[] | null;
  selection: GridSelection | null;
  /** Where the server finds the statement again for a whole export. */
  source: { tabId: string; runId: string; index: number };
}

/** Only the fields the server takes (it refuses unknown keys). */
const pickColumn = (c: DbResultColumn): DbResultColumn => ({
  name: c.name, type: c.type, schema: c.schema, table: c.table, tableAlias: c.tableAlias,
  orgName: c.orgName, primaryKey: c.primaryKey, numeric: c.numeric,
});

/**
 * The columns whose cells a rows request carries: the ones written (`cols`) and every primary-key
 * column, which the server needs to complete a cut value by key (as Copy does). Ascending.
 */
export function exportSentColumns(columns: readonly DbResultColumn[], cols: readonly number[]): number[] {
  const sent = new Set(cols);
  columns.forEach((c, i) => { if (c.primaryKey) sent.add(i); });
  return [...sent].sort((a, b) => a - b);
}

/**
 * The export request for a choice. Selection: its block of loaded rows (G14) in view order;
 * loaded rows: all of them in view order; whole result: the statement run again on the server.
 * A rows request always carries every column, so the server can complete a cut value by its
 * table's key even when the key isn't selected; `cols` says which to write (omitted when all).
 * Cells of columns that are neither written nor a key are sent as null.
 */
export function buildExportRequest(choice: ExportChoice, ctx: ExportContext): DbExportRequest {
  const base = { name: ctx.name, options: choice.options };
  if (choice.scope === 'whole') return { ...base, scope: 'whole', source: { ...ctx.source } };
  const all: GridSelection = { kind: 'all' };
  const sel = choice.scope === 'selection' && ctx.selection ? ctx.selection : all;
  const { rows, cols } = selectedData(sel, ctx.order, ctx.rows.length, ctx.columns.length);
  const sent = new Set(exportSentColumns(ctx.columns, cols));
  const identity = cols.length === ctx.columns.length && cols.every((c, i) => c === i);
  return {
    ...base,
    scope: 'rows',
    columns: ctx.columns.map(pickColumn),
    ...(identity ? {} : { cols }),
    rows: rows.map((d) => ctx.columns.map((_, c) => (sent.has(c) ? ctx.rows[d]![c] ?? null : null))),
  };
}

/** A file name to suggest: the table when every column comes from the same one, else "result". */
export function exportName(columns: readonly DbResultColumn[]): string {
  const table = columns[0]?.table ?? '';
  return table !== '' && columns.every((c) => c.table === table) ? table : 'result';
}
