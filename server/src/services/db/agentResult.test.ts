import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbResultColumn } from '@argus/shared';
import { AGENT_CELL_CAP_BYTES, AGENT_MIN_CELL_BYTES, AGENT_RESULT_CAP_BYTES, AGENT_ROW_CAP } from './limits.js';
import { AgentResultCollector, cellText, formatAgentRows } from './agentResult.js';

const col = (name: string): DbResultColumn => ({ name, type: 'VARCHAR', schema: 'db', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false });
const cols = (n: number) => Array.from({ length: n }, (_, i) => col(`c${i}`));
/** The most a footer can add: both sentences, with large numbers. */
const FOOTER_MAX = 200;

test('cellText renders every cell kind', () => {
  assert.equal(cellText(null), 'NULL');
  assert.equal(cellText(12.5), '12.5');
  assert.equal(cellText('a\tb\nc\\'), 'a\\tb\\nc\\\\');
  // The other Unicode line breaks can't act as line breaks either; a literal `\u2028` stays text.
  assert.equal(cellText('a\u2028b\u2029c\u0085d'), 'a\\u2028b\\u2029c\\u0085d');
  assert.equal(cellText('\\u2028'), '\\\\u2028');
  assert.equal(cellText('a\r\nb'), 'a\\r\\nb');
  assert.equal(cellText({ kind: 'text', preview: 'é'.repeat(512), bytes: 1200, truncated: true }), 'é'.repeat(512) + '… [1200 bytes, cut]');
  assert.equal(cellText({ kind: 'binary', preview: '0x00ff', bytes: 2, truncated: false }), '0x00ff');
  assert.equal(cellText({ kind: 'binary', preview: '0x00ff', bytes: 9, truncated: true }), '0x00ff… [9 bytes, cut]');
});

test('cellText escapes the preview, never the cut suffix', () => {
  // A preview ending in a backslash: escaped to two, then the suffix as written.
  assert.equal(cellText({ kind: 'text', preview: 'x\t\\', bytes: 5000, truncated: true }), 'x\\t\\\\… [5000 bytes, cut]');
});

test('agent result stops at 200 rows', () => {
  const c = new AgentResultCollector();
  c.columns([col('id')]);
  const accepted: boolean[] = [];
  for (let i = 0; i < 250; i++) {
    const ok = c.row([i]);
    accepted.push(ok);
    if (!ok) break;
  }
  assert.equal(accepted.length, AGENT_ROW_CAP + 1);
  assert.ok(accepted.slice(0, AGENT_ROW_CAP).every(Boolean));
  assert.equal(accepted[AGENT_ROW_CAP], false);
  const r = c.result();
  assert.equal(r.rowCount, 200);
  assert.equal(r.rows.length, 200);
  assert.equal(r.more, true);
  assert.deepEqual(r.columns, ['id']);
  assert.deepEqual(r.rows[199], ['199']);
  // Rows the driver had already read keep being refused.
  assert.equal(c.row([250]), false);
  assert.equal(c.result().rowCount, 200);
});

test('agent result under the caps is complete', () => {
  const c = new AgentResultCollector();
  c.columns([col('a'), col('b')]);
  assert.equal(c.row([1, 'x']), true);
  assert.equal(c.row([null, 'y\tz']), true);
  const r = c.result();
  assert.deepEqual(r, { columns: ['a', 'b'], rows: [['1', 'x'], ['NULL', 'y\\tz']], rowCount: 2, more: false, cutCells: 0, cellCapBytes: AGENT_CELL_CAP_BYTES });
});

test('wide rows shrink the per-cell cap', () => {
  const narrow = new AgentResultCollector();
  narrow.columns(cols(10));
  assert.equal(narrow.result().cellCapBytes, AGENT_CELL_CAP_BYTES);

  const wide = new AgentResultCollector();
  wide.columns(cols(600));
  assert.equal(wide.result().cellCapBytes, 109); // floor(65536 / 600)

  const widest = new AgentResultCollector();
  widest.columns(cols(2000));
  assert.equal(widest.result().cellCapBytes, AGENT_MIN_CELL_BYTES);
});

