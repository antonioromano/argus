import { describe, it, expect } from 'vitest';
import {
  splitSql, parseScript, delimiterAt, selectionCutsDelimiter, statementAt, runLimitError, rerunsSafely, utf8Bytes, MAX_STATEMENTS_PER_RUN, CONSOLE_TEXT_MAX_BYTES, RUN_STATEMENTS_MAX_BYTES,
} from './sqlStatements.js';

const sqls = (text: string) => splitSql(text).map((s) => s.sql);

describe('splitSql respects quotes and comments', () => {
  it('a ; inside a string does not split', () => {
    expect(sqls("SELECT ';'; SELECT 2")).toEqual(["SELECT ';'", 'SELECT 2']);
    expect(sqls('SELECT ";"; SELECT 2')).toEqual(['SELECT ";"', 'SELECT 2']);
  });

  it('a ; inside backticks does not split', () => {
    expect(sqls('SELECT `a;b`')).toEqual(['SELECT `a;b`']);
    expect(sqls('SELECT `a``;b`; SELECT 2')).toEqual(['SELECT `a``;b`', 'SELECT 2']);
  });

  it('-- followed by a space is a comment kept inside its statement; the ; on the next line ends it', () => {
    expect(sqls('SELECT 1 -- ;\n; SELECT 2')).toEqual(['SELECT 1 -- ;', 'SELECT 2']);
    expect(sqls('SELECT 1 --\t;\n; SELECT 2')).toEqual(['SELECT 1 --\t;', 'SELECT 2']);
  });

  it('--x is not a comment (MySQL needs whitespace or a control char after the dashes)', () => {
    expect(sqls('SELECT 1 --x;\nSELECT 2')).toEqual(['SELECT 1 --x', 'SELECT 2']);
    // A non-ASCII space after the dashes is not whitespace to MySQL either.
    expect(sqls('SELECT 1 --\u00a0;\nSELECT 2')).toEqual(['SELECT 1 --\u00a0', 'SELECT 2']);
  });

  it('-- at the very end of the text is a comment', () => {
    expect(sqls('SELECT 1 --')).toEqual(['SELECT 1 --']);
  });

  it('# and /* */ comments hide ;', () => {
    expect(sqls('SELECT 1 # ;\n; SELECT 2')).toEqual(['SELECT 1 # ;', 'SELECT 2']);
    expect(sqls('SELECT /* ; */ 1; SELECT 2')).toEqual(['SELECT /* ; */ 1', 'SELECT 2']);
    expect(sqls('SELECT /* unterminated ; SELECT 2')).toEqual(['SELECT /* unterminated ; SELECT 2']);
  });

  it('comment markers inside strings are text', () => {
    expect(sqls("SELECT '-- x'; SELECT '#'; SELECT '/*'; SELECT 4")).toEqual(
      ["SELECT '-- x'", "SELECT '#'", "SELECT '/*'", 'SELECT 4'],
    );
  });

  it('doubled quotes escape in every mode', () => {
    expect(sqls("SELECT 'it''s; fine'; SELECT 2")).toEqual(["SELECT 'it''s; fine'", 'SELECT 2']);
  });

  it('backslash escapes by default (MySQL default sql_mode)', () => {
    expect(sqls("SELECT 'it\\'s; fine'; SELECT 2")).toEqual(["SELECT 'it\\'s; fine'", 'SELECT 2']);
  });

  it('falls back to NO_BACKSLASH_ESCAPES when the default reading leaves a quote open', () => {
    // Under backslash escapes the first string never closes; without them it is 'C:\' and two statements.
    expect(sqls("SELECT 'C:\\'; SELECT 2")).toEqual(["SELECT 'C:\\'", 'SELECT 2']);
  });

  it('an unterminated quote in every reading runs to the end as one statement', () => {
    expect(sqls("SELECT 'abc; SELECT 2")).toEqual(["SELECT 'abc; SELECT 2"]);
  });

  it('skips empty statements and comment-only ones', () => {
    expect(sqls(';; SELECT 1;;  ;\n')).toEqual(['SELECT 1']);
    expect(sqls('SELECT 1; -- trailing note')).toEqual(['SELECT 1']);
    expect(sqls('/* only */ ; # only\n')).toEqual([]);
    expect(splitSql('')).toEqual([]);
    expect(splitSql('   \n\t')).toEqual([]);
  });

  it('executable and hint comments count as code (mysqldump output is kept)', () => {
    expect(sqls('/*!40101 SET NAMES utf8 */;\n/*M!100000 SET x = 1 */;')).toEqual(['/*!40101 SET NAMES utf8 */', '/*M!100000 SET x = 1 */']);
    expect(sqls('/*+ hint */; /* plain */;')).toEqual(['/*+ hint */']);
  });

    it('includes a last statement without ;', () => {
    expect(sqls('SELECT 1;\nSELECT 2\n')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('a leading comment belongs to the statement after it', () => {
    expect(sqls('SELECT 1;\n-- next\nSELECT 2')).toEqual(['SELECT 1', '-- next\nSELECT 2']);
  });

  it('offsets map back to text.slice(start, end), trimmed and without the ;', () => {
    const text = "  SELECT ';' ;\n\n  UPDATE t SET a = 1 -- c\n;\r\n SELECT 3  ";
    const spans = splitSql(text);
    expect(spans).toHaveLength(3);
    for (const s of spans) {
      expect(text.slice(s.start, s.end)).toBe(s.sql);
      expect(s.sql).toBe(s.sql.trim());
      expect(s.sql.endsWith(';')).toBe(false);
    }
    expect(spans.map((s) => s.sql)).toEqual(["SELECT ';'", 'UPDATE t SET a = 1 -- c', 'SELECT 3']);
  });
});

describe('statementAt picks the statement before the cursor', () => {
  const text = '\nSELECT 1;\n\nSELECT 2;\n';
  const first = text.indexOf('SELECT 1');
  const second = text.indexOf('SELECT 2');

  it('inside a statement → it', () => {
    expect(statementAt(text, first + 3)?.sql).toBe('SELECT 1');
    expect(statementAt(text, second + 8)?.sql).toBe('SELECT 2');
  });

  it('right after its ; → it', () => {
    expect(statementAt(text, text.indexOf(';') + 1)?.sql).toBe('SELECT 1');
    expect(statementAt(text, text.lastIndexOf(';') + 1)?.sql).toBe('SELECT 2');
  });

  it('on the blank line after it → it', () => {
    expect(statementAt(text, text.indexOf(';') + 2)?.sql).toBe('SELECT 1');
    expect(statementAt(text, text.length)?.sql).toBe('SELECT 2');
  });

  it('at the start of a statement → that statement', () => {
    expect(statementAt(text, second)?.sql).toBe('SELECT 2');
  });

  it('before the first statement on an empty first line → the first', () => {
    expect(statementAt(text, 0)?.sql).toBe('SELECT 1');
  });

  it('empty text (or only comments) → null', () => {
    expect(statementAt('', 0)).toBeNull();
    expect(statementAt('  -- nothing\n', 3)).toBeNull();
  });

  it('clamps an offset outside the text', () => {
    expect(statementAt('SELECT 1', 99)?.sql).toBe('SELECT 1');
    expect(statementAt('SELECT 1', -5)?.sql).toBe('SELECT 1');
  });
});

describe('runLimitError matches the server limits', () => {
  const tooLong = 'This script is too long to run in one go. Split it into smaller runs.';
  it('uses the server values', () => {
    expect(MAX_STATEMENTS_PER_RUN).toBe(100);
    expect(CONSOLE_TEXT_MAX_BYTES).toBe(262144);
    expect(RUN_STATEMENTS_MAX_BYTES).toBe(786432);
  });

  it('allows up to the limits and refuses past them with the server messages', () => {
    expect(runLimitError(Array(100).fill('SELECT 1'))).toBeNull();
    expect(runLimitError(Array(101).fill('SELECT 1'))).toBe('A run can hold at most 100 statements.');
    // JSON `["…"]` adds 4 bytes around one statement.
    expect(runLimitError(['x'.repeat(RUN_STATEMENTS_MAX_BYTES - 4)])).toBeNull();
    expect(runLimitError(['x'.repeat(RUN_STATEMENTS_MAX_BYTES - 3)])).toBe(tooLong);
  });

  it('counts the JSON bytes the socket sends: control characters and multi-byte text', () => {
    expect(runLimitError(['\u0001'.repeat(200000)])).toBe(tooLong);
    expect(runLimitError(['€'.repeat(RUN_STATEMENTS_MAX_BYTES / 3)])).toBe(tooLong);
    expect(utf8Bytes('a€🙂')).toBe(8);
  });
});

describe('rerunsSafely: only a statement that starts as a read runs again after a Submit', () => {
  it('SELECT, WITH, TABLE or ( after leading whitespace and comments, any case', () => {
    for (const sql of [
      'SELECT * FROM t', 'select 1', '  \n\tSelect 1', 'WITH c AS (SELECT 1) SELECT * FROM c', 'table t', '(SELECT 1) UNION (SELECT 2)',
      '/* note */ SELECT 1', '-- note\nSELECT 1', '# note\nSELECT 1', '/* a */ -- b\n # c\n  (SELECT 1)',
    ]) expect(rerunsSafely(sql), sql).toBe(true);
  });
  it('anything else is not run again', () => {
    for (const sql of [
      'CALL proc()', 'call p', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'UPDATE t SET a = 1', 'SELECTX 1', 'tables',
      // An executable comment may hold anything: it isn't stripped.
      '/*!50000 CALL p() */ SELECT 1', '/*+ hint */ SELECT 1', '--x\nSELECT 1', '/* unterminated SELECT 1', '', '   ',
    ]) expect(rerunsSafely(sql), sql).toBe(false);
  });
});

describe('DELIMITER', () => {
  const PROC = 'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND';

  it('makes a procedure one statement, in either case', () => {
    const text = `DELIMITER $$\n${PROC}$$\nDELIMITER ;\nCALL p();`;
    expect(sqls(text)).toEqual([PROC, 'CALL p()']);
    expect(sqls(text.replace('DELIMITER $$', 'delimiter //').replace('END$$', 'END//'))).toEqual([PROC, 'CALL p()']);
  });

  it('handles CRLF and indentation', () => {
    expect(sqls('  DELIMITER $$\r\nSELECT 1$$\r\nSELECT 2$$')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('is not a command mid-statement, in a string, in a comment or after a ; on its line', () => {
    expect(sqls('SELECT 1\nDELIMITER $$')).toEqual(['SELECT 1\nDELIMITER $$']);
    expect(sqls("SELECT '\nDELIMITER $$\n'; SELECT 2")).toEqual(["SELECT '\nDELIMITER $$\n'", 'SELECT 2']);
    expect(sqls('/*\nDELIMITER $$\n*/ SELECT 1; SELECT 2')).toEqual(['/*\nDELIMITER $$\n*/ SELECT 1', 'SELECT 2']);
    expect(sqls('SELECT 1; DELIMITER $$')).toEqual(['SELECT 1', 'DELIMITER $$']);
    expect(sqls('DELIMITERS $$\nSELECT 1;')).toEqual(['DELIMITERS $$\nSELECT 1']);
  });

  it('a delimiter inside a quote or a comment does not end a statement; ; does not split under $$', () => {
    expect(sqls("DELIMITER $$\nSELECT '$$'; SELECT 1 /* $$ */ -- $$\n, 2$$ SELECT 3$$")).toEqual([
      "SELECT '$$'; SELECT 1 /* $$ */ -- $$\n, 2", 'SELECT 3',
    ]);
  });

  it('the delimiter wins over #', () => {
    expect(sqls('DELIMITER #\nSELECT 1#SELECT 2#')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('refuses a malformed line with the exact copy, line and offsets', () => {
    const cases: [string, string][] = [
      ["DELIMITER '$$'", 'Line 2: a delimiter can’t contain a quote, backtick or backslash.'],
      ['DELIMITER `x`', 'Line 2: a delimiter can’t contain a quote, backtick or backslash.'],
      ['DELIMITER a\\b', 'Line 2: a delimiter can’t contain a quote, backtick or backslash.'],
      ['DELIMITER', 'Line 2: DELIMITER needs a delimiter after it, such as $$.'],
      ['DELIMITER $$ -- note', 'Line 2: put nothing after the delimiter on its line.'],
    ];
    for (const [line, message] of cases) {
      const text = `SELECT 1;\n${line}\r\nSELECT 2;`;
      const { spans, problem } = parseScript(text);
      expect(spans.map((s) => s.sql)).toEqual(['SELECT 1']);
      expect(problem).toEqual({ start: 10, end: 10 + line.length, line: 2, message });
    }
    const { spans, problem } = parseScript('SELECT 1;\nDELIMITER "x"\nSELECT 2;');
    expect(spans.map((s) => s.sql)).toEqual(['SELECT 1']);
    expect(problem?.line).toBe(2);
  });

  it('refuses a bare DELIMITER at the very end of the text', () => {
    const { spans, problem } = parseScript('SELECT 1;\nDELIMITER');
    expect(spans.map((x) => x.sql)).toEqual(['SELECT 1']);
    expect(problem).toEqual({ start: 10, end: 19, line: 2, message: 'Line 2: DELIMITER needs a delimiter after it, such as $$.' });
  });

  it('an empty delimiter falls back to ; instead of looping forever', () => {
    expect(splitSql('SELECT 1; SELECT 2', '').map((x) => x.sql)).toEqual(['SELECT 1', 'SELECT 2']);
    expect(parseScript('SELECT 1', '').spans.map((x) => x.sql)).toEqual(['SELECT 1']);
  });

  it('has no problem for a clean script', () => {
    expect(parseScript('SELECT 1; SELECT 2').problem).toBeNull();
  });

  it('runs in the backslash fallback reading too', () => {
    expect(sqls("SELECT 'C:\\';\nDELIMITER $$\nSELECT 2$$")).toEqual(["SELECT 'C:\\'", 'SELECT 2']);
  });

  it('splitSql takes the delimiter in effect at the start', () => {
    expect(splitSql('SELECT 1$$ SELECT 2$$', '$$').map((s) => s.sql)).toEqual(['SELECT 1', 'SELECT 2']);
  });

  const text = `SELECT 0;\nDELIMITER $$\n${PROC}$$\nDELIMITER ;\nCALL p();`;
  it('statementAt returns the whole procedure for a cursor inside it', () => {
    expect(statementAt(text, text.indexOf('SELECT 2'))?.sql).toBe(PROC);
  });

  it('statementAt on a DELIMITER line returns the statement before it', () => {
    expect(statementAt(text, text.indexOf('DELIMITER $$') + 3)?.sql).toBe('SELECT 0');
  });

  it('statementAt is null at or after a refused line', () => {
    const bad = 'SELECT 1;\nDELIMITER "x"\nSELECT 2;';
    expect(statementAt(bad, 3)?.sql).toBe('SELECT 1');
    expect(statementAt(bad, bad.indexOf('DELIMITER'))).toBeNull();
    expect(statementAt(bad, bad.length)).toBeNull();
  });

  it('delimiterAt follows the DELIMITER lines', () => {
    expect(delimiterAt(text, 0)).toBe(';');
    expect(delimiterAt(text, text.indexOf('SELECT 2'))).toBe('$$');
    expect(delimiterAt(text, text.indexOf('CALL'))).toBe(';');
    // on the DELIMITER line itself the old terminator still applies; the new one starts after it
    expect(delimiterAt(text, text.indexOf('DELIMITER $$') + 3)).toBe(';');
    expect(delimiterAt(text, text.indexOf('DELIMITER ;') + 3)).toBe('$$');
    const bad = 'SELECT 1;\nDELIMITER "x"\nSELECT 2;';
    expect(delimiterAt(bad, 2)).toBe(';');
    expect(delimiterAt(bad, bad.length)).toBeNull();
  });
});

describe('selectionCutsDelimiter (T3-m1)', () => {
  const TEXT = 'SELECT 0;\nDELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\nCALL p();';
  const at = (needle: string, plus = 0) => TEXT.indexOf(needle) + plus;

  it('a selection starting or ending inside a DELIMITER line cuts it', () => {
    expect(selectionCutsDelimiter(TEXT, at('DELIMITER $$', 3), at('END$$') + 5)).toBe(true);
    expect(selectionCutsDelimiter(TEXT, at('CREATE'), at('DELIMITER ;', 4))).toBe(true);
    expect(selectionCutsDelimiter(TEXT, 0, at('DELIMITER $$', 11))).toBe(true);
  });

  it('whole lines, or selections away from them, do not', () => {
    expect(selectionCutsDelimiter(TEXT, at('DELIMITER $$'), at('END$$') + 5)).toBe(false);
    expect(selectionCutsDelimiter(TEXT, at('CREATE'), at('END$$') + 5)).toBe(false);
    expect(selectionCutsDelimiter(TEXT, 0, at('DELIMITER $$'))).toBe(false);
    expect(selectionCutsDelimiter(TEXT, at('DELIMITER ;'), TEXT.length)).toBe(false);
    expect(selectionCutsDelimiter(TEXT, at('DELIMITER $$') + 'DELIMITER $$'.length, at('END$$') + 5)).toBe(false);
  });

  it('a refused line counts too', () => {
    const t = 'SELECT 1;\nDELIMITER $$ x\nSELECT 2;';
    expect(selectionCutsDelimiter(t, 0, t.indexOf(' x'))).toBe(true);
    expect(selectionCutsDelimiter(t, 0, t.indexOf('DELIMITER'))).toBe(false);
  });
});
