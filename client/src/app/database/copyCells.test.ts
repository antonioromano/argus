import { describe, it, expect, vi } from 'vitest';
import type { DbCell, DbCellLong, DbCellRequest, DbCellValue, DbResultColumn } from '@argus/shared';
import { COPY_FETCH_MAX_BYTES, COPY_FETCH_MAX_CELLS, copyCells, copyTextNow, selectedData } from './copyCells.js';

vi.mock('../../services/api.js', () => ({ api: { fetchDbCell: vi.fn() } }));

const colDef = (name: string, over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: name, primaryKey: false, numeric: false, ...over,
});
const long = (preview: string, over: Partial<DbCellLong> = {}): DbCellLong => ({ kind: 'text', preview, bytes: 70000, truncated: true, ...over });

const id = colDef('id', { primaryKey: true, numeric: true, type: 'INT' });
const body = colDef('body', { type: 'LONGTEXT' });

describe('copyTextNow', () => {
  it('formats at once when no selected cell is cut short', () => {
    const rows: DbCell[][] = [['1', 'a'], ['2', long('full preview', { truncated: false })]];
    expect(copyTextNow({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: true }))
      .toBe('id\tbody\n1\ta\n2\tfull preview');
  });

  it('is null when a selected cell needs its full value', () => {
    const rows: DbCell[][] = [['1', long('cut')]];
    expect(copyTextNow({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false })).toBeNull();
  });

  it('copies only the picked columns, and a cut cell outside them does not count', () => {
    const rows: DbCell[][] = [['1', long('cut')]];
    expect(copyTextNow({ dataSourceId: 'd', columns: [id, body], rows, cols: [0], format: 'csv', headers: true })).toBe('id\n1');
  });

  it('turns a binary preview into hex', () => {
    const rows: DbCell[][] = [[{ kind: 'binary', preview: '0xdead', bytes: 2, truncated: false }]];
    expect(copyTextNow({ dataSourceId: 'd', columns: [colDef('b', { type: 'BLOB' })], rows, format: 'sql-insert', headers: false }))
      .toBe('INSERT INTO `s`.`t` (`b`) VALUES (0xdead);');
  });
});