test('agent result budget stops reading', () => {
  const c = new AgentResultCollector();
  c.columns(cols(10));
  const cell = 'x'.repeat(2048); // over the 1 KB cell cap: every cell is cut
  let rowsFed = 0;
  while (rowsFed < 1000) {
    rowsFed++;
    if (!c.row(Array(10).fill(cell))) break;
  }
  const r = c.result();
  assert.ok(rowsFed < AGENT_ROW_CAP, `stopped on the budget, not the row cap (fed ${rowsFed})`);
  assert.equal(r.rowCount, rowsFed - 1, 'the row that would pass the budget is dropped');
  assert.equal(r.more, true);
  assert.equal(r.cutCells, r.rowCount * 10);
  assert.equal(r.rows[0][0], 'x'.repeat(1024) + '… [2048 bytes, cut]');
  const text = formatAgentRows(r);
  assert.ok(Buffer.byteLength(text) <= AGENT_RESULT_CAP_BYTES + FOOTER_MAX, `${Buffer.byteLength(text)} bytes`);
  assert.ok(Buffer.byteLength(text) > AGENT_RESULT_CAP_BYTES - 11000, 'the budget is used, not wasted');
});

test('a row wider than the budget is still returned, alone, with cells at the shrunk cap', () => {
  const mb = 'é'.repeat(524288); // 1 MB, one string for every cell: the driver's own
  for (const [n, cap] of [[600, 109], [2000, AGENT_MIN_CELL_BYTES]] as const) {
    const c = new AgentResultCollector();
    c.columns(cols(n));
    // Nothing may copy a whole 1 MB value per cell.
    const from = Buffer.from;
    let largest = 0;
    (Buffer as { from: unknown }).from = (...args: unknown[]) => {
      const a = args[0];
      if (typeof a === 'string') largest = Math.max(largest, a.length);
      return (from as (...x: unknown[]) => Buffer)(...args);
    };
    let first: boolean;
    let second: boolean;
    try {
      first = c.row(Array(n).fill(mb));
      second = c.row(Array(n).fill(mb));
    } finally {
      (Buffer as { from: unknown }).from = from;
    }
    assert.ok(largest <= 4 * cap, `largest Buffer.from input ${largest} chars`);
    assert.equal(first, true, `${n} columns: the first row is always kept`);
    assert.equal(second, false);
    const r = c.result();
    assert.equal(r.cellCapBytes, cap);
    assert.equal(r.rowCount, 1);
    assert.equal(r.more, true);
    assert.equal(r.cutCells, n);
    assert.equal(r.rows[0][0], 'é'.repeat(Math.floor(cap / 2)) + '… [1048576 bytes, cut]');
    // Bounded by columns × (cap + suffix + tab), whatever the source size.
    const text = formatAgentRows(r);
    assert.ok(Buffer.byteLength(text) <= n * (cap + 40) + FOOTER_MAX, `${n} columns: ${Buffer.byteLength(text)} bytes`);
  }
});

test('formatAgentRows writes a header, the rows and a footer', () => {
  const base = { columns: ['id', 'na\tme'], cutCells: 0, cellCapBytes: 1024 };
  assert.equal(
    formatAgentRows({ ...base, rows: [['1', 'a'], ['2', 'NULL']], rowCount: 2, more: false }),
    'id\tna\\tme\n1\ta\n2\tNULL\n2 rows.',
  );
  assert.equal(formatAgentRows({ ...base, rows: [['1', 'a']], rowCount: 1, more: false }), 'id\tna\\tme\n1\ta\n1 row.');
  assert.equal(formatAgentRows({ ...base, rows: [], rowCount: 0, more: false }), 'id\tna\\tme\nNo rows.');
  const more = formatAgentRows({ ...base, rows: [['1', 'a']], rowCount: 200, more: true, cutCells: 3, cellCapBytes: 109 });
  assert.equal(
    more,
    'id\tna\\tme\n1\ta\nFirst 200 rows shown; the result has more. Add a LIMIT or a WHERE to narrow it.\n3 long values were cut to 109 bytes.',
  );
  assert.match(formatAgentRows({ ...base, rows: [['x']], rowCount: 1, more: false, cutCells: 1 }), /\n1 long value was cut to 1024 bytes\.$/);
});
