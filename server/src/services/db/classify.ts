/**
 * Conservative read/write classification of one console statement (MySQL dialect).
 *
 * This decides whether a statement may run on a read-only data source and whether a
 * prod-colored source asks for confirmation first, so every doubt resolves to `write`:
 * empty input, unknown leading keywords, unterminated quotes in every reading, a NUL byte,
 * and anything the tokenizer is not sure about.
 *
 * The tokenizer follows MySQL's lexer where it matters for hiding tokens:
 * - `'…'`, `"…"` are skipped with doubled-quote escapes, and backslash escapes in one
 *   reading but not in another (NO_BACKSLASH_ESCAPES, ANSI_QUOTES). The statement is a write
 *   if any reading that lexes cleanly says write. A reading that ends inside a quote is a
 *   syntax error on a server in that mode, so it cannot run and is ignored.
 * - `` `…` `` is an identifier: never a keyword.
 * - `#` and `-- ` comments run to `\n`. `--` starts a comment only before an ASCII
 *   char <= 0x20 or end of input; `--` before anything else (a non-ASCII space included) is code.
 * - `/* … *\/` is skipped. `/*! … *\/`, `/*!NNNNN … *\/`, `/*M! … *\/` and `/*+ … *\/` are read
 *   as code: MySQL executes versioned comments.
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

function lex(sql: string, r: Reading): LexResult {
  const out: Token[] = [];
  const n = sql.length;
  let i = 0;
  let inExec = false;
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
    if (c === '#' || (c === '-' && sql[i + 1] === '-' && (i + 2 >= n || sql[i + 2] <= ' '))) {
      const nl = sql.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      i = end;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const executable = /^\/\*(?:!|M!|\+)/.exec(sql.slice(i, i + 4));
      if (executable) {
        if (inExec) return 'reject';
        inExec = true;
        i += executable[0].length;
        while (i < n && /[0-9]/.test(sql[i])) i++;
        continue;
      }
      if (inExec) return 'reject'; // a comment nested in an executable comment: unclear to MySQL too
      const end = sql.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      i = stop;
      continue;
    }
    if (inExec && c === '*' && sql[i + 1] === '/') {
      inExec = false;
      i += 2;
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
  if (sql.includes('\u0000')) return 'write';
  let lexed = 0;
  for (const reading of READINGS) {
    const tokens = lex(sql, reading);
    if (tokens === 'reject') return 'write';
    if (tokens === 'unterminated') continue;
    lexed++;
    if (classifyTokens(tokens) === 'write') return 'write';
  }
  return lexed > 0 ? 'read' : 'write';
}

/** Most characters in a MySQL identifier. */
const MAX_IDENT_CHARS = 64;

/** A MySQL identifier in backticks, with backticks inside doubled. */
export function quoteIdent(name: string): string {
  const chars = [...name].length;
  if (chars === 0) throw new Error('An identifier cannot be empty.');
  if (chars > MAX_IDENT_CHARS) throw new Error(`An identifier is at most ${MAX_IDENT_CHARS} characters.`);
  return '`' + name.replace(/`/g, '``') + '`';
}
