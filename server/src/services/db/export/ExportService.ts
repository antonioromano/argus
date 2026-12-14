/* Databases beta: export a result to a file the user picks in the native save dialog. */
import { randomBytes, randomUUID } from 'crypto';
import { rename as fsRename } from 'fs/promises';
import { basename, dirname, join } from 'path';
import type {
  DataSource, DbCell, DbCellRequest, DbCellValue, DbExportFormat, DbExportOptions, DbExportRequest, DbExportStart,
  DbExportStatus, DbResultColumn, DbTableDetail,
} from '@argus/shared';
import type { DbConnectOptions, DbDriver, DbRowSink, DbSession } from '../drivers/types.js';
import type { ConsoleService } from '../ConsoleService.js';
import { MESSAGES as CONSOLE_MESSAGES } from '../ConsoleService.js';
import { classifyStatement, quoteIdent } from '../classify.js';
import { describeDbError } from '../connectOptions.js';
import { withDeadline } from '../deadline.js';
import { FULL_VALUE_EXPORT_BUDGET_BYTES, KILL_TIMEOUT_MS } from '../limits.js';
import { DELIMITER_MESSAGE, openWriter as realOpenWriter, validDelimiters, type ExportValue, type ExportWriter } from './writers.js';

/** A whole-result export: its session's `max_execution_time` and the client-side timer. */
export const EXPORT_TIMEOUT_MS = 600000;
/** A finished export's status stays readable this long (the renderer polls it, then offers Reveal). */
export const EXPORT_KEEP_MS = 600000;

export const EXPORT_MESSAGES = {
  invalid: 'Invalid export request.',
  invalidOptions: 'Invalid export options.',
  delimiter: DELIMITER_MESSAGE,
  confirm: 'Confirm the export first.',
  outOfDate: CONSOLE_MESSAGES.outOfDate,
  noHost: 'Export needs the Argus app.',
  dataSourceNotFound: CONSOLE_MESSAGES.dataSourceNotFound,
  secretUnavailable: CONSOLE_MESSAGES.secretUnavailable,
  sqlPartial: "A value couldn't be read in full, so the SQL file wasn't written. Export as CSV instead.",
  /** A disconnect, edit or delete of the data source stopped the export (quit and beta off end it silently). */
  closed: 'Export stopped: the connection was closed.',
  budget: 'Full values stop after 256 MB per export; the rest were written cut at 64 KB.',
} as const;

export function exportTimeoutMessage(ms: number): string {
  const text = ms % 60000 === 0 ? `${ms / 60000} min` : `${Number((ms / 1000).toFixed(3))} s`;
  return `Stopped after ${text} (export timeout).`;
}

/** XLSX values cut to Excel's cell limit or stripped of characters XML can't hold, counted once each. */
export function changedWarning(n: number): string {
  return `${n} ${n === 1 ? 'value was' : 'values were'} changed to fit Excel. Export as CSV for full values.`;
}

/** Injected by Electron main (`setDbExportHost`): the only source of a file path. */
export interface DbExportHost {
  /** `windowId`: the requesting window, for a sheet on it (main falls back to the focused window). */
  pickSavePath(o: { defaultName: string; extension: string; windowId?: string }): Promise<string | null>;
  reveal(path: string): void;
}

/** A refused export, with the HTTP status the route answers with. Message is user-safe. */
export class ExportError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 501 | 502, message: string, readonly confirm = false) {
    super(message);
    this.name = 'ExportError';
  }
}

const EXTENSIONS: Record<DbExportFormat, string> = {
  csv: 'csv', tsv: 'tsv', json: 'json', jsonl: 'jsonl', sql: 'sql', markdown: 'md', xlsx: 'xlsx',
};
export const exportExtension = (format: DbExportFormat): string => EXTENSIONS[format];

/** A suggested file name without path separators, control characters or leading dots; `export` when nothing is left. */
export function sanitizeExportName(name: string): string {
  const trim = (s: string) => s.replace(/^[\s.-]+|[\s.-]+$/g, '');
  const cleaned = trim(trim(name.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, '-')).slice(0, 100));
  return cleaned || 'export';
}

