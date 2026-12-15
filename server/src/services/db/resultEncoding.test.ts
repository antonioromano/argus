import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbCell, DbCellLong } from '@argus/shared';
import { CELL_CAP_BYTES, EMIT_CAP_BYTES } from './limits.js';
import { ChunkBuffer, encodeCell, encodeCellCapped } from './resultEncoding.js';

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

test('encodeCell keeps exact strings', () => {
  for (const s of ['9007199254740993', '0.10', '2024-01-02 03:04:05', '{"a":1}', '']) {
    assert.equal(encodeCell(s), s);
  }
  assert.equal(encodeCell(null), null);
  assert.equal(encodeCell(undefined), null);
  assert.equal(encodeCell(42), 42);
  assert.equal(encodeCell(-7), -7);
  assert.equal(encodeCell(1.5), 1.5);
  assert.equal(encodeCell(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
});

test('encodeCell turns values JSON cannot carry exactly into strings', () => {
  assert.equal(encodeCell(12345678901234567890n), '12345678901234567890');
  assert.equal(encodeCell(Number.NaN), 'NaN');
  assert.equal(encodeCell(Number.POSITIVE_INFINITY), 'Infinity');
  assert.equal(encodeCell({ a: 1 }), '{"a":1}');
});

test('text over 64 KB is cut on a UTF-8 boundary', () => {
  const s = '😀'.repeat(70000 / 4); // 4 bytes each
  assert.equal(Buffer.byteLength(s), 70000);
  const c = encodeCell(s) as DbCellLong;
  assert.equal(typeof c, 'object');
  assert.equal(c.kind, 'text');
  assert.equal(c.truncated, true);
  assert.equal(c.bytes, 70000);
  assert.ok(Buffer.byteLength(c.preview) <= CELL_CAP_BYTES);
  assert.ok(Buffer.byteLength(c.preview) > CELL_CAP_BYTES - 4);
  assert.match(c.preview, /^(😀)+$/u, 'the preview holds whole emoji only');

  // A cut that lands mid-character backs off to the previous boundary.
  const odd = 'a' + '😀'.repeat(17000);
  const o = encodeCell(odd) as DbCellLong;
  assert.equal(Buffer.byteLength(o.preview), 65533);
  assert.ok(!o.preview.includes('�'));

  const exact = 'x'.repeat(CELL_CAP_BYTES);
  assert.equal(encodeCell(exact), exact);
});

test('binary values become a hex preview', () => {
  assert.deepEqual(encodeCell(Buffer.from([0, 255])), { kind: 'binary', preview: '0x00ff', bytes: 2, truncated: false });
  assert.deepEqual(encodeCell(new Uint8Array([1, 2])), { kind: 'binary', preview: '0x0102', bytes: 2, truncated: false });

  const big = Buffer.alloc(40000, 0xab);
  const c = encodeCell(big) as DbCellLong;
  assert.equal(c.kind, 'binary');
  assert.equal(c.bytes, 40000);
  assert.equal(c.truncated, true);
  assert.equal(c.preview.length, 2 + 65536);
  assert.equal(c.preview, '0x' + 'ab'.repeat(32768));

  const edge = encodeCell(Buffer.alloc(32768)) as DbCellLong;
  assert.equal(edge.truncated, false);
});

function collect(startOffset: number, capBytes?: number) {
  const out: { rows: DbCell[][]; offset: number }[] = [];
  const buf = new ChunkBuffer((rows, offset) => out.push({ rows, offset }), startOffset, capBytes);
  return { out, buf };
}

test('ChunkBuffer flushes before a row would push the chunk past the cap', () => {
  const { out, buf } = collect(0, 100);
  const row: DbCell[] = ['x'.repeat(20)]; // ["xxxx…"] = 24 bytes; in an array: 24 per row + commas + brackets
  for (let i = 0; i < 10; i++) buf.push(row);
  buf.end();
  assert.ok(out.length > 1);
  for (const c of out) assert.ok(jsonBytes(c.rows) <= 100, `chunk of ${jsonBytes(c.rows)} bytes`);
  // Each chunk holds as many rows as fit: one more would cross the cap.
  for (const c of out.slice(0, -1)) assert.ok(jsonBytes([...c.rows, row]) > 100);
  assert.equal(out.flatMap((c) => c.rows).length, 10);
});

test('ChunkBuffer measures bytes, not UTF-16 units', () => {
  const { out, buf } = collect(0, 100);
  const row: DbCell[] = ['界'.repeat(10)]; // 10 UTF-16 units, 30 UTF-8 bytes
  for (let i = 0; i < 6; i++) buf.push(row);
  buf.end();
  for (const c of out) assert.ok(jsonBytes(c.rows) <= 100, `chunk of ${jsonBytes(c.rows)} bytes`);
  assert.equal(out.flatMap((c) => c.rows).length, 6);
});

test('ChunkBuffer offsets are cumulative from startOffset', () => {
  const { out, buf } = collect(500, 100);
  for (let i = 0; i < 12; i++) buf.push(['y'.repeat(20)]);
  buf.end();
  let expected = 500;
  for (const c of out) {
    assert.equal(c.offset, expected);
    expected += c.rows.length;
  }
  assert.equal(expected, 512);
});

test('ChunkBuffer sends a row that cannot shrink alone', () => {
  const { out, buf } = collect(0, 100);
  buf.push([1]);
  const wide: DbCell[] = Array.from({ length: 40 }, (_, i) => i * 1000); // numbers: nothing to shrink
  assert.ok(jsonBytes([wide]) > 100);
  buf.push(wide);
  buf.push([2]);
  buf.end();
  assert.deepEqual(out.map((c) => c.rows), [[[1]], [wide], [[2]]]);
  assert.deepEqual(out.map((c) => c.offset), [0, 1, 2]);
});

test('ChunkBuffer shrinks the long cells of a row wider than the cap, never splitting it', () => {
  const { out, buf } = collect(0, 200);
  const row: DbCell[] = [7, 'a'.repeat(150), { kind: 'binary', preview: '0x' + 'cd'.repeat(100), bytes: 100, truncated: false }, '😀'.repeat(40)];
  buf.push(row);
  buf.end();
  assert.equal(out.length, 1);
  const [sent] = out[0].rows;
  assert.ok(jsonBytes(out[0].rows) <= 200, `chunk of ${jsonBytes(out[0].rows)} bytes`);
  assert.equal(sent.length, 4);
  assert.equal(sent[0], 7);
  const text = sent[1] as DbCellLong;
  assert.equal(text.kind, 'text');
  assert.equal(text.truncated, true);
  assert.equal(text.bytes, 150);
  assert.ok('a'.repeat(150).startsWith(text.preview));
  const bin = sent[2] as DbCellLong;
  assert.equal(bin.kind, 'binary');
  assert.equal(bin.truncated, true);
  assert.equal(bin.bytes, 100);
  assert.match(bin.preview, /^0x(cd)*$/);
  const emoji = sent[3] as DbCellLong;
  assert.equal(emoji.bytes, 160);
  assert.match(emoji.preview, /^(😀)*$/u);
});

test('ChunkBuffer keeps a 1 000-column row of 64 KB cells under the default 1 MB cap', () => {
  const { out, buf } = collect(0);
  const row = Array.from({ length: 1000 }, () => encodeCell('z'.repeat(70000)));
  buf.push(row);
  buf.push(['small']);
  buf.end();
  for (const c of out) assert.ok(jsonBytes(c.rows) <= EMIT_CAP_BYTES, `chunk of ${jsonBytes(c.rows)} bytes`);
  const rows = out.flatMap((c) => c.rows);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].length, 1000);
  for (const c of rows[0]) {
    assert.equal((c as DbCellLong).bytes, 70000);
    assert.equal((c as DbCellLong).truncated, true);
    assert.ok((c as DbCellLong).preview.length > 0, 'each cell keeps some preview');
  }
  assert.deepEqual(rows[1], ['small']);
});

