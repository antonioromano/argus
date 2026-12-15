/*
 * Databases beta: splitting a console's text into statements (MySQL dialect, with DELIMITER).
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
 * - A `DELIMITER x` line (case-insensitive) changes the terminator from there on, like the mysql
 *   client. It is a command only where a statement may start and alone on its line (spaces / tabs
 *   before it, nothing but the word after); it is never a statement and never sent. The delimiter
 *   is checked before comments (`DELIMITER #` wins over `#`). A malformed one is refused:
 *   `parseScript` reports it as `problem` and drops everything after it.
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

/** The refused DELIMITER line: offsets into the text, 1-based line, the inline copy. */
export interface DelimiterProblem { start: number; end: number; line: number; message: string }
export interface SqlScript { spans: SqlSpan[]; problem: DelimiterProblem | null }

interface Scan extends SqlScript {
  unterminated: boolean;
  /**
   * Each accepted DELIMITER line: where its keyword starts, where its text ends (`lineEnd`), where
   * the next line starts (`end`), and the terminator in effect from there on.
   */
  changes: { start: number; lineEnd: number; end: number; delimiter: string }[];
}

const KEYWORD = 'delimiter';

/**
 * A `DELIMITER` command at `i`: only where a statement may start (the caller checks the segment
 * holds nothing but whitespace and comments) and only with nothing but spaces / tabs before it on
 * its line. Returns null when `i` is not one; otherwise the line's end (before `\r\n`) and either
 * the new terminator or the refusal copy.
 */
function delimiterCommand(
  text: string, i: number,
): { lineEnd: number; next: number; delimiter?: string; problem?: keyof typeof PROBLEM_COPY } | null {
  if (text.slice(i, i + KEYWORD.length).toLowerCase() !== KEYWORD) return null;
  const after = text[i + KEYWORD.length];
  if (after !== undefined && after > ' ') return null;
  let k = i;
  while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
  if (k > 0 && text[k - 1] !== '\n') return null;

  const nl = text.indexOf('\n', i);
  const next = nl < 0 ? text.length : nl;
  const lineEnd = next > i && text[next - 1] === '\r' ? next - 1 : next;
  let j = i + KEYWORD.length;
  while (text[j] === ' ' || text[j] === '\t') j++;
  let w = j;
  while (w < text.length && text[w] > ' ') w++;
  const word = text.slice(j, w);
  let rest = w;
  while (rest < next && text[rest] <= ' ') rest++;
  if (word === '') return { lineEnd, next, problem: 'needs' };
  if (/['"`\\]/.test(word)) return { lineEnd, next, problem: 'chars' };
  if (rest < next) return { lineEnd, next, problem: 'trailing' };
  return { lineEnd, next, delimiter: word };
}

const PROBLEM_COPY = {
  chars: 'a delimiter can\u2019t contain a quote, backtick or backslash.',
  needs: 'DELIMITER needs a delimiter after it, such as $$.',
  trailing: 'put nothing after the delimiter on its line.',
} as const;

function scan(text: string, backslash: boolean, initialDelimiter: string): Scan {
  if (initialDelimiter === '') initialDelimiter = ';'; // '' would match at every offset and never advance
  const spans: SqlSpan[] = [];
  const changes: Scan['changes'] = [];
  const n = text.length;
  let delimiter = initialDelimiter;
  let segStart = 0;
  /** The segment holds something other than whitespace and comments. */
  let hasCode = false;
  let unterminated = false;
  let problem: DelimiterProblem | null = null;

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
    if (!hasCode && (c === 'd' || c === 'D')) {
      const cmd = delimiterCommand(text, i);
      if (cmd) {
        if (cmd.delimiter === undefined) {
          let start = i;
          while (start > 0 && text[start - 1] !== '\n') start--;
          let line = 1;
          for (let k = text.indexOf('\n'); k >= 0 && k < i; k = text.indexOf('\n', k + 1)) line++;
          problem = {
            start, end: cmd.lineEnd, line,
            message: `Line ${line}: ${PROBLEM_COPY[cmd.problem!]}`,
          };
          break;
        }
        delimiter = cmd.delimiter;
        changes.push({ start: i, lineEnd: cmd.lineEnd, end: cmd.next, delimiter });
        i = cmd.next;
        segStart = i;
        continue;
      }
    }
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
    if (text.startsWith(delimiter, i)) {
      close(i);
      i += delimiter.length;
      segStart = i;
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
    if (!isSpace(c)) hasCode = true;
    i++;
  }
  if (!problem) close(n);
  return { spans, problem, unterminated, changes };
}

/** Splits like the console runs: `delimiter` is the terminator in effect at the start of `text`. */
function parse(text: string, delimiter: string): Scan {
  const byDefault = scan(text, true, delimiter);
  if (!byDefault.unterminated) return byDefault;
  const noBackslash = scan(text, false, delimiter);
  return noBackslash.unterminated ? byDefault : noBackslash;
}

/** Spans plus the refused DELIMITER line, if any (spans after it are dropped). */
export function parseScript(text: string, delimiter = ';'): SqlScript {
  const { spans, problem } = parse(text, delimiter);
  return { spans, problem };
}

export function splitSql(text: string, delimiter = ';'): SqlSpan[] {
  return parse(text, delimiter).spans;
}

/**
 * The statement to run for a cursor at `offset`: the last one that starts at or before it (so
 * the cursor right after a `;` or on the blank lines below still runs that statement), or the
 * first one when the cursor is above every statement. Null when there is none, and at or after
 * a refused DELIMITER line.
 */
export function statementAt(text: string, offset: number): SqlSpan | null {
  const { spans, problem } = parse(text, ';');
  if (problem && offset >= problem.start) return null;
  if (spans.length === 0) return null;
  let pick = spans[0];
  for (const s of spans) {
    if (s.start > offset) break;
    pick = s;
  }
  return pick;
}

/** The terminator in effect at `offset` (after every DELIMITER line before it); null at or after a refused line. */
export function delimiterAt(text: string, offset: number): string | null {
  const { problem, changes } = parse(text, ';');
  if (problem && offset >= problem.start) return null;
  let delimiter = ';';
  for (const c of changes) {
    if (c.end > offset) break;
    delimiter = c.delimiter;
  }
  return delimiter;
}

/**
 * Does a selection from `start` to `end` begin or end inside a DELIMITER line (accepted or
 * refused)? Its text would then hold part of the command, sent as SQL (T3-m1).
 */
export function selectionCutsDelimiter(text: string, start: number, end: number): boolean {
  const { changes, problem } = parse(text, ';');
  const lines = changes.map((c) => ({ start: c.start, end: c.lineEnd }));
  if (problem) lines.push({ start: problem.start, end: problem.end });
  const inside = (l: { start: number; end: number }, x: number) => x > l.start && x < l.end;
  return lines.some((l) => inside(l, start) || inside(l, end));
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
