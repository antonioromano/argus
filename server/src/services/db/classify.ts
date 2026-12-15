/**
 * Conservative read/write classification of one console statement (MySQL dialect).
 *
 * This decides whether a statement may run on a read-only data source and whether a
 * prod-colored source asks for confirmation first, so every doubt resolves to `write`:
 * empty input, unknown leading keywords, unterminated quotes in every reading, control bytes,
 * and anything the tokenizer is not sure about.
 *
 * The tokenizer follows MySQL's lexer where it matters for hiding tokens:
 * - `'…'`, `"…"` are skipped with doubled-quote escapes, and backslash escapes in one
 *   reading but not in another (NO_BACKSLASH_ESCAPES, ANSI_QUOTES). The statement is a write
 *   if any reading that lexes cleanly says write. A reading that ends inside a quote is a
 *   syntax error on a server in that mode, so it cannot run and is ignored.
 * - `` `…` `` is an identifier: never a keyword.
 * - `#` and `-- ` comments run to `\n`. `--` starts a comment only before an ASCII
 *   char <= 0x20 or end of input; `--` before another ASCII char is code, and `--` before any
 *   non-ASCII char (a non-ASCII space included) fails closed.
 * - `/* … *\/` is skipped. `/*! … *\/`, `/*!NNNNN … *\/`, `/*M! … *\/` and `/*+ … *\/` are read
 *   both as code and as a skipped comment, every combination for up to 4 of them: MySQL runs a
 *   versioned comment at or below its version and skips it otherwise. Such a body holding a
 *   quote, backtick, `#`, `--` or `/*`, an unterminated one, or a fifth one, fails closed.
 * - NUL, DEL and C1 control characters anywhere fail closed (MySQL may count a control
 *   character after `--` as whitespace).
 * - Non-ASCII characters split words, so a keyword glued to one is still seen.
 *
 * Known limits (accepted, preflight F19): a stored function with side effects called from a
 * SELECT classifies as read, and so do lock / sleep functions such as GET_LOCK(). A
 * `/*+ MAX_EXECUTION_TIME(0) *\/` hint lifts the session's server-side cap; the client timer
 * still stops the statement. Read-only sources keep the `SET SESSION TRANSACTION READ ONLY`
 * backstop for what this lexical check cannot see.
 */

export type StatementKind = 'read' | 'write';

type Token = { kind: 'word'; text: string } | { kind: 'ident' } | { kind: 'punct'; text: string };

interface Reading {
  /** Backslash escapes inside `'…'`. */
  singleBackslash: boolean;
  /** Backslash escapes inside `"…"`. */
  doubleBackslash: boolean;
}

const READINGS: Reading[] = [
  { singleBackslash: true, doubleBackslash: true },
  { singleBackslash: false, doubleBackslash: false },
  { singleBackslash: true, doubleBackslash: false },
  { singleBackslash: false, doubleBackslash: true },
];

/** `tokens`, or `unterminated` (cannot run in this mode), or `reject` (fail closed). */
type LexResult = Token[] | 'unterminated' | 'reject';

function isWordChar(c: string): boolean {
  return /[A-Za-z0-9_$]/.test(c);
}

/** Most executable / hint comments read both ways; past this the statement fails closed. */
const MAX_EXEC_COMMENTS = 4;

/**
 * Lexes `sql` under quote reading `r`. Executable and hint comments are read as code when
 * their bit in `execMask` is set, else skipped as plain comments (MySQL skips `/*!NNNNN` above
 * the server version, `/*+` away from the first keyword, `/*M!` always).
 */
