/**
 * Best-effort redaction of password literals in SQL (G15), for the statement history.
 *
 * A single linear pass tokenizes the text the way MySQL reads it: whitespace and comments
 * (`/* … *\/`, `-- …`, `# …`) separate tokens and are never tokens themselves, while the body of
 * an executable comment (`/*!80000 … *\/`) is read as SQL. Quoted literals end at their closing
 * quote (after backslash escapes and doubled quotes) or at the end of the input, introducers
 * (`N'…'`, `X'…'`, `B'…'`, `_utf8mb4'…'`) belong to their literal, and adjacent literals
 * (`'a' 'b'`) form one value. A literal value becomes `'***'` when it follows:
 *   - `IDENTIFIED [WITH plugin] BY|AS`
 *   - any word ending in PASSWORD (`PASSWORD 'x'`, `IDENTIFIED BY PASSWORD 'x'`, server OPTIONS)
 *   - `REPLACE` (the old password of ALTER USER)
 *   - `…PASSWORD(` (`PASSWORD('x')`)
 *   - `…PASSWORD =` (`MASTER_PASSWORD = 'x'`, `SET PASSWORD = 'x'`), or `=` after `SET PASSWORD [FOR user]`
 * Backtick identifiers and every other literal are left as they are.
 */

type Tok = { k: 'word' | 'lit' | 'punct' | 'ident'; s: number; e: number; u: string };

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 160;
const isWordChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
const isDigit = (c: number) => c >= 48 && c <= 57;

/** Index just past a quoted run that starts at `i`; the end of the input when it never closes. */
function endQuoted(sql: string, i: number, q: string, backslash: boolean): number {
  const n = sql.length;
  let j = i + 1;
  while (j < n) {
    const ch = sql[j];
    if (backslash && ch === '\\') { j += 2; continue; }
    if (ch === q) {
      if (sql[j + 1] === q) { j += 2; continue; }
      return j + 1;
    }
    j++;
  }
  return n;
}

function lex(sql: string): Tok[] {
  const toks: Tok[] = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql.charCodeAt(i);
    const ch = sql[i];
    if (isSpace(c)) { i++; continue; }
    if (ch === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!' || sql[i + 2] === '+') {
        // Executable comment or optimizer hint: skip the opener, read the body as SQL.
        i += 3;
        while (i < n && isDigit(sql.charCodeAt(i))) i++;
        continue;
      }
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (ch === '*' && sql[i + 1] === '/') { i += 2; continue; } // the end of an executable comment
    if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= n || isSpace(sql.charCodeAt(i + 2))))) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const e = endQuoted(sql, i, ch, true);
      toks.push({ k: 'lit', s: i, e, u: '' });
      i = e;
      continue;
    }
    if (ch === '`') {
      const e = endQuoted(sql, i, '`', false);
      toks.push({ k: 'ident', s: i, e, u: '' });
      i = e;
      continue;
    }
    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(sql.charCodeAt(j))) j++;
      const w = sql.slice(i, j);
      // N'…', X'…', B'…': the letter is part of the literal.
      if (j - i === 1 && /[NnXxBb]/.test(w) && sql[j] === "'") {
        const e = endQuoted(sql, j, "'", true);
        toks.push({ k: 'lit', s: i, e, u: '' });
        i = e;
        continue;
      }
      // _charset'…' or _charset '…': the introducer is part of the literal.
      if (w.length > 1 && w[0] === '_') {
        let k = j;
        while (k < n && isSpace(sql.charCodeAt(k))) k++;
        if (sql[k] === "'" || sql[k] === '"') {
          const e = endQuoted(sql, k, sql[k], true);
          toks.push({ k: 'lit', s: i, e, u: '' });
          i = e;
          continue;
        }
      }
      toks.push({ k: 'word', s: i, e: j, u: w.toUpperCase() });
      i = j;
      continue;
    }
    toks.push({ k: 'punct', s: i, e: i + 1, u: ch });
    i++;
  }
  return toks;
}

