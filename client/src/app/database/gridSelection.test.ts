import { describe, it, expect } from 'vitest';
import { selectedBlock } from './gridSelection.js';

describe('selectedBlock', () => {
  it('gives a cell range in order, whichever corner is the anchor', () => {
    const forward = selectedBlock({ kind: 'cells', anchor: { row: 1, col: 0 }, focus: { row: 3, col: 2 } }, 10, 5);
    expect(forward).toEqual({ rows: [1, 2, 3], cols: [0, 1, 2] });
    const reversed = selectedBlock({ kind: 'cells', anchor: { row: 3, col: 2 }, focus: { row: 1, col: 0 } }, 10, 5);
    expect(reversed).toEqual(forward);
  });

  it('gives one cell for a collapsed selection', () => {
    expect(selectedBlock({ kind: 'cells', anchor: { row: 4, col: 1 }, focus: { row: 4, col: 1 } }, 10, 5)).toEqual({ rows: [4], cols: [1] });
  });

  it('gives whole rows across every column', () => {
    expect(selectedBlock({ kind: 'rows', from: 2, to: 0 }, 10, 3)).toEqual({ rows: [0, 1, 2], cols: [0, 1, 2] });
  });

  it('gives whole columns down every loaded row', () => {
    expect(selectedBlock({ kind: 'columns', from: 2, to: 1 }, 3, 4)).toEqual({ rows: [0, 1, 2], cols: [1, 2] });
  });

  it('gives everything for all', () => {
    expect(selectedBlock({ kind: 'all' }, 2, 2)).toEqual({ rows: [0, 1], cols: [0, 1] });
  });

  it('clamps to the loaded rows and the columns (G14)', () => {
    // Rows past rowCount (not loaded, or Plan 4's added rows) are never copied.
    expect(selectedBlock({ kind: 'cells', anchor: { row: 8, col: 1 }, focus: { row: 12, col: 9 } }, 10, 3)).toEqual({ rows: [8, 9], cols: [1, 2] });
    expect(selectedBlock({ kind: 'rows', from: 5, to: 50 }, 7, 1)).toEqual({ rows: [5, 6], cols: [0] });
    expect(selectedBlock({ kind: 'rows', from: 20, to: 30 }, 7, 1)).toEqual({ rows: [], cols: [0] });
    expect(selectedBlock({ kind: 'columns', from: 0, to: 9 }, 2, 2)).toEqual({ rows: [0, 1], cols: [0, 1] });
    expect(selectedBlock({ kind: 'cells', anchor: { row: -2, col: -1 }, focus: { row: 0, col: 0 } }, 5, 5)).toEqual({ rows: [0], cols: [0] });
  });

  it('is empty with no loaded rows or no columns', () => {
    expect(selectedBlock({ kind: 'all' }, 0, 3)).toEqual({ rows: [], cols: [0, 1, 2] });
    expect(selectedBlock({ kind: 'all' }, 3, 0)).toEqual({ rows: [0, 1, 2], cols: [] });
  });
});