function lex(sql: string, r: Reading, execMask: number): LexResult {
  const out: Token[] = [];
  const n = sql.length;
  let i = 0;
  let execIndex = 0;
  let execEnd = -1; // index of the `*/` closing the executable comment being read as code
  while (i < n) {
    const c = sql[i];
    if (c <= ' ') { i++; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const backslash = c === "'" ? r.singleBackslash : c === '"' ? r.doubleBackslash : false;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = sql[j];
        if (backslash && d === '\\') { j += 2; continue; }
        if (d === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return 'unterminated';
      out.push(c === '`' ? { kind: 'ident' } : { kind: 'punct', text: 'str' });
      i = j + 1;
      continue;
    }
    // `--` before a non-ASCII character: a server whose charset counts it as a space would read a
    // comment where we read code. Sessions pin utf8mb4 (NBSP is not a space there); fail closed anyway.
    if (c === '-' && sql[i + 1] === '-' && i + 2 < n && sql.charCodeAt(i + 2) > 0x7f) return 'reject';
    if (c === '#' || (c === '-' && sql[i + 1] === '-' && (i + 2 >= n || sql[i + 2] <= ' '))) {
      const nl = sql.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      i = end;
      continue;
    }
    if (i === execEnd) { // `*/` closing an executable comment read as code
      execEnd = -1;
      i += 2;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const executable = /^\/\*(?:!|M!|\+)/.exec(sql.slice(i, i + 4));
      if (executable) {
        // Unterminated, or a body whose quotes / comments would lex differently in the two
        // readings: fail closed rather than track where each reading thinks the comment ends.
        if (end < 0) return 'reject';
        const body = sql.slice(i + executable[0].length, end);
        if (/['"`#]|--|\/\*/.test(body)) return 'reject';
        if (execIndex >= MAX_EXEC_COMMENTS) return 'reject';
        const asCode = (execMask & (1 << execIndex)) !== 0;
        execIndex++;
        if (!asCode) { i = end + 2; continue; }
        execEnd = end;
        i += executable[0].length;
        while (i < end && /[0-9]/.test(sql[i])) i++;
        continue;
      }
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(sql[j])) j++;
      out.push({ kind: 'word', text: sql.slice(i, j).toUpperCase() });
      i = j;
      continue;
    }
    if (c === ':' && sql[i + 1] === '=') {
      out.push({ kind: 'punct', text: ':=' });
      i += 2;
      continue;
    }
    // Any other character, non-ASCII ones included, is a separator.
    out.push({ kind: 'punct', text: c });
    i++;
  }
  return out;
}

/** Words that make any statement a write, wherever they appear. */
const ALWAYS_WRITE = new Set(['INTO', 'OUTFILE', 'DUMPFILE', 'LOCK', 'SHARE']);
/** Words that make a read-kind statement (SELECT, WITH, TABLE, VALUES) a write. */
const WRITE_IN_READ = new Set(['DELETE', 'UPDATE']);
/** Also writes in a read-kind statement, unless used as the string function `NAME(`. */
const WRITE_UNLESS_CALL = new Set(['INSERT', 'REPLACE']);
const READ_KINDS = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES']);

/** The word and, for a word led by a digit (`1INTO`, `5INTO` after `1.`), every suffix of it. */
function wordForms(text: string): string[] {
  if (!/^[0-9]/.test(text)) return [text];
  const forms: string[] = [];
  for (let k = 0; k < text.length; k++) forms.push(text.slice(k));
  return forms;
}

function hasWord(tokens: Token[], set: Set<string>): boolean {
  return tokens.some((t) => t.kind === 'word' && wordForms(t.text).some((f) => set.has(f)));
}

function isWord(t: Token | undefined, text: string): boolean {
  return t?.kind === 'word' && t.text === text;
}

function classifySegment(tokens: Token[]): StatementKind {
  if (tokens.length === 0) return 'write';
  if (hasWord(tokens, ALWAYS_WRITE)) return 'write';
  if (tokens.some((t) => t.kind === 'punct' && t.text === ':=')) return 'write';

  let k = 0;
  while (k < tokens.length && tokens[k].kind === 'punct' && (tokens[k] as { text: string }).text === '(') k++;
  const lead = tokens[k];
  if (lead?.kind !== 'word') return 'write';

  if (READ_KINDS.has(lead.text)) {
    if (hasWord(tokens, WRITE_IN_READ)) return 'write';
    for (let m = 0; m < tokens.length; m++) {
      const t = tokens[m];
      if (t.kind !== 'word' || !wordForms(t.text).some((f) => WRITE_UNLESS_CALL.has(f))) continue;
      const next = tokens[m + 1];
      if (!(next?.kind === 'punct' && next.text === '(')) return 'write';
    }
    return 'read';
  }
  if (k > 0) return 'write'; // `(` before anything but a read kind

  if (lead.text === 'SHOW' || lead.text === 'USE') return 'read';
  if (lead.text === 'EXPLAIN' || lead.text === 'DESC' || lead.text === 'DESCRIBE') {
    const at = tokens.findIndex((t) => isWord(t, 'ANALYZE'));
    if (at < 0) return 'read';
    // EXPLAIN ANALYZE runs the statement: classify what follows, past `FORMAT = name`.
    let rest = at + 1;
    while (isWord(tokens[rest], 'FORMAT')) {
      rest++;
      const eq = tokens[rest];
      if (eq?.kind === 'punct' && eq.text === '=') rest++;
      rest++;
    }
    return classifySegment(tokens.slice(rest));
  }
  return 'write';
}

function classifyTokens(tokens: Token[]): StatementKind {
  const segments: Token[][] = [[]];
  for (const t of tokens) {
    if (t.kind === 'punct' && t.text === ';') segments.push([]);
    else segments[segments.length - 1].push(t);
  }
  const statements = segments.filter((s) => s.length > 0);
  if (statements.length === 0) return 'write';
  return statements.every((s) => classifySegment(s) === 'read') ? 'read' : 'write';
}

/** `read` only when every way MySQL could lex `sql` reads it as a read. */
export function classifyStatement(sql: string): StatementKind {
  // NUL ends a MySQL comment early; DEL and C1 controls may count as `-- ` whitespace.
  if (/[\u0000\u007f-\u009f]/.test(sql)) return 'write';
  let lexed = 0;
  for (const reading of READINGS) {
    for (let mask = 0; mask < 1 << MAX_EXEC_COMMENTS; mask++) {
      const tokens = lex(sql, reading, mask);
      if (tokens === 'reject') return 'write';
      if (tokens === 'unterminated') continue;
      lexed++;
      if (classifyTokens(tokens) === 'write') return 'write';
    }
  }
  return lexed > 0 ? 'read' : 'write';
}

const SET_OPERATORS = new Set(['UNION', 'INTERSECT', 'EXCEPT']);

/** A UNION, INTERSECT or EXCEPT outside every parenthesis of `tokens`. */
function topLevelSetOperation(tokens: Token[]): boolean {
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === 'punct' && t.text === '(') depth++;
    else if (t.kind === 'punct' && t.text === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && t.kind === 'word' && wordForms(t.text).some((f) => SET_OPERATORS.has(f))) return true;
  }
  return false;
}

