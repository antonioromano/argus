import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyStatement, commitsImplicitly, hasSetOperation, isCommit, isTransactionControl, quoteIdent, startsTransaction } from './classify.js';

type Case = [sql: string, expected: 'read' | 'write'];

function check(cases: Case[]): void {
  for (const [sql, expected] of cases) {
    assert.equal(classifyStatement(sql), expected, `${JSON.stringify(sql)} should be ${expected}`);
  }
}

test('reads from the brief', () => {
  check([
    ['SELECT 1', 'read'],
    ['  /* c */ select * from t', 'read'],
    ['(SELECT 1) UNION (SELECT 2)', 'read'],
    ['-- x\nSHOW TABLES', 'read'],
    ['# x\nDESC t', 'read'],
    ['EXPLAIN SELECT 1', 'read'],
    ['EXPLAIN ANALYZE SELECT 1', 'read'],
    ['TABLE t', 'read'],
    ['VALUES ROW(1)', 'read'],
    ['WITH c AS (SELECT 1) SELECT * FROM c', 'read'],
    ['USE db', 'read'],
    ["SELECT 'INTO' FROM t", 'read'],
    ['SELECT `into` FROM t', 'read'],
  ]);
});

test('writes from the brief', () => {
  check([
    ['INSERT INTO t VALUES (1)', 'write'],
    ['update t set a=1', 'write'],
    ['DELETE FROM t', 'write'],
    ['REPLACE INTO t VALUES (1)', 'write'],
    ['CREATE TABLE t (a INT)', 'write'],
    ['DROP TABLE t', 'write'],
    ['TRUNCATE t', 'write'],
    ['ALTER TABLE t ADD c INT', 'write'],
    ['SET SESSION TRANSACTION READ WRITE', 'write'],
    ['SET @a = 1', 'write'],
    ['CALL p()', 'write'],
    ['DO SLEEP(1)', 'write'],
    ["GRANT SELECT ON *.* TO 'u'@'%'", 'write'],
    ['LOCK TABLES t WRITE', 'write'],
    ['SELECT * FROM t FOR UPDATE', 'write'],
    ['SELECT 1 INTO @v', 'write'],
    ["SELECT * FROM t INTO OUTFILE '/tmp/x'", 'write'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'write'],
    ['WITH c AS (SELECT 1) DELETE FROM t', 'write'],
    ['EXPLAIN ANALYZE DELETE t FROM t JOIN u', 'write'],
    ['/*!50000 DROP TABLE t */', 'write'],
    ['', 'write'],
    ['   \n\t ', 'write'],
    ['/* only a comment */', 'write'],
    ['--x\nSELECT 1', 'write'],
  ]);
});

test('F5a: INTO and locking clauses at any depth and in every read kind', () => {
  check([
    ["(SELECT * FROM t INTO OUTFILE '/x')", 'write'],
    ["((SELECT * FROM t INTO DUMPFILE '/x'))", 'write'],
    ['SELECT * FROM (SELECT * FROM t FOR UPDATE) s', 'write'],
    ['SELECT * FROM t WHERE a IN (SELECT a FROM u FOR SHARE)', 'write'],
    ['SELECT * FROM t WHERE a IN (SELECT a FROM u LOCK IN SHARE MODE)', 'write'],
    ['WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE', 'write'],
    ['WITH c AS (SELECT * FROM t FOR SHARE) SELECT * FROM c', 'write'],
    ['WITH c AS (SELECT 1) SELECT * FROM c INTO @v', 'write'],
    ['TABLE t INTO @v', 'write'],
    ["TABLE t INTO OUTFILE '/x'", 'write'],
    ['VALUES ROW(1) INTO @v', 'write'],
    ['(SELECT 1) UNION (SELECT 2 FOR UPDATE)', 'write'],
    ['SELECT * FROM t FOR SHARE NOWAIT', 'write'],
    ['SELECT * FROM t FOR UPDATE SKIP LOCKED', 'write'],
    ['WITH c AS (SELECT 1) UPDATE t SET a = 1', 'write'],
    ['WITH c AS (SELECT 1) INSERT t VALUES (1)', 'write'],
    ['WITH RECURSIVE c AS (SELECT 1) REPLACE t VALUES (1)', 'write'],
    ['SELECT @a := 1', 'write'],
  ]);
});