/** Adjacent literals (only whitespace or comments between them) become one literal token. */
function mergeLiterals(toks: Tok[]): Tok[] {
  const out: Tok[] = [];
  for (const t of toks) {
    const last = out[out.length - 1];
    if (t.k === 'lit' && last?.k === 'lit') out[out.length - 1] = { ...last, e: t.e };
    else out.push(t);
  }
  return out;
}

/** How far back `SET PASSWORD [FOR user] =` is looked for (the user spec is a few tokens). */
const SET_PASSWORD_LOOKBACK = 16;

const word = (t: Tok | undefined): string | undefined => (t?.k === 'word' ? t.u : undefined);
const endsPassword = (t: Tok | undefined): boolean => word(t)?.endsWith('PASSWORD') ?? false;

function isSecret(toks: Tok[], i: number): boolean {
  const p1 = toks[i - 1];
  const p2 = toks[i - 2];
  if (!p1) return false;
  if (endsPassword(p1) || word(p1) === 'REPLACE') return true;
  if (p1.k === 'punct' && p1.u === '(' && endsPassword(p2)) return true;
  if (p1.k === 'punct' && p1.u === '=') {
    if (endsPassword(p2)) return true;
    for (let j = i - 2; j >= 1 && j >= i - SET_PASSWORD_LOOKBACK; j--) {
      if (toks[j].k === 'punct' && toks[j].u === ';') break;
      if (word(toks[j]) === 'PASSWORD' && word(toks[j - 1]) === 'SET') return true;
    }
    return false;
  }
  const w1 = word(p1);
  if (w1 === 'BY' || w1 === 'AS') {
    if (word(p2) === 'IDENTIFIED') return true;
    if (word(toks[i - 3]) === 'WITH' && word(toks[i - 4]) === 'IDENTIFIED') return true;
  }
  return false;
}

/** The redacted text and the raw text of every literal it hid. */
function redact(sql: string): { text: string; hidden: string[] } {
  const toks = mergeLiterals(lex(sql));
  let text = '';
  let at = 0;
  const hidden: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== 'lit' || !isSecret(toks, i)) continue;
    text += `${sql.slice(at, t.s)}'***'`;
    hidden.push(sql.slice(t.s, t.e));
    at = t.e;
  }
  return { text: text + sql.slice(at), hidden };
}

export function redactSqlSecrets(sql: string): string {
  return redact(sql).text;
}

/** Hidden values shorter than this are not searched for in error text (they would match anywhere). */
const MIN_ECHO_CHARS = 3;
/** At most this many hidden values are searched for in error text (each search is a pass over it). */
const MAX_ECHO_VALUES = 32;
const NEAR = "near '";
const AT_LINE = "' at line";

/**
 * An error about `sql`, with its password literals hidden. MySQL quotes the statement from the
 * failing token on (`… near '<sql>' at line N`, possibly cut): that fragment is redacted as SQL.
 * Then every literal value the SQL redaction hid (its quoted text and its inner text) is
 * replaced wherever the error echoes it, and the whole message is redacted as SQL once more.
 */
export function redactErrorSecrets(error: string, sql: string): string {
  let out = error;
  const at = out.indexOf(NEAR);
  if (at >= 0) {
    const start = at + NEAR.length;
    let end = out.lastIndexOf(AT_LINE);
    if (end < start) end = out.length;
    out = out.slice(0, start) + redactSqlSecrets(out.slice(start, end)) + out.slice(end);
  }
  const values = new Set<string>();
  for (const h of redact(sql).hidden.slice(0, MAX_ECHO_VALUES)) {
    values.add(h);
    // The inner text: drop an introducer and the outer quotes (an unterminated one has no closing quote).
    const open = h.search(/['"]/);
    const inner = h.slice(open + 1, h.length > open + 1 && h.endsWith(h[open]) ? -1 : undefined);
    values.add(inner);
  }
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    if (v.length >= MIN_ECHO_CHARS) out = out.split(v).join('***');
  }
  return redactSqlSecrets(out);
}