// ---- request validation ----

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const WINDOW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Only these keys, at each level: anything else the client adds is a 400, never passed on. */
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));
const BODY_KEYS = ['options', 'scope', 'confirmed', 'name', 'columns', 'cols', 'rows', 'source', 'windowId'] as const;
const OPTION_KEYS = ['format', 'delimiter', 'quote', 'headers', 'nullAs', 'dates', 'escapeFormulas'] as const;
const SOURCE_KEYS = ['tabId', 'runId', 'index'] as const;
const COLUMN_KEYS = ['name', 'type', 'schema', 'table', 'tableAlias', 'orgName', 'primaryKey', 'numeric'] as const;
const LONG_CELL_KEYS = ['kind', 'preview', 'bytes', 'truncated'] as const;
const MAX_COLUMNS = 4096;
const MAX_NAME = 256;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown, max = MAX_NAME): v is string => typeof v === 'string' && v.length <= max;
const HEX_PREVIEW = /^0x(?:[0-9a-f]{2})*$/i;

function validOptions(o: unknown): DbExportOptions | string {
  if (isObj(o) && !onlyKeys(o, OPTION_KEYS)) return EXPORT_MESSAGES.invalid;
  if (!isObj(o) || !Object.hasOwn(EXTENSIONS, o.format as string) || typeof o.headers !== 'boolean'
    || (o.nullAs !== 'empty' && o.nullAs !== 'NULL') || (o.dates !== 'asIs' && o.dates !== 'iso')
    || typeof o.escapeFormulas !== 'boolean') {
    return EXPORT_MESSAGES.invalidOptions;
  }
  if (typeof o.delimiter !== 'string' || typeof o.quote !== 'string' || !validDelimiters(o.delimiter, o.quote)) return EXPORT_MESSAGES.delimiter;
  return {
    format: o.format as DbExportFormat, delimiter: o.delimiter as string, quote: o.quote as string,
    headers: o.headers, nullAs: o.nullAs, dates: o.dates, escapeFormulas: o.escapeFormulas,
  };
}

function validColumn(c: unknown): DbResultColumn | null {
  if (!isObj(c) || !onlyKeys(c, COLUMN_KEYS)) return null;
  const { name, type, schema, table, tableAlias, orgName, primaryKey, numeric } = c;
  if (!isStr(name) || !isStr(type, 64) || !isStr(schema) || !isStr(table) || !isStr(tableAlias) || !isStr(orgName)) return null;
  if (typeof primaryKey !== 'boolean' || typeof numeric !== 'boolean') return null;
  return { name, type, schema, table, tableAlias, orgName, primaryKey, numeric };
}

function validCell(c: unknown): boolean {
  if (c === null || typeof c === 'string') return true;
  if (typeof c === 'number') return Number.isFinite(c);
  if (!isObj(c) || !onlyKeys(c, LONG_CELL_KEYS) || (c.kind !== 'text' && c.kind !== 'binary') || typeof c.preview !== 'string' || typeof c.truncated !== 'boolean') return false;
  if (typeof c.bytes !== 'number' || !Number.isSafeInteger(c.bytes) || c.bytes < 0) return false;
  return c.kind === 'text' || HEX_PREVIEW.test(c.preview);
}