test('F5a: string functions named like writes stay reads', () => {
  check([
    ["SELECT REPLACE(a, 'x', 'y') FROM t", 'read'],
    ["SELECT INSERT('abc', 1, 1, 'z')", 'read'],
    ['SELECT a FROM t WHERE b >= 1 AND c <> 2', 'read'],
    ["SELECT CAST(a AS CHAR CHARACTER SET utf8mb4) FROM t", 'read'],
  ]);
});

test('F5b: DESC / DESCRIBE / EXPLAIN ANALYZE of a write is a write', () => {
  check([
    ['DESC ANALYZE DELETE FROM t', 'write'],
    ['DESCRIBE ANALYZE UPDATE t SET a = 1', 'write'],
    ['describe analyze insert into t values (1)', 'write'],
    ['EXPLAIN ANALYZE FORMAT=TREE DELETE FROM t', 'write'],
    ['EXPLAIN ANALYZE SELECT * FROM t FOR UPDATE', 'write'],
    ['EXPLAIN ANALYZE CALL p()', 'write'],
    ['EXPLAIN ANALYZE', 'write'],
    ['DESC ANALYZE SELECT 1', 'read'],
    ['EXPLAIN ANALYZE FORMAT=TREE SELECT 1', 'read'],
    ['DESCRIBE t', 'read'],
    ['DESCRIBE SELECT 1', 'read'],
    ['EXPLAIN DELETE FROM t', 'read'],
    ['EXPLAIN UPDATE t SET a = 1', 'read'],
    ['EXPLAIN FORMAT=JSON INTO @v SELECT 1', 'write'],
  ]);
});

test('F5c: a write under either escape mode is a write', () => {
  check([
    // NO_BACKSLASH_ESCAPES: 'a\' is a whole string, then INTO OUTFILE runs and -- hides the tail.
    ["SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '", 'write'],
    // Backslash escapes on: the first string runs to the third quote; INTO OUTFILE is real code.
    ["SELECT 'a\\\\' INTO OUTFILE '/tmp/x' -- '", 'write'],
    ['SELECT "a\\" INTO OUTFILE \'/tmp/x\' -- "', 'write'],
    ["SELECT 'it''s' FROM t", 'read'],
    ["SELECT 'it\\'s' FROM t", 'read'],
    ["SELECT 'C:\\\\' FROM t", 'read'],
    ['SELECT "say \\"hi\\"" FROM t', 'read'],
    ["SELECT 'unterminated", 'write'],
    ['SELECT `unterminated', 'write'],
  ]);
});

test('F5d: -- is a comment only before an ASCII space, tab or newline', () => {
  check([
    ['-- x\nSELECT 1', 'read'],
    ['--\tx\nSELECT 1', 'read'],
    ['--\nSELECT 1', 'read'],
    ['SELECT 1 --', 'read'],
    ['SELECT 1 -- INTO @v', 'read'],
    ['SELECT 1 --\u00a0INTO @v', 'write'],
    ["SELECT * FROM t --\u3000INTO OUTFILE '/x'", 'write'],
    ['SELECT 1 --\u2003 FOR UPDATE', 'write'],
    ['SELECT 1 --INTO @v', 'write'],
    ['SELECT 1 # INTO @v\n', 'read'],
    ['SELECT 1 # x\n INTO @v', 'write'],
    ['SELECT 1 -- x\r INTO @v', 'read'],
    ['SELECT 1 -- x\n INTO @v', 'write'],
  ]);
});

test('-- before any non-ASCII character fails closed (defense in depth; sessions pin utf8mb4)', () => {
  check([
    ['SELECT 1 --\u00a0x', 'write'],
    ['SELECT 1 --\u00e9', 'write'],
    ['SELECT 1 --\u{1F600}', 'write'],
    ["SELECT '--\u00a0' FROM t", 'read'],
    ['SELECT 1 -- \u00a0x', 'read'],
  ]);
});