test('ChunkBuffer end() flushes the remainder, and nothing when empty', () => {
  const empty = collect(0, 100);
  empty.buf.end();
  assert.equal(empty.out.length, 0);

  const { out, buf } = collect(3, 100);
  buf.push(['a']);
  buf.push(['b']);
  assert.equal(out.length, 0);
  buf.end();
  assert.deepEqual(out, [{ rows: [['a'], ['b']], offset: 3 }]);
  buf.end();
  assert.equal(out.length, 1);
});

test('encodeCellCapped cuts at the given cap', () => {
  const c = encodeCellCapped('é'.repeat(600), 1024) as DbCellLong;
  assert.deepEqual(c, { kind: 'text', preview: 'é'.repeat(512), bytes: 1200, truncated: true });
  assert.equal(encodeCellCapped('x'.repeat(1024), 1024), 'x'.repeat(1024));
  // encodeCell is encodeCellCapped at CELL_CAP_BYTES.
  const big = 'é'.repeat(35000);
  assert.deepEqual(encodeCell(big), encodeCellCapped(big, CELL_CAP_BYTES));
  const bin = encodeCellCapped(Uint8Array.from([0, 255, 1, 2]), 4) as DbCellLong;
  assert.deepEqual(bin, { kind: 'binary', preview: '0x00ff', bytes: 4, truncated: true });
});

test('encodeCellCapped never splits a UTF-8 sequence or a surrogate pair', () => {
  // 4-byte emoji: a cap of 1023 keeps 255 whole emoji (1020 bytes).
  const e = encodeCellCapped('😀'.repeat(300), 1023) as DbCellLong;
  assert.equal(e.preview, '😀'.repeat(255));
  assert.equal(e.bytes, 1200);
  // Cuts that land on each byte of an emoji, after an ASCII offset.
  for (let pad = 0; pad < 4; pad++) {
    for (let cap = 1020; cap < 1024; cap++) {
      const p = (encodeCellCapped('a'.repeat(pad) + '😀'.repeat(400), cap) as DbCellLong).preview;
      assert.ok(Buffer.byteLength(p) <= cap && Buffer.byteLength(p) > cap - 4, `pad ${pad} cap ${cap}`);
      assert.ok(!p.includes('\uFFFD'), 'no replacement character');
      assert.match(p, /^a*(😀)*$/u, 'whole emoji only');
    }
  }
  // 3-byte CJK: 341 characters fill 1023 of 1024 bytes.
  const cjk = encodeCellCapped('中'.repeat(400), 1024) as DbCellLong;
  assert.equal(cjk.preview, '中'.repeat(341));
  assert.equal(cjk.bytes, 1200);
});
