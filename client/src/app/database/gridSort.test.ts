import { describe, it, expect } from 'vitest';
import type { DbCell } from '@argus/shared';
import { cellText, compareDecimal, sortOrder } from './gridSort.js';

const col = (...vals: DbCell[]): DbCell[][] => vals.map((v) => [v]);

describe('cellText', () => {
  it('keeps NULL distinct from the empty string', () => {
    expect(cellText(null)).toBeNull();
    expect(cellText('')).toBe('');
  });

  it('gives numbers as text and a long value its preview', () => {
    expect(cellText(42)).toBe('42');
    expect(cellText('12345678901234567890')).toBe('12345678901234567890');
    expect(cellText({ kind: 'text', preview: 'abc', bytes: 70000, truncated: true })).toBe('abc');
    expect(cellText({ kind: 'binary', preview: '0x01', bytes: 1, truncated: false })).toBe('0x01');
  });
});

describe('compareDecimal', () => {
  it('compares literal decimals without losing precision', () => {
    expect(compareDecimal('12345678901234567891', '12345678901234567890')).toBeGreaterThan(0);
    expect(compareDecimal('0.10000000000000000001', '0.1')).toBeGreaterThan(0);
    expect(compareDecimal('-2', '-10')).toBeGreaterThan(0);
    expect(compareDecimal('-0.0', '0')).toBe(0);
    expect(compareDecimal('007.50', '7.5')).toBe(0);
    expect(compareDecimal('10', '9')).toBeGreaterThan(0);
  });
});

describe('sortOrder', () => {
  it('compares numeric columns as numbers: 10 after 9', () => {
    const rows = col('10', '9', 100, '-1');
    expect(sortOrder(rows, 0, 'asc', true)).toEqual([3, 1, 0, 2]);
    expect(sortOrder(rows, 0, 'desc', true)).toEqual([2, 0, 1, 3]);
  });

  it('keeps BIGINT precision', () => {
    const rows = col('9007199254740993', '9007199254740992');
    expect(sortOrder(rows, 0, 'asc', true)).toEqual([1, 0]);
  });

  it('compares text naturally with the collator', () => {
    const rows = col('item10', 'item9', 'Apple', 'banana');
    expect(sortOrder(rows, 0, 'asc', false)).toEqual([2, 3, 1, 0]);
  });

  it('puts NULLs first ascending and last descending', () => {
    const rows = col('b', null, 'a', null);
    expect(sortOrder(rows, 0, 'asc', false)).toEqual([1, 3, 2, 0]);
    expect(sortOrder(rows, 0, 'desc', false)).toEqual([0, 2, 1, 3]);
    expect(sortOrder(col(2, null, 1), 0, 'desc', true)).toEqual([0, 2, 1]);
  });

  it('is stable for ties in both directions', () => {
    const rows = col('x', 'y', 'x', 'x', 'y');
    expect(sortOrder(rows, 0, 'asc', false)).toEqual([0, 2, 3, 1, 4]);
    expect(sortOrder(rows, 0, 'desc', false)).toEqual([1, 4, 0, 2, 3]);
  });

  it('sorts the column asked for', () => {
    const rows: DbCell[][] = [['a', 2], ['b', 1]];
    expect(sortOrder(rows, 1, 'asc', true)).toEqual([1, 0]);
  });
});
