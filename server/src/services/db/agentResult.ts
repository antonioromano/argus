import type { DbCell, DbResultColumn } from '@argus/shared';
import type { DbRowSink } from './drivers/types.js';
import { AGENT_CELL_CAP_BYTES, AGENT_MIN_CELL_BYTES, AGENT_RESULT_CAP_BYTES, AGENT_ROW_CAP } from './limits.js';
import { encodeCellCapped } from './resultEncoding.js';

/** One statement's rows for an agent: cells already rendered by `cellText`. */
export interface AgentRows {
  columns: string[];
  rows: string[][];
  rowCount: number;
  /** The statement had rows left out: past the row cap or the byte budget. */
  more: boolean;
  /** Cells whose value was cut to `cellCapBytes`. */
  cutCells: number;
  cellCapBytes: number;
}

export interface AgentResultCaps { rows: number; cellBytes: number; totalBytes: number; minCellBytes: number }

const DEFAULT_CAPS: AgentResultCaps = {
  rows: AGENT_ROW_CAP,
  cellBytes: AGENT_CELL_CAP_BYTES,
  totalBytes: AGENT_RESULT_CAP_BYTES,
  minCellBytes: AGENT_MIN_CELL_BYTES,
};

const TSV_ESCAPES: Record<string, string> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' };

/**
 * Backslash, tab, newline and carriage return as `\\`, `\t`, `\n`, `\r`, and the other Unicode
 * line breaks (U+0085, U+2028, U+2029) as `\u0085` etc.: one TSV line per row, whatever splits lines.
 */
export function escapeTsv(s: string): string {
  return s.replace(/[\\\t\n\r\u0085\u2028\u2029]/g, (ch) => TSV_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A cell as TSV text. A cut value is its escaped preview, then `… [N bytes, cut]`. */
export function cellText(c: DbCell): string {
  if (c === null) return 'NULL';
  if (typeof c === 'number') return String(c);
  if (typeof c === 'string') return escapeTsv(c);
  const shown = c.kind === 'binary' ? c.preview : escapeTsv(c.preview);
  return c.truncated ? `${shown}… [${c.bytes} bytes, cut]` : shown;
}

const isCut = (c: DbCell) => c !== null && typeof c === 'object' && c.truncated;

/**
 * A DbRowSink that keeps what an agent may read of one statement: at most `rows` rows, each
 * cell cut to a cap that shrinks for wide rows, and the TSV text (header included) within
 * `totalBytes`. The first row is always kept, so a very wide row still shows. `row()` returns
 * false once it refuses a row, so the session stops reading.
 */
export class AgentResultCollector implements DbRowSink {
  private readonly caps: AgentResultCaps;
  private names: string[] = [];
  private cellBytes: number;
  private readonly rows: string[][] = [];
  private bytes = 0;
  private more = false;
  private cutCells = 0;

  constructor(caps: AgentResultCaps = DEFAULT_CAPS) {
    this.caps = caps;
    this.cellBytes = caps.cellBytes;
  }

  columns(cols: DbResultColumn[]): void {
    this.names = cols.map((c) => c.name);
    const share = Math.floor(this.caps.totalBytes / Math.max(1, cols.length));
    this.cellBytes = Math.min(this.caps.cellBytes, Math.max(this.caps.minCellBytes, share));
    this.bytes = Buffer.byteLength(this.names.map(escapeTsv).join('\t')) + 1;
  }

  row(values: unknown[]): boolean {
    if (this.more) return false;
    if (this.rows.length >= this.caps.rows) {
      this.more = true;
      return false;
    }
    const cells = values.map((v) => encodeCellCapped(v, this.cellBytes));
    const texts = cells.map(cellText);
    const lineBytes = Buffer.byteLength(texts.join('\t')) + 1;
    if (this.rows.length > 0 && this.bytes + lineBytes > this.caps.totalBytes) {
      this.more = true;
      return false;
    }
    this.bytes += lineBytes;
    this.cutCells += cells.filter(isCut).length;
    this.rows.push(texts);
    return true;
  }

  result(): AgentRows {
    return { columns: this.names, rows: this.rows, rowCount: this.rows.length, more: this.more, cutCells: this.cutCells, cellCapBytes: this.cellBytes };
  }
}

/** The text an agent reads: a header line, one TSV line per row, then what was left out. */
export function formatAgentRows(r: AgentRows): string {
  const lines = [r.columns.map(escapeTsv).join('\t'), ...r.rows.map((row) => row.join('\t'))];
  if (r.rowCount === 0) lines.push('No rows.');
  else if (r.more) lines.push(`First ${r.rowCount} rows shown; the result has more. Add a LIMIT or a WHERE to narrow it.`);
  else lines.push(r.rowCount === 1 ? '1 row.' : `${r.rowCount} rows.`);
  if (r.cutCells > 0) {
    lines.push(r.cutCells === 1
      ? `1 long value was cut to ${r.cellCapBytes} bytes.`
      : `${r.cutCells} long values were cut to ${r.cellCapBytes} bytes.`);
  }
  return lines.join('\n');
}