/** The body of `POST /:id/exports`, checked and copied field by field; a string is the 400 message. */
export function validateExportRequest(body: unknown): DbExportRequest | string {
  if (!isObj(body) || !onlyKeys(body, BODY_KEYS) || typeof body.name !== 'string' || body.name.length > 255) return EXPORT_MESSAGES.invalid;
  if (body.confirmed !== undefined && typeof body.confirmed !== 'boolean') return EXPORT_MESSAGES.invalid;
  if (body.windowId !== undefined && (typeof body.windowId !== 'string' || !WINDOW_ID_RE.test(body.windowId))) return EXPORT_MESSAGES.invalid;
  const options = validOptions(body.options);
  if (typeof options === 'string') return options;
  const out: DbExportRequest = { options, scope: 'rows', name: body.name };
  if (body.confirmed !== undefined) out.confirmed = body.confirmed as boolean;
  if (body.windowId !== undefined) out.windowId = body.windowId as string;
  if (body.scope === 'whole') {
    const s = body.source;
    if (body.columns !== undefined || body.rows !== undefined || body.cols !== undefined) return EXPORT_MESSAGES.invalid;
    if (!isObj(s) || !onlyKeys(s, SOURCE_KEYS) || typeof s.tabId !== 'string' || !ID_RE.test(s.tabId) || !isStr(s.runId, 128) || s.runId === ''
      || typeof s.index !== 'number' || !Number.isSafeInteger(s.index) || s.index < 0) {
      return EXPORT_MESSAGES.invalid;
    }
    out.scope = 'whole';
    out.source = { tabId: s.tabId, runId: s.runId, index: s.index };
    return out;
  }
  if (body.source !== undefined) return EXPORT_MESSAGES.invalid;
  if (body.scope !== 'rows' || !Array.isArray(body.columns) || !Array.isArray(body.rows)) return EXPORT_MESSAGES.invalid;
  if (body.columns.length === 0 || body.columns.length > MAX_COLUMNS) return EXPORT_MESSAGES.invalid;
  const columns: DbResultColumn[] = [];
  for (const c of body.columns) {
    const col = validColumn(c);
    if (!col) return EXPORT_MESSAGES.invalid;
    columns.push(col);
  }
  for (const row of body.rows) {
    if (!Array.isArray(row) || row.length !== columns.length || !row.every(validCell)) return EXPORT_MESSAGES.invalid;
  }
  if (body.cols !== undefined) {
    // The columns to write, by index into `columns` (the rest only carry the key that completes a value).
    const cols = body.cols;
    if (!Array.isArray(cols) || cols.length === 0 || cols.length > columns.length) return EXPORT_MESSAGES.invalid;
    if (!cols.every((c) => typeof c === 'number' && Number.isSafeInteger(c) && c >= 0 && c < columns.length)) return EXPORT_MESSAGES.invalid;
    if (new Set(cols).size !== cols.length) return EXPORT_MESSAGES.invalid;
    out.cols = [...cols] as number[];
  }
  out.columns = columns;
  out.rows = body.rows as DbCell[][];
  return out;
}

// ---- values ----

/** A driver value as the writers take it: binary stays a Buffer (a hex string would be quoted in SQL). */
export function toExportValue(v: unknown): ExportValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (typeof v === 'object') {
    try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
  }
  return String(v);
}

const hexBuffer = (preview: string) => Buffer.from(preview.slice(2), 'hex');

// ---- the service ----

export interface ExportServiceDeps {
  /** The wiring's single driver, the same one ConnectionManager and ConsoleService get (G1). */
  driver: Pick<DbDriver, 'openSession'>;
  /** null → unknown data source. May throw (Keychain). */
  resolve: (dataSourceId: string) => DbConnectOptions | null;
  dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
  host: () => DbExportHost | undefined;
  statementOf: ConsoleService['statementOf'];
  /**
   * A table's detail (its primary key), for completing cut values; asked once per table per export.
   * With `mayOpen` false it only uses a pool that is already open (never on a close path).
   */
  describe: (dataSourceId: string, schema: string, table: string, mayOpen: boolean) => Promise<DbTableDetail | null>;
  /**
   * A cell's full value by primary key (null when it can't be read: no key, gone, too large).
   * With `mayOpen` false it only uses a pool that is already open (never on a close path).
   */
  fetchCell: (dataSourceId: string, req: DbCellRequest, detail: DbTableDetail, mayOpen: boolean) => Promise<DbCellValue | null>;
  /** KILL QUERY on the side connection; with `mayOpen` false it never opens a pool (close paths). */
  kill: (dataSourceId: string, threadId: number, mayOpen: boolean) => Promise<void>;
  openWriter?: (path: string, opts: DbExportOptions) => ExportWriter;
  /** Moves the finished temp file over the target. Tests pass a fake. */
  rename?: (from: string, to: string) => Promise<void>;
  timeoutMs?: number;
  keepMs?: number;
  /** Tests only: the per-export budget of fetched full values (default FULL_VALUE_EXPORT_BUDGET_BYTES). */
  fullValueBudget?: number;
}

