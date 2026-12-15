/*
 * Databases beta: splitting a console's text into statements (MySQL dialect, no DELIMITER).
 *
 * The server runs one statement per call (`multipleStatements: false`) and classifies each on
 * its own, so splitting is a client convenience, not a safety boundary. It follows MySQL's
 * lexer where a `;` could hide:
 * - `'…'` and `"…"` close on the same quote; a doubled quote escapes it. A backslash escapes
 *   too under the default sql_mode. When that reading leaves a quote open and the
 *   NO_BACKSLASH_ESCAPES reading does not (`'C:\'`), the second reading is used.
 * - `` `…` `` is an identifier (doubled backtick escapes).
 * - `#` and `-- ` comments run to the end of the line. `--` starts a comment only before an
 *   ASCII char <= 0x20 (space, tab, newline, control) or the end of the text: `--x` is code.
 * - `/* … *\/` is skipped (to the end of the text when unterminated). An executable or hint
 *   comment (`/*!`, `/*M!`, `/*+`) is skipped for `;` but counts as code, so a statement made
 *   only of one is kept.
 * Statements that hold nothing but whitespace and comments are dropped.
 */

/** Same values as server/src/services/db/limits.ts (scripts/check-dep-sync.mjs keeps them in sync). */
export const MAX_STATEMENTS_PER_RUN = 100;
/** Console text, in UTF-8 bytes. */
export const CONSOLE_TEXT_MAX_BYTES = 262144;
/** A run's statements, as the UTF-8 bytes of their JSON (under the socket's 1 MB message cap). */
export const RUN_STATEMENTS_MAX_BYTES = 786432;

const encoder = new TextEncoder();
/** UTF-8 length, as the server's `Buffer.byteLength` counts it. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** A statement: offsets into the text, `sql === text.slice(start, end)`, trimmed, no trailing `;`. */
export interface SqlSpan { start: number; end: number; sql: string }

const isSpace = (c: string): boolean => c <= ' ';

/** `--` at `i` starts a comment (MySQL: an ASCII char <= 0x20 or the end must follow). */
function dashComment(text: string, i: number): boolean {
  return text[i] === '-' && text[i + 1] === '-' && (i + 2 >= text.length || text[i + 2] <= ' ');
}

interface Scan { spans: SqlSpan[]; unterminated: boolean }

function scan(text: string, backslash: boolean): Scan {
  const spans: SqlSpan[] = [];
  const n = text.length;
  let segStart = 0;
  /** The segment holds something other than whitespace and comments. */
  let hasCode = false;
  let unterminated = false;

  const close = (end: number) => {
    if (hasCode) {
      let s = segStart;
      let e = end;
      while (s < e && isSpace(text[s])) s++;
      while (e > s && isSpace(text[e - 1])) e--;
      spans.push({ start: s, end: e, sql: text.slice(s, e) });
    }
    hasCode = false;
  };

  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      hasCode = true;
      const escapes = backslash && c !== '`';
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = text[j];
        if (escapes && d === '\\') { j += 2; continue; }
        if (d === c) {
          if (text[j + 1] === c) { j += 2; continue; }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) { unterminated = true; i = n; break; }
      i = j + 1;
      continue;
    }
    if (c === '#' || dashComment(text, i)) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      // `/*! */`, `/*M! */` and `/*+ */` may run on the server (mysqldump's `/*!40101 SET … */`):
      // a statement made of one is code, and the server classifier decides about it.
      if (/^\/\*(?:!|M!|\+)/.test(text.slice(i, i + 4))) hasCode = true;
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === ';') {
      close(i);
      segStart = i + 1;
      i++;
      continue;
    }
    if (!isSpace(c)) hasCode = true;
    i++;
  }
  close(n);
  return { spans, unterminated };
}

export function splitSql(text: string): SqlSpan[] {
  const byDefault = scan(text, true);
  if (!byDefault.unterminated) return byDefault.spans;
  const noBackslash = scan(text, false);
  return noBackslash.unterminated ? byDefault.spans : noBackslash.spans;
}

/**
 * The statement to run for a cursor at `offset`: the last one that starts at or before it (so
 * the cursor right after a `;` or on the blank lines below still runs that statement), or the
 * first one when the cursor is above every statement. Null when there is none.
 */
export function statementAt(text: string, offset: number): SqlSpan | null {
  const spans = splitSql(text);
  if (spans.length === 0) return null;
  let pick = spans[0];
  for (const s of spans) {
    if (s.start > offset) break;
    pick = s;
  }
  return pick;
}

/** The server's refusal for a run past its limits, word for word, or null when it fits. */
export function runLimitError(statements: readonly string[]): string | null {
  if (statements.length > MAX_STATEMENTS_PER_RUN) return `A run can hold at most ${MAX_STATEMENTS_PER_RUN} statements.`;
  if (utf8Bytes(JSON.stringify(statements)) > RUN_STATEMENTS_MAX_BYTES) {
    return 'This script is too long to run in one go. Split it into smaller runs.';
  }
  return null;
}

/** Leading whitespace and plain comments (an executable or hint comment `/*!`, `/*M!`, `/*+` is code). */
const LEADING_NOISE_RE = /^(?:\s+|\/\*(?![!+]|M!)[\s\S]*?\*\/|(?:#|--(?=\s|$))[^\n]*(?:\n|$))*/;

/**
 * May a statement run again on its own to reload its rows after a grid Submit? Only one that
 * starts as a read: SELECT, WITH, TABLE or `(`, after leading whitespace and comments. Anything
 * else (CALL, a write that returned rows…) could do again what it did, so it isn't re-run.
 */
export function rerunsSafely(sql: string): boolean {
  const rest = sql.replace(LEADING_NOISE_RE, '');
  return /^(?:(?:select|with|table)\b|\()/i.test(rest);
}