test('executable comments are code; plain comments are not', () => {
  check([
    ['/*!50000 DELETE */ FROM t', 'write'],
    ['SELECT 1 /*!50000 INTO @v */', 'write'],
    ['SELECT * FROM t /*!FOR UPDATE*/', 'write'],
    ['SELECT * FROM t /*!80000 FOR UPDATE */', 'write'],
    ['SELECT * FROM t /*M!100000 FOR UPDATE */', 'write'],
    ['/*!40101 SELECT 1; SELECT 2 */ SELECT 3', 'read'],
    ["/*!50000 SELECT '*/' INTO @v */", 'write'],
    ['SELECT 1 /* INTO @v */', 'read'],
    ['/* DELETE FROM t */ SELECT 1', 'read'],
    ['SELECT 1 /* unterminated INTO', 'read'],
    ['/*!50000 SELECT 1 /* nested */ */', 'write'],
  ]);
});

test('keywords inside strings and quoted identifiers do not count', () => {
  check([
    ["SELECT 'DELETE' FROM t", 'read'],
    ["SELECT 'x; DROP TABLE t' FROM t", 'read'],
    ['SELECT "FOR UPDATE" FROM t', 'read'],
    ['SELECT `delete`, `update`, `lock` FROM `insert`', 'read'],
    ['SELECT `a``into` FROM t', 'read'],
    ['SELECT `x` INTO @v', 'write'],
    ['SELECT `a``` INTO @v', 'write'],
    ['`delete` FROM t', 'write'],
  ]);
});

test('mixed case and odd spacing', () => {
  check([
    ['SeLeCt * FrOm t', 'read'],
    ['sElEcT 1 InTo @v', 'write'],
    ['select * from t for\n\tupdate', 'write'],
    ['WiTh c As (SeLeCt 1) DeLeTe FrOm t', 'write'],
    ['sHoW tAbLeS', 'read'],
    ['Explain Analyze Delete From t', 'write'],
    ['SELECT 1INTO @v', 'write'],
    ['SELECT 1.5INTO @v', 'write'],
  ]);
});

test('more than one statement: any write makes it a write', () => {
  check([
    ['SELECT 1;', 'read'],
    ['SELECT 1; SELECT 2', 'read'],
    ['SELECT 1; DELETE FROM t', 'write'],
    ["SELECT ';' ; DROP TABLE t", 'write'],
    ['USE db; DELETE FROM t', 'write'],
  ]);
});

test('unknown or non-word leading tokens are writes', () => {
  check([
    ['FOO BAR', 'write'],
    ['BEGIN', 'write'],
    ['START TRANSACTION', 'write'],
    ['HANDLER t READ FIRST', 'write'],
    ['@a', 'write'],
    ['SELECT 1\u0000; DROP TABLE t', 'write'],
    ['(DELETE FROM t)', 'write'],
  ]);
});

test('quoteIdent doubles backticks', () => {
  assert.equal(quoteIdent('we`ird'), '`we``ird`');
  assert.equal(quoteIdent('a b'), '`a b`');
  assert.equal(quoteIdent('``'), '``````');
  assert.equal(quoteIdent('x'.repeat(64)), '`' + 'x'.repeat(64) + '`');
  assert.equal(quoteIdent('é'.repeat(64)), '`' + 'é'.repeat(64) + '`');
});

test('quoteIdent rejects empty and over-64-character names', () => {
  assert.throws(() => quoteIdent(''));
  assert.throws(() => quoteIdent('x'.repeat(65)));
  assert.throws(() => quoteIdent('😀'.repeat(65)));
});