/** `closed`: quit or beta off (ends silently); `dropped`: the data source was disconnected, edited or deleted. */
type StopReason = 'cancel' | 'timeout' | 'closed' | 'dropped';

/** A whole-result export: the statement, where it runs, and the schema it ran in (undefined: a table tab's SELECT names it). */
interface Whole { sql: string; opts: DbConnectOptions; schema?: string | null }

interface Job {
  id: string;
  dataSourceId: string;
  /** The target the user picked. */
  path: string;
  /** Where the file is written: beside the target, renamed over it only on success. */
  tmpPath: string;
  fileName: string;
  state: DbExportStatus['state'];
  rows: number;
  error?: string;
  truncatedCells: number;
  changedCells: number;
  /** Table details asked for while completing cut values, by schema and table: one describe each. */
  tables: Map<string, Promise<DbTableDetail | null>>;
  /** Bytes of full values fetched so far, against the budget. */
  fullBytes: number;
  /** The budget ran out: the remaining cut values are written as previews. */
  overBudget: boolean;
  stop: StopReason | null;
  /** The session of a whole-result export while its statement runs. */
  session: DbSession | null;
  killing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
  /** Settles (never rejects) once the file is finished or removed. */
  done: Promise<void>;
}

/**
 * Writes a result to a file chosen in the save dialog: the rows the renderer sent (`rows`), or
 * the statement run again on its own READ ONLY session (`whole`). The path comes only from the
 * injected host and never leaves the server: statuses carry the base name. A failed, cancelled,
 * timed-out or closed export removes its file.
 */
export class ExportService {
  private readonly jobs = new Map<string, Job>();
  /** Bumped by every close of a data source (and by closeAll): a dialog that was open across one starts nothing. */
  private readonly closes = new Map<string, number>();
  private closedAll = 0;
  private readonly timeoutMs: number;
  private readonly keepMs: number;
  private readonly openWriter: (path: string, opts: DbExportOptions) => ExportWriter;
  private readonly rename: (from: string, to: string) => Promise<void>;
  private readonly fullValueBudget: number;

  constructor(private readonly deps: ExportServiceDeps) {
    this.timeoutMs = deps.timeoutMs ?? EXPORT_TIMEOUT_MS;
    this.keepMs = deps.keepMs ?? EXPORT_KEEP_MS;
    this.openWriter = deps.openWriter ?? realOpenWriter;
    this.rename = deps.rename ?? fsRename;
    this.fullValueBudget = deps.fullValueBudget ?? FULL_VALUE_EXPORT_BUDGET_BYTES;
  }