describe('copyCells', () => {
  it('fetches only truncated cells, by primary key, and fills them in', async () => {
    const fetchCell = vi.fn(async (_ds: string, req: DbCellRequest): Promise<DbCellValue> => (
      { kind: 'text', value: `full ${String(req.key.id)}`, bytes: 9 }
    ));
    const rows: DbCell[][] = [['1', long('cut 1')], ['2', 'short'], ['3', long('cut 3')]];
    const out = await copyCells({ dataSourceId: 'ds1', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell);
    expect(out).toEqual({ text: '1\tfull 1\n2\tshort\n3\tfull 3', unfetched: 0 });
    expect(fetchCell).toHaveBeenCalledTimes(2);
    expect(fetchCell).toHaveBeenCalledWith('ds1', { schema: 's', table: 't', column: 'body', key: { id: '1' } }, undefined);
  });

  it('a fetched binary value becomes hex', async () => {
    const pic = colDef('pic', { type: 'BLOB' });
    const fetchCell = vi.fn(async (): Promise<DbCellValue> => ({ kind: 'binary', value: '00ff', bytes: 2 }));
    const rows: DbCell[][] = [['1', long('0x00', { kind: 'binary' })]];
    const out = await copyCells({ dataSourceId: 'd', columns: [id, pic], rows, cols: [1], format: 'tsv', headers: false }, fetchCell);
    expect(out).toEqual({ text: '0x00ff', unfetched: 0 });
  });

  it('fetches at most 4 at a time', async () => {
    let inFlight = 0; let peak = 0;
    const fetchCell = vi.fn(async (): Promise<DbCellValue> => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return { kind: 'text', value: 'v', bytes: 1 };
    });
    const rows: DbCell[][] = Array.from({ length: 11 }, (_, i) => [String(i), long('cut')]);
    const out = await copyCells({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell);
    expect(fetchCell).toHaveBeenCalledTimes(11);
    expect(peak).toBe(4);
    expect(out.unfetched).toBe(0);
  });

  describe('unfetchable truncated cells copy their preview with a toast', () => {
    it('the result lacks the primary key', async () => {
      const fetchCell = vi.fn();
      const rows: DbCell[][] = [['x', long('cut')]];
      const out = await copyCells({ dataSourceId: 'd', columns: [colDef('name'), body], rows, format: 'tsv', headers: false }, fetchCell);
      expect(out).toEqual({ text: 'x\tcut', unfetched: 1 });
      expect(fetchCell).not.toHaveBeenCalled();
    });

    it('a name holds “?” (G4)', async () => {
      const fetchCell = vi.fn();
      const rows: DbCell[][] = [['1', long('cut a')], ['2', long('cut b')]];
      const odd = (over: Partial<DbResultColumn>) => [{ ...id, ...over }, { ...body, ...over }];
      for (const columns of [odd({ table: 't?' }), odd({ schema: 's?' }), [id, { ...body, orgName: 'b?dy' }], [{ ...id, orgName: 'i?d' }, body]]) {
        const out = await copyCells({ dataSourceId: 'd', columns, rows, format: 'tsv', headers: false }, fetchCell);
        expect(out.unfetched).toBe(2);
        expect(out.text).toBe('1\tcut a\n2\tcut b');
      }
      expect(fetchCell).not.toHaveBeenCalled();
    });

    it('the fetch rejects', async () => {
      const fetchCell = vi.fn(async (_ds: string, req: DbCellRequest): Promise<DbCellValue> => {
        if (req.key.id === '1') throw new Error('gone');
        return { kind: 'text', value: 'full', bytes: 4 };
      });
      const rows: DbCell[][] = [['1', long('cut 1')], ['2', long('cut 2')]];
      const out = await copyCells({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell);
      expect(out).toEqual({ text: '1\tcut 1\n2\tfull', unfetched: 1 });
    });
  });
});

describe('selectedData', () => {
  it('copy takes loaded rows only: a selection reaching past them is cut (G14)', () => {
    expect(selectedData({ kind: 'rows', from: 1, to: 10 }, null, 3, 2)).toEqual({ rows: [1, 2], cols: [0, 1] });
    expect(selectedData({ kind: 'cells', anchor: { row: 5, col: 0 }, focus: { row: 9, col: 0 } }, null, 3, 2).rows).toEqual([]);
    expect(selectedData({ kind: 'all' }, null, 3, 2)).toEqual({ rows: [0, 1, 2], cols: [0, 1] });
  });

  it('server order is the identity: with no order (onSortChange(null)) view rows are data rows', () => {
    expect(selectedData({ kind: 'rows', from: 0, to: 2 }, null, 3, 1).rows).toEqual([0, 1, 2]);
  });

  it('maps view rows back through a local sort', () => {
    expect(selectedData({ kind: 'rows', from: 0, to: 1 }, [2, 0, 1], 3, 1).rows).toEqual([2, 0]);
  });
});

describe('copyCells caps and abort', () => {
  const ok = async (): Promise<DbCellValue> => ({ kind: 'text', value: 'full', bytes: 4 });

  it('fetches at most 50 cut cells per copy: the 51st is copied as its preview', async () => {
    expect(COPY_FETCH_MAX_CELLS).toBe(50);
    const fetchCell = vi.fn(ok);
    const rows: DbCell[][] = Array.from({ length: 51 }, (_, i) => [String(i), long(`cut ${i}`, { bytes: 100 })]);
    const out = await copyCells({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell);
    expect(fetchCell).toHaveBeenCalledTimes(50);
    expect(out.unfetched).toBe(1);
    expect(out.text.split('\n')[50]).toBe('50\tcut 50');
  });

  it('fetches at most 16 MiB of full values per copy', async () => {
    expect(COPY_FETCH_MAX_BYTES).toBe(16 * 1024 * 1024);
    const fetchCell = vi.fn<(ds: string, req: DbCellRequest) => Promise<DbCellValue>>(ok);
    const six = 6 * 1024 * 1024;
    const rows: DbCell[][] = [['1', long('a', { bytes: six })], ['2', long('b', { bytes: six })], ['3', long('c', { bytes: six })], ['4', long('d', { bytes: 100 })]];
    const out = await copyCells({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell);
    // 6 + 6 fit; the third 6 MiB would pass 16 MiB; the small fourth still fits.
    expect(fetchCell.mock.calls.map(([, req]) => req.key.id)).toEqual(['1', '2', '4']);
    expect(out.unfetched).toBe(1);
  });

  it('an abort stops the fetches in flight and rejects', async () => {
    const ctrl = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const fetchCell = vi.fn((_ds: string, _req: DbCellRequest, signal?: AbortSignal) => {
      signals.push(signal);
      return new Promise<DbCellValue>((_res, rej) => signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError'))));
    });
    const rows: DbCell[][] = Array.from({ length: 6 }, (_, i) => [String(i), long('cut')]);
    const p = copyCells({ dataSourceId: 'd', columns: [id, body], rows, format: 'tsv', headers: false }, fetchCell, ctrl.signal);
    await Promise.resolve();
    expect(fetchCell).toHaveBeenCalledTimes(4);
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchCell).toHaveBeenCalledTimes(4); // nothing new starts after the abort
    expect(signals.every((s) => s === ctrl.signal)).toBe(true);
  });
});