test('executable and hint comments are read both as code and as skipped comments', () => {
  check([
    // MySQL skips these bodies (version above the server, hint not after the first keyword,
    // MariaDB syntax on MySQL); a quote inside must not swallow the real code after it.
    ["SELECT 1 /*!99999 ' */ INTO OUTFILE '/tmp/x' /*!99999 ' */", 'write'],
    ["SELECT 1 /*+ ' */ INTO OUTFILE '/tmp/x' /*+ ' */", 'write'],
    ["SELECT 1 /*M! ' */ INTO OUTFILE '/tmp/x' /*M! ' */", 'write'],
    ["SELECT 1 /*!99999 ' */ FOR UPDATE /*!99999 ' */", 'write'],
    ['SELECT 1 /*!99999 " */ FOR UPDATE /*!99999 " */', 'write'],
    ['SELECT 1 /*!99999 ` */ FOR UPDATE /*!99999 ` */', 'write'],
    ['SELECT 1 /*!99999 # */ FOR UPDATE', 'write'],
    ['SELECT 1 /*!99999 -- */ FOR UPDATE', 'write'],
    ['SELECT 1 /*! /* */ INTO @a */', 'write'],
    ['SELECT 1 /*!99999 unterminated', 'write'],
    // The first comment, before the leading keyword, is read both ways too.
    ['/*!99999 DELETE FROM t */ SELECT 1', 'write'],
    ['/*!99999 SELECT 1 */ DELETE FROM t', 'write'],
    ['/*!99999 SELECT */ CALL p()', 'write'],
    ['/*!99999 SELECT 1 FROM t WHERE 1 = */ /*!10000 CALL */ p()', 'write'],
    // Bodies without quotes or comments stay usable.
    ['SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM t', 'read'],
    ['SELECT /*!40001 SQL_NO_CACHE */ * FROM t', 'read'],
    ['/*!40101 SELECT 1 */', 'write'],
    ['SELECT 1 /*!1 */ /*!2 */ /*!3 */ /*!4 */ /*!5 */', 'write'],
  ]);
});

test('DEL and C1 control characters fail closed', () => {
  check([
    ["SELECT 1 --\x7f'\nINTO OUTFILE '/tmp/x' --\x7f'", 'write'],
    ["SELECT 1 --\x85'\nINTO OUTFILE '/tmp/x' --\x85'", 'write'],
    ["SELECT '\x7f' FROM t", 'write'],
    ['SELECT 1\x9f', 'write'],
  ]);
});

test('hasSetOperation: a top-level UNION, INTERSECT or EXCEPT', () => {
  const yes = [
    'SELECT * FROM a UNION ALL SELECT * FROM b',
    'select 1 union select 2',
    '(SELECT 1) UNION (SELECT 2)',
    'SELECT * FROM a INTERSECT SELECT * FROM b',
    'SELECT * FROM a EXCEPT SELECT * FROM b',
    'TABLE a UNION TABLE b',
    'WITH c AS (SELECT 1) SELECT * FROM c UNION SELECT 2',
    // A table tab's filter that closes its own parenthesis.
    'SELECT * FROM `s`.`t` WHERE (\n1) UNION ALL (SELECT * FROM other\n) ORDER BY `id`',
    // Glued to a number, or read as code from an executable comment.
    'SELECT 1.5UNION SELECT 2',
    'SELECT 1 /*!50000 UNION SELECT 2 */',
  ];
  for (const sql of yes) assert.equal(hasSetOperation(sql), true, sql);
});

test('hasSetOperation: not in a string, a comment, a quoted identifier or parentheses', () => {
  const no = [
    'SELECT * FROM t',
    "SELECT * FROM t WHERE name = 'union'",
    'SELECT * FROM t WHERE name = "a UNION b"',
    'SELECT * FROM t /* union */',
    'SELECT * FROM t -- union\n',
    'SELECT * FROM t # except\n',
    'SELECT `union`, `except` FROM t',
    // A set operation inside a subquery filters this table's rows; it doesn't add other rows.
    'SELECT * FROM t WHERE id IN (SELECT id FROM a UNION SELECT id FROM b)',
    'SELECT * FROM `s`.`t` WHERE (\nid IN (SELECT id FROM a UNION SELECT id FROM b)\n) ORDER BY `id`',
    'SELECT unionized FROM t',
  ];
  for (const sql of no) assert.equal(hasSetOperation(sql), false, sql);
});

test('hasSetOperation: fails closed when the statement can’t be read', () => {
  assert.equal(hasSetOperation("SELECT 'open"), true);
  assert.equal(hasSetOperation('SELECT 1 /*! UNION'), true);
  assert.equal(hasSetOperation('SELECT 1\u0000'), true);
});