  /** Validates, asks for a path, and resolves as soon as writing begins. Throws ExportError when refused. */
  async start(dataSourceId: string, body: DbExportRequest): Promise<DbExportStart> {
    const req = validateExportRequest(body);
    if (typeof req === 'string') throw new ExportError(400, req);
    const ds = this.deps.dataSource(dataSourceId);
    if (!ds) throw new ExportError(404, EXPORT_MESSAGES.dataSourceNotFound);
    const host = this.deps.host();
    if (!host) throw new ExportError(501, EXPORT_MESSAGES.noHost);

    let whole: Whole | null = null;
    if (req.scope === 'whole') {
      if (ds.color === 'prod' && req.confirmed !== true) throw new ExportError(409, EXPORT_MESSAGES.confirm, true);
      const { tabId, runId, index } = req.source!;
      const st = this.deps.statementOf(tabId, runId, index);
      // Only a read runs again, never with parameters: the SQL may hold quoted names with a `?`
      // of their own, which mysql2 would bind into (G4).
      if (!st || st.dataSourceId !== dataSourceId || st.params.length > 0 || classifyStatement(st.sql) !== 'read') {
        throw new ExportError(409, EXPORT_MESSAGES.outOfDate);
      }
      let opts: DbConnectOptions | null;
      try {
        opts = this.deps.resolve(dataSourceId);
      } catch {
        throw new ExportError(502, EXPORT_MESSAGES.secretUnavailable);
      }
      if (!opts) throw new ExportError(404, EXPORT_MESSAGES.dataSourceNotFound);
      whole = { sql: st.sql, opts, schema: st.schema };
    }

    const closeMark = this.closeMark(dataSourceId);
    const extension = exportExtension(req.options.format);
    const path = await host.pickSavePath({ defaultName: `${sanitizeExportName(req.name)}.${extension}`, extension, windowId: req.windowId });
    if (!path) return { canceled: true };
    // Disconnected, deleted, edited or switched off while the dialog was open.
    if (this.closeMark(dataSourceId) !== closeMark || !this.deps.dataSource(dataSourceId)) return { canceled: true };

    const job: Job = {
      id: randomUUID(), dataSourceId, path, fileName: basename(path),
      // Beside the target (same volume, so the rename is atomic) and hidden; the user's file stays until success.
      tmpPath: join(dirname(path), `.${basename(path)}.argus-export-${randomBytes(8).toString('hex')}`),
      state: 'running', rows: 0, truncatedCells: 0, changedCells: 0, tables: new Map(), fullBytes: 0, overBudget: false,
      stop: null, session: null, killing: Promise.resolve(), timer: null, done: Promise.resolve(),
    };
    this.jobs.set(job.id, job);
    job.done = this.execute(job, req, whole);
    return this.view(job);
  }

  status(id: string): DbExportStatus | null {
    const job = this.jobs.get(id);
    return job ? this.view(job) : null;
  }

  /** Stops a running export (its file is removed). False for an unknown id. */
  async cancel(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    await this.stop(job, 'cancel');
    return true;
  }

  /** Shows a finished export's file in Finder, by id: the renderer never holds the path. */
  reveal(id: string): boolean {
    const job = this.jobs.get(id);
    const host = this.deps.host();
    if (!job || job.state !== 'done' || !host) return false;
    host.reveal(job.path);
    return true;
  }

  /**
   * Delete / Disconnect / edit of a data source: its running exports stop and their files go,
   * each ending as an error so the tracker says why. Never opens a pool.
   */
  async closeForDataSource(dataSourceId: string): Promise<void> {
    this.closes.set(dataSourceId, (this.closes.get(dataSourceId) ?? 0) + 1);
    await this.closeJobs([...this.jobs.values()].filter((j) => j.dataSourceId === dataSourceId), 'dropped');
  }

  /** Beta off and quit: running exports end as cancelled. Never opens a pool. */
  async closeAll(): Promise<void> {
    this.closedAll++;
    await this.closeJobs([...this.jobs.values()], 'closed');
  }

  // ---- internals ----

  private closeMark(dataSourceId: string): string {
    return `${this.closedAll}:${this.closes.get(dataSourceId) ?? 0}`;
  }

  private async closeJobs(jobs: Job[], reason: 'closed' | 'dropped'): Promise<void> {
    const running = jobs.filter((j) => j.state === 'running');
    await Promise.all(running.map((j) => this.stop(j, reason)));
    await Promise.all(running.map((j) => j.done));
  }

  private view(job: Job): DbExportStatus {
    const v: DbExportStatus = { id: job.id, state: job.state, rows: job.rows, fileName: job.fileName };
    if (job.error !== undefined) v.error = job.error;
    if (job.truncatedCells > 0) v.truncatedCells = job.truncatedCells;
    const warnings: string[] = [];
    if (job.changedCells > 0) {
      v.changedCells = job.changedCells;
      warnings.push(changedWarning(job.changedCells));
    }
    if (job.overBudget) warnings.push(EXPORT_MESSAGES.budget);
    if (warnings.length > 0) v.warning = warnings.join(' ');
    return v;
  }

