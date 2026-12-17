import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactErrorSecrets, redactSqlSecrets } from './redactSql.js';

const check = (cases: Array<[string, string]>) => {
  for (const [sql, out] of cases) {
    const got = redactSqlSecrets(sql);
    assert.equal(got, out, sql);
    assert.ok(!got.includes('p4ss'), sql);
  }
};

test('each statement form', () => check([
  ["CREATE USER u IDENTIFIED BY 'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ['ALTER USER u IDENTIFIED BY "p4ss"', "ALTER USER u IDENTIFIED BY '***'"],
  ["create user u identified with caching_sha2_password by 'p4ss'", "create user u identified with caching_sha2_password by '***'"],
  ["CREATE USER u IDENTIFIED WITH 'mysql_native_password' BY 'p4ss'", "CREATE USER u IDENTIFIED WITH 'mysql_native_password' BY '***'"],
  ["CREATE USER u IDENTIFIED WITH mysql_native_password AS 'p4ss'", "CREATE USER u IDENTIFIED WITH mysql_native_password AS '***'"],
  ["GRANT ALL ON *.* TO u IDENTIFIED BY PASSWORD 'p4ss'", "GRANT ALL ON *.* TO u IDENTIFIED BY PASSWORD '***'"],
  ["SET PASSWORD = PASSWORD('p4ss')", "SET PASSWORD = PASSWORD('***')"],
  ["SET PASSWORD = 'p4ss'", "SET PASSWORD = '***'"],
  ["SET PASSWORD FOR 'u'@'%' = 'p4ss'", "SET PASSWORD FOR 'u'@'%' = '***'"],
  ['set password for u = "p4ss"', "set password for u = '***'"],
  ["CHANGE MASTER TO MASTER_USER='r', MASTER_PASSWORD='p4ss'", "CHANGE MASTER TO MASTER_USER='r', MASTER_PASSWORD='***'"],
  ["CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD = 'p4ss'", "CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD = '***'"],
  ["ALTER USER u IDENTIFIED BY 'new' REPLACE 'p4ss'", "ALTER USER u IDENTIFIED BY '***' REPLACE '***'"],
  ["CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (USER 'r', PASSWORD 'p4ss', HOST 'h')",
    "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (USER 'r', PASSWORD '***', HOST 'h')"],
]));

test('escaped quotes inside the literal: nothing after the escape leaks', () => check([
  ["CREATE USER u IDENTIFIED BY 'a\\'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY 'a''p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ['ALTER USER u IDENTIFIED BY "a""p4ss"', "ALTER USER u IDENTIFIED BY '***'"],
  ["SET PASSWORD = 'a''p4ss'", "SET PASSWORD = '***'"],
  ["SET PASSWORD = PASSWORD('a\\'p4ss')", "SET PASSWORD = PASSWORD('***')"],
]));

test('an unterminated literal is redacted to the end', () => check([
  ["CREATE USER u IDENTIFIED BY 'p4ss and more", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY 'x\\'p4ss\\'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY 'p4ss\\", "CREATE USER u IDENTIFIED BY '***'"],
  ['ALTER USER u IDENTIFIED BY "p4ss', "ALTER USER u IDENTIFIED BY '***'"],
  ['ALTER USER u IDENTIFIED BY "x\\"p4ss\\"', "ALTER USER u IDENTIFIED BY '***'"],
]));

test('comments between tokens do not hide the literal', () => check([
  ["CREATE USER u IDENTIFIED/**/BY 'p4ss'", "CREATE USER u IDENTIFIED/**/BY '***'"],
  ["CREATE USER u IDENTIFIED /* c */ BY 'p4ss'", "CREATE USER u IDENTIFIED /* c */ BY '***'"],
  ["CREATE USER u IDENTIFIED BY -- c\n 'p4ss'", "CREATE USER u IDENTIFIED BY -- c\n '***'"],
  ["CREATE USER u IDENTIFIED BY # c\n'p4ss'", "CREATE USER u IDENTIFIED BY # c\n'***'"],
  ["CREATE USER u IDENTIFIED --\nBY 'p4ss'", "CREATE USER u IDENTIFIED --\nBY '***'"],
  ["SET PASSWORD /* x */ = /* y */ 'p4ss'", "SET PASSWORD /* x */ = /* y */ '***'"],
  ["SET PASSWORD FOR u /* = 'decoy' */ = 'p4ss'", "SET PASSWORD FOR u /* = 'decoy' */ = '***'"],
  ['SET PASSWORD = PASSWORD /**/ ( /**/ \'p4ss\' )', "SET PASSWORD = PASSWORD /**/ ( /**/ '***' )"],
  ["CHANGE MASTER TO MASTER_PASSWORD/**/=/**/'p4ss'", "CHANGE MASTER TO MASTER_PASSWORD/**/=/**/'***'"],
  // An executable comment's body is SQL.
  ["CREATE USER u /*!80000 IDENTIFIED BY 'p4ss' */", "CREATE USER u /*!80000 IDENTIFIED BY '***' */"],
]));

test('prefixed and adjacent literals are redacted whole', () => check([
  ["CREATE USER u IDENTIFIED BY X'7034737373'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY x'70347373'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY N'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY _utf8mb4'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY _utf8mb4 'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY b'0101'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY 'p4' 'ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["CREATE USER u IDENTIFIED BY 'p4' /* c */ \"ss\" 'p4ss'", "CREATE USER u IDENTIFIED BY '***'"],
  ["SET PASSWORD = 'p4' 'ss'; SELECT 'keep'", "SET PASSWORD = '***'; SELECT 'keep'"],
]));

test('other quoted strings and identifiers stay as they are', () => {
  for (const sql of [
    "SELECT 'hello', \"world\" FROM t WHERE name = 'bob'",
    "SELECT `IDENTIFIED BY 'x'` FROM t",
    "SELECT 'IDENTIFIED BY ''x''' AS note",
    "SELECT * FROM t ORDER BY 'x'",
    "SELECT REPLACE('a', 'b', 'c')",
    'SELECT 2 - -1, a--b FROM t',
  ]) assert.equal(redactSqlSecrets(sql), sql, sql);
  assert.equal(redactSqlSecrets("CREATE USER u IDENTIFIED BY 'p4ss'; SELECT 'keep'"), "CREATE USER u IDENTIFIED BY '***'; SELECT 'keep'");
});

test('error text: the near fragment and any secret value are redacted', () => {
  const sql = "CREATE USER u IDENTIFIED BY 'p4ssw0rd' ACCOUNT LOCKX";
  const cases = [
    "You have an error in your SQL syntax; check the manual near 'IDENTIFIED BY 'p4ssw0rd' ACCOUNT LOCKX' at line 1",
    "near 'IDENTIFIED BY 'p4ssw0rd'",
    "Unknown thing 'p4ssw0rd' here",
    "near 'p4ssw0rd' ACCOUNT LOCKX' at line 1",
  ];
  for (const e of cases) assert.ok(!redactErrorSecrets(e, sql).includes('p4ss'), e);
  assert.equal(redactErrorSecrets("Table 'app.t' doesn't exist", 'SELECT * FROM app.t'), "Table 'app.t' doesn't exist");
});

test('redaction stays fast on 50 KB of adversarial input', () => {
  const inputs = [
    "IDENTIFIED /* ".repeat(4000),
    "IDENTIFIED BY '".repeat(4000),
    "SET PASSWORD FOR u ".repeat(3000),
    "'".repeat(50000),
    '\\'.repeat(50000),
    '/*'.repeat(25000),
    '-- \n'.repeat(12500),
    "_x _x _x ".repeat(6000),
    "PASSWORD = 'a' ".repeat(3500),
    "a = ".repeat(12500),
    Array.from({ length: 4000 }, (_, i) => `PASSWORD 'v${i}'`).join(' '),
  ];
  for (const s of inputs) {
    const t0 = performance.now();
    redactSqlSecrets(s);
    redactErrorSecrets(`near '${s}' at line 1`, s);
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `${ms.toFixed(1)} ms for ${JSON.stringify(s.slice(0, 20))}…`);
  }
});