test('isTransactionControl: BEGIN, START TRANSACTION, ROLLBACK and savepoints', () => {
  for (const sql of [
    'BEGIN',
    'begin',
    'START TRANSACTION',
    'START TRANSACTION READ ONLY',
    'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ WRITE',
    'ROLLBACK',
    'ROLLBACK WORK',
    'ROLLBACK TO sp1',
    'ROLLBACK WORK TO SAVEPOINT `my sp`',
    'SAVEPOINT sp1',
    'RELEASE SAVEPOINT sp1',
    '/* c */ BEGIN -- x',
    'BEGIN;',
  ]) {
    assert.equal(isTransactionControl(sql), true, `${JSON.stringify(sql)} is transaction control`);
    assert.equal(classifyStatement(sql), 'write', `${JSON.stringify(sql)} stays a write`);
  }
});

test('isTransactionControl: anything outside the grammar, or unsure, is not', () => {
  for (const sql of [
    'COMMIT',
    'BEGIN WORK',
    'BEGIN; DELETE FROM t',
    'ROLLBACK AND CHAIN',
    'ROLLBACK RELEASE',
    'START TRANSACTION READ ONLY READ WRITE',
    'START TRANSACTION,',
    'START TRANSACTION READ',
    'SAVEPOINT',
    'SAVEPOINT a b',
    "SAVEPOINT 'a'",
    'SAVEPOINT a.b',
    'RELEASE SAVEPOINT',
    'ROLLBACK TO',
    'ROLLBACK TO SAVEPOINT',
    "XA START 'x'",
    '/*!50000 DELETE FROM t */ BEGIN',
    '/*!50000 BEGIN */',
    'BEGIN /*!50000 ; DELETE FROM t */',
    'BEGIN\u0000',
    'BEGIN\u0085',
    "BEGIN 'unterminated",
    '',
    ';',
    'SELECT 1',
  ]) {
    assert.equal(isTransactionControl(sql), false, `${JSON.stringify(sql)} is not transaction control`);
  }
});

test('startsTransaction: BEGIN and START TRANSACTION, not ROLLBACK or savepoints; unsure is yes', () => {
  for (const sql of ['BEGIN', 'begin;', '/* c */ START TRANSACTION READ ONLY', 'START TRANSACTION', 'BEGIN\u0000']) {
    assert.equal(startsTransaction(sql), true, `${JSON.stringify(sql)} starts a transaction`);
  }
  for (const sql of ['ROLLBACK', 'ROLLBACK TO sp', 'SAVEPOINT sp', 'RELEASE SAVEPOINT sp', '/* BEGIN */ ROLLBACK', "ROLLBACK -- BEGIN"]) {
    assert.equal(startsTransaction(sql), false, `${JSON.stringify(sql)} does not start one`);
  }
});

test('commitsImplicitly: COMMIT, BEGIN, DDL, LOCK TABLES and SET autocommit = 1; not DML, reads or autocommit = 0', () => {
  for (const sql of [
    'COMMIT', 'begin', 'START TRANSACTION', 'CREATE TABLE t (a int)', 'alter table t add b int', 'DROP TABLE t',
    'TRUNCATE t', 'RENAME TABLE a TO b', 'LOCK TABLES t WRITE', 'SET autocommit = 1', 'SET @@autocommit=ON',
    'SET SESSION autocommit := @x', 'SET a = 1, autocommit = 1', 'GRANT SELECT ON *.* TO u', 'LOAD INDEX INTO CACHE t',
    '/*!50000 CREATE TABLE t (a int) */',
  ]) assert.equal(commitsImplicitly(sql), true, sql);
  for (const sql of [
    'UPDATE t SET a = 1', 'INSERT INTO t VALUES (1)', 'SELECT 1', 'ROLLBACK', 'SAVEPOINT a', 'SET autocommit = 0',
    'SET autocommit = OFF', "SELECT 'CREATE'", 'UNLOCK TABLES', 'LOAD DATA INFILE "x" INTO TABLE t',
  ]) assert.equal(commitsImplicitly(sql), false, sql);
  assert.equal(commitsImplicitly('SELECT 1\u0000'), true, 'unsure is yes');
});

test('isCommit: COMMIT in any form; not ROLLBACK or a string', () => {
  for (const sql of ['COMMIT', 'commit work', 'COMMIT AND CHAIN', ' /* x */ COMMIT']) assert.equal(isCommit(sql), true, sql);
  for (const sql of ['ROLLBACK', "SELECT 'COMMIT'", 'BEGIN']) assert.equal(isCommit(sql), false, sql);
});