  private async execute(job: Job, req: DbExportRequest, whole: Whole | null): Promise<void> {
    let writer: ExportWriter | null = null;
    let failure: unknown;
    let renamed = false;
    job.timer = setTimeout(() => { void this.stop(job, 'timeout'); }, this.timeoutMs);
    job.timer.unref?.();
    try {
      writer = this.openWriter(job.tmpPath, req.options);
      if (whole) await this.runWhole(job, writer, whole);
      else await this.writeRows(job, writer, req);
      if (!job.stop) await writer.end();
      if (!job.stop) {
        await this.rename(job.tmpPath, job.path);
        renamed = true;
      }
    } catch (err) {
      failure = err;
    }
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (renamed) {
      job.changedCells = writer?.changedCells() ?? 0;
      job.state = 'done';
    } else {
      // Removes the temp file only: the file the user picked is untouched until a success.
      await writer?.abort().catch((err) => { console.warn('[db] removing a failed export failed:', (err as Error)?.message); });
      if (job.stop === 'cancel' || job.stop === 'closed') job.state = 'cancelled';
      else {
        job.state = 'error';
        job.error = job.stop === 'timeout' ? exportTimeoutMessage(this.timeoutMs)
          : job.stop === 'dropped' ? EXPORT_MESSAGES.closed
            : this.message(job, failure, whole?.opts.password ?? null);
      }
    }
    const expiry = setTimeout(() => { if (this.jobs.get(job.id) === job) this.jobs.delete(job.id); }, this.keepMs);
    expiry.unref?.();
  }

  /** User-safe text: the password redacted, the full path shown as the file's name only. */
  private message(job: Job, err: unknown, password: string | null): string {
    return describeDbError(err, password).split(job.tmpPath).join(job.fileName).split(job.path).join(job.fileName);
  }

  /** The statement again, on a new READ ONLY session (G6) with no parameters (G4), rows awaited (backpressure). */
  private async runWhole(job: Job, writer: ExportWriter, { sql, opts, schema }: Whole): Promise<void> {
    const session = await this.deps.driver.openSession(opts, { maxExecutionMs: this.timeoutMs, readOnly: true });
    if (job.stop) {
      session.destroy();
      return;
    }
    job.session = session;
    const begun: { p: Promise<void> | null } = { p: null };
    const sink: DbRowSink = {
      columns: (columns) => {
        begun.p = writer.begin(columns);
        begun.p.catch(() => {}); // awaited by the first row or after the run
      },
      row: async (values) => {
        await begun.p;
        if (job.stop) return false;
        await writer.row(values.map(toExportValue));
        job.rows++;
        return !job.stop;
      },
    };
    const kill = (threadId: number) => this.killQuery(job, threadId);
    try {
      // The schema the result was produced in (a console `USE` before it), not the connection default.
      if (typeof schema === 'string') {
        await session.run(`USE ${quoteIdent(schema)}`, [], { columns: () => {}, row: () => true }, kill);
        if (job.stop) return;
      }
      await session.run(sql, [], sink, kill);
      if (job.stop) return;
      await (begun.p ?? writer.begin([]));
    } catch (err) {
      if (!job.stop) throw err;
    } finally {
      job.session = null;
      await job.killing;
      if (session.isOpen()) await session.close();
      else session.destroy();
    }
  }

  /**
   * The rows sent, only the columns in `cols` (all when absent). Every column sent stays available
   * to complete a cut value by its key, so a selection without its key column still gets full values.
   */
  private async writeRows(job: Job, writer: ExportWriter, req: DbExportRequest): Promise<void> {
    const columns = req.columns!;
    const cols = req.cols ?? columns.map((_, i) => i);
    await writer.begin(cols.map((i) => columns[i]));
    for (const row of req.rows!) {
      if (job.stop) return;
      const out: ExportValue[] = [];
      for (const i of cols) out.push(await this.cellValue(job, req.options, columns, row, i));
      if (job.stop) return;
      await writer.row(out);
      job.rows++;
    }
  }

