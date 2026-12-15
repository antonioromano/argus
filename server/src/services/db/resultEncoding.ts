import type { DbCell, DbCellLong } from '@argus/shared';
import { CELL_CAP_BYTES, EMIT_CAP_BYTES } from './limits.js';

/** The first `maxBytes` UTF-8 bytes of `buf` as text, backed off to a whole character. */
function utf8Prefix(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = Math.max(0, maxBytes);
  // buf[end] is the first byte left out: while it continues a character, that character is cut.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * The first `capBytes` UTF-8 bytes of `s`, backed off to a whole character. Encodes only a
 * head of the string: each UTF-16 unit is at least one UTF-8 byte, so `capBytes` units (one
 * more if the last starts a surrogate pair) hold the prefix.
 */
function stringPrefix(s: string, capBytes: number): string {
  let units = Math.max(0, capBytes);
  const last = s.charCodeAt(units - 1);
  if (last >= 0xd800 && last <= 0xdbff) units++;
  return utf8Prefix(Buffer.from(s.slice(0, units), 'utf8'), capBytes);
}

function textCell(s: string, capBytes: number, totalBytes = Buffer.byteLength(s)): DbCell {
  if (totalBytes <= capBytes) return s;
  return { kind: 'text', preview: stringPrefix(s, capBytes), bytes: totalBytes, truncated: true };
}

function binaryCell(buf: Uint8Array, capHexChars: number): DbCellLong {
  const keep = Math.floor(capHexChars / 2);
  const shown = buf.length > keep ? buf.subarray(0, keep) : buf;
  return { kind: 'binary', preview: '0x' + Buffer.from(shown.buffer, shown.byteOffset, shown.byteLength).toString('hex'), bytes: buf.length, truncated: buf.length > keep };
}

/**
 * A driver value as a cell. Strings pass through exactly (BIGINT, DECIMAL, DATETIME and JSON
 * arrive as strings) unless longer than `capBytes` UTF-8 bytes, then they become a preview cut
 * on a character boundary; binary values become a hex preview of at most `capBytes` hex characters.
 */
export function encodeCellCapped(v: unknown, capBytes: number): DbCell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return textCell(v, capBytes);
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  if (v instanceof Uint8Array) return binaryCell(v, capBytes);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (typeof v === 'object') {
    let json: string | undefined;
    try { json = JSON.stringify(v); } catch { /* cyclic: fall through */ }
    return textCell(json ?? String(v), capBytes);
  }
  return textCell(String(v), capBytes);
}

/** A driver value as it goes to the client: `encodeCellCapped` at CELL_CAP_BYTES. */
export function encodeCell(v: unknown): DbCell {
  return encodeCellCapped(v, CELL_CAP_BYTES);
}

/** A cell's preview cut to `budget` bytes (hex characters for binary). Numbers and nulls are kept. */
function shrinkCell(c: DbCell, budget: number): DbCell {
  if (c === null || typeof c === 'number') return c;
  if (typeof c === 'string') {
    const total = Buffer.byteLength(c);
    if (total <= budget) return c;
    return { kind: 'text', preview: utf8Prefix(Buffer.from(c, 'utf8'), budget), bytes: total, truncated: true };
  }
  if (c.kind === 'text') {
    if (Buffer.byteLength(c.preview) <= budget) return c;
    return { kind: 'text', preview: utf8Prefix(Buffer.from(c.preview, 'utf8'), budget), bytes: c.bytes, truncated: true };
  }
  const hex = c.preview.slice(2);
  if (hex.length <= budget) return c;
  return { kind: 'binary', preview: '0x' + hex.slice(0, Math.floor(budget / 2) * 2), bytes: c.bytes, truncated: true };
}

const chunkBytes = (rows: DbCell[][]) => Buffer.byteLength(JSON.stringify(rows));

/**
 * A row whose `[row]` JSON is over `capBytes`, with its text and binary previews shrunk until
 * it fits (or until there is nothing left to shrink: numbers and nulls stay). Never split.
 */
function fitRow(row: DbCell[], capBytes: number): DbCell[] {
  let budget = Math.floor(capBytes / Math.max(1, row.length));
  let fitted = row.map((c) => shrinkCell(c, budget));
  // JSON escaping and the per-cell object envelope can still overshoot: halve until it fits.
  while (budget > 0 && chunkBytes([fitted]) > capBytes) {
    budget = Math.floor(budget / 2);
    fitted = row.map((c) => shrinkCell(c, budget));
  }
  return fitted;
}

/**
 * Collects encoded rows and hands them to `flush` in chunks whose rows JSON stays within
 * `capBytes` UTF-8 bytes. `offset` is the index of a chunk's first row, counted from
 * `startOffset`. A row is never split across chunks: one wider than the cap has its long
 * cells shrunk to fit, and goes alone if it still doesn't.
 */
export class ChunkBuffer {
  private rows: DbCell[][] = [];
  /** JSON bytes of `rows` as an array: brackets + rows + commas. */
  private size = 2;
  private offset: number;

  constructor(
    private readonly flush: (rows: DbCell[][], offset: number) => void,
    startOffset: number,
    private readonly capBytes: number = EMIT_CAP_BYTES,
  ) {
    this.offset = startOffset;
  }

  push(row: DbCell[]): void {
    let rowBytes = Buffer.byteLength(JSON.stringify(row));
    if (rowBytes + 2 > this.capBytes) {
      row = fitRow(row, this.capBytes);
      rowBytes = Buffer.byteLength(JSON.stringify(row));
    }
    if (this.rows.length > 0 && this.size + 1 + rowBytes > this.capBytes) this.end();
    this.size += (this.rows.length > 0 ? 1 : 0) + rowBytes;
    this.rows.push(row);
  }

  /** Flushes what is held; nothing when empty. */
  end(): void {
    if (this.rows.length === 0) return;
    const rows = this.rows;
    const offset = this.offset;
    this.offset += rows.length;
    this.rows = [];
    this.size = 2;
    this.flush(rows, offset);
  }
}