/**
 * Does `sql` combine rows with a top-level set operation (UNION, INTERSECT, EXCEPT)? Its rows
 * may then come from other tables than the one its column metadata names, so the grid must not
 * edit them. Strings, comments and quoted identifiers hide the words, as in classifyStatement;
 * a set operation inside parentheses (a subquery in WHERE … IN) only filters the rows, so it
 * doesn't count. Every doubt (a reading that names one, a statement that can't be lexed) is yes.
 */
export function hasSetOperation(sql: string): boolean {
  if (/[\u0000\u007f-\u009f]/.test(sql)) return true;
  let lexed = 0;
  for (const reading of READINGS) {
    for (let mask = 0; mask < 1 << MAX_EXEC_COMMENTS; mask++) {
      const tokens = lex(sql, reading, mask);
      if (tokens === 'reject') return true;
      if (tokens === 'unterminated') continue;
      lexed++;
      if (topLevelSetOperation(tokens)) return true;
    }
  }
  return lexed === 0;
}

/** Most characters in a MySQL identifier (the renderer's copy in copyFormats.ts is pinned by scripts/check-dep-sync.mjs). */
export const MAX_IDENT_CHARS = 64;

/** A MySQL identifier in backticks, with backticks inside doubled. */
export function quoteIdent(name: string): string {
  const chars = [...name].length;
  if (chars === 0) throw new Error('An identifier cannot be empty.');
  if (chars > MAX_IDENT_CHARS) throw new Error(`An identifier is at most ${MAX_IDENT_CHARS} characters.`);
  return '`' + name.replace(/`/g, '``') + '`';
}