  /**
   * A sent cell as the file gets it. A truncated preview is completed by the primary key of its
   * table when the result carries that key; otherwise the preview is written and counted (and an
   * SQL file is refused: partial data never lands in SQL).
   */
  private async cellValue(job: Job, options: DbExportOptions, columns: DbResultColumn[], row: DbCell[], i: number): Promise<ExportValue> {
    const c = row[i];
    if (c === null || typeof c === 'string' || typeof c === 'number') return c;
    // Once stopped, no more lookups: a close path must never reopen the pool they run on (G5).
    if (c.truncated && !job.stop) {
      const full = await this.fullValue(job, columns, row, i);
      if (full) return full.kind === 'binary' ? Buffer.from(full.value, 'hex') : full.value;
      if (options.format === 'sql') throw new Error(EXPORT_MESSAGES.sqlPartial);
      job.truncatedCells++;
    }
    return c.kind === 'binary' ? hexBuffer(c.preview) : c.preview;
  }

  private async fullValue(job: Job, columns: DbResultColumn[], row: DbCell[], i: number): Promise<DbCellValue | null> {
    const column = columns[i];
    if (!column.table || !column.orgName) return null;
    const sameTable = (c: DbResultColumn) => c.schema === column.schema && c.table === column.table && c.tableAlias === column.tableAlias;
    const key: Record<string, string | number> = {};
    let keyed = false;
    for (let j = 0; j < columns.length; j++) {
      const k = columns[j];
      if (!k.primaryKey || !sameTable(k)) continue;
      const v = row[j];
      if ((typeof v !== 'string' && typeof v !== 'number') || !k.orgName || Object.hasOwn(key, k.orgName)) return null;
      key[k.orgName] = v;
      keyed = true;
    }
    if (!keyed || job.overBudget) return null;
    try {
      const detail = await this.tableDetail(job, column.schema, column.table);
      if (!detail || job.stop) return null;
      const full = await this.deps.fetchCell(job.dataSourceId, { schema: column.schema, table: column.table, column: column.orgName, key }, detail, job.stop === null);
      if (!full) return null;
      // Past the budget this value and every later one are written as previews (and SQL is refused).
      if (job.fullBytes + full.bytes > this.fullValueBudget) {
        job.overBudget = true;
        return null;
      }
      job.fullBytes += full.bytes;
      return full;
    } catch {
      return null;
    }
  }

  /** The table's detail, described once per export (a failure is remembered as null). */
  private tableDetail(job: Job, schema: string, table: string): Promise<DbTableDetail | null> {
    const id = JSON.stringify([schema, table]);
    let detail = job.tables.get(id);
    if (!detail) {
      detail = this.deps.describe(job.dataSourceId, schema, table, job.stop === null).catch(() => null);
      job.tables.set(id, detail);
    }
    return detail;
  }

  private killQuery(job: Job, threadId: number): Promise<void> {
    const mayOpen = job.stop !== 'closed' && job.stop !== 'dropped';
    return withDeadline(Promise.resolve().then(() => this.deps.kill(job.dataSourceId, threadId, mayOpen)), KILL_TIMEOUT_MS, 'KILL QUERY timed out');
  }

  /**
   * Stops a running export: KILL QUERY over the side connection when the session can be killed
   * by id (a close path never opens a pool for it), then the session is destroyed either way so
   * the run settles even while a row waits for the disk.
   */
  private stop(job: Job, reason: StopReason): Promise<void> {
    if (job.state !== 'running') return Promise.resolve();
    if (job.stop) return job.killing;
    job.stop = reason;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    const session = job.session;
    if (session) {
      const kill = session.canKill && session.isOpen() ? this.killQuery(job, session.threadId) : Promise.resolve();
      job.killing = kill.catch(() => {}).finally(() => session.destroy());
    }
    return job.killing;
  }
}
