import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbResultColumn } from '@argus/shared';
import { ExportSheet, type ExportChoice } from './ExportSheet.js';
import { buildExportRequest, exportName, exportSentColumns } from './useDbExport.js';
import { fullValueRequest } from './fullValue.js';
import { chooseOption, selectOptionValues } from '../../components/primitives/selectTestUtils.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => {
  act(() => root.unmount()); container.remove();
  document.body.innerHTML = '';
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
});

function render(over: Partial<Parameters<typeof ExportSheet>[0]> = {}) {
  const onExport = vi.fn<(c: ExportChoice) => void>();
  const onCancel = vi.fn();
  act(() => root.render(
    <ExportSheet isOpen hasSelection={false} loadedRows={1234} prod={false} onExport={onExport} onCancel={onCancel} {...over} />,
  ));
  return { onExport, onCancel };
}
const q = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel);
const radio = (label: string) => [...document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
  .find((r) => r.closest('label')?.textContent?.startsWith(label));
const checkbox = (label: string) => [...document.body.querySelectorAll<HTMLElement>('[role="checkbox"]')]
  .find((c) => c.parentElement?.textContent?.includes(label));
const button = (label: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent === label);
const input = (label: string) => [...document.body.querySelectorAll('label')]
  .find((l) => l.querySelector('.eyebrow')?.textContent?.startsWith(label))?.querySelector('input') ?? null;
const formatField = () => q('[aria-label="Format"][aria-haspopup]')!;
function type(el: HTMLInputElement, value: string) {
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('ExportSheet', () => {
  it('offers the seven formats, CSV first', () => {
    render();
    expect(selectOptionValues(formatField())).toEqual(['csv', 'tsv', 'json', 'jsonl', 'sql', 'markdown', 'xlsx']);
  });

  it('Selection is off without one; loaded rows show their count; whole result has its hint', () => {
    render();
    expect(radio('Selection')!.disabled).toBe(true);
    expect(radio('Loaded rows (1,234)')!.checked).toBe(true);
    expect(document.body.textContent).toContain('Runs the statement again and writes every row on the server.');
  });

  it('with a selection, Selection is picked first', () => {
    render({ hasSelection: true });
    expect(radio('Selection')!.disabled).toBe(false);
    expect(radio('Selection')!.checked).toBe(true);
  });

  it('exports CSV with the default options', () => {
    const { onExport } = render();
    act(() => button('Export…')!.click());
    expect(onExport).toHaveBeenCalledWith({
      scope: 'loaded',
      options: { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true },
    });
  });

  it('delimiter and quote only for CSV; escape formulas only for CSV and TSV', () => {
    render();
    expect(input('Delimiter')).not.toBeNull();
    expect(input('Quote')).not.toBeNull();
    expect(checkbox('Escape spreadsheet formulas')).toBeDefined();
    chooseOption(formatField(), 'tsv');
    expect(input('Delimiter')).toBeNull();
    expect(checkbox('Escape spreadsheet formulas')).toBeDefined();
    for (const f of ['json', 'jsonl', 'sql', 'markdown', 'xlsx']) {
      chooseOption(formatField(), f);
      expect(input('Delimiter')).toBeNull();
      expect(checkbox('Escape spreadsheet formulas')).toBeUndefined();
    }
  });

  it('a format without delimiters still sends valid ones, and never escapes', () => {
    const { onExport } = render();
    type(input('Delimiter')!, ';');
    chooseOption(formatField(), 'json');
    act(() => radio('Whole result')!.click());
    act(() => button('Export…')!.click());
    expect(onExport.mock.calls[0]![0]).toEqual({
      scope: 'whole',
      options: { format: 'json', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: false },
    });
  });

  it('CSV takes its options from the fields', () => {
    const { onExport } = render({ hasSelection: true });
    type(input('Delimiter')!, ';');
    type(input('Quote')!, "'");
    act(() => checkbox('Include headers')!.click());
    act(() => checkbox('Escape spreadsheet formulas')!.click());
    act(() => [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].find((b) => b.textContent === 'NULL')!.click());
    act(() => [...document.body.querySelectorAll<HTMLElement>('[role="radio"]')].find((b) => b.textContent === 'ISO 8601')!.click());
    act(() => button('Export…')!.click());
    expect(onExport.mock.calls[0]![0]).toEqual({
      scope: 'selection',
      options: { format: 'csv', delimiter: ';', quote: "'", headers: false, nullAs: 'NULL', dates: 'iso', escapeFormulas: false },
    });
  });

  it('an invalid delimiter says why and blocks Export', () => {
    const { onExport } = render();
    type(input('Quote')!, ',');
    expect(document.body.textContent).toContain('one character');
    expect(button('Export…')!.disabled).toBe(true);
    act(() => button('Export…')!.click());
    expect(onExport).not.toHaveBeenCalled();
  });

  it('a selection too large to send is off, says to export the whole result, and is not picked', () => {
    const { onExport } = render({ hasSelection: true, tooLarge: { selection: true, loaded: false } });
    expect(radio('Selection')!.disabled).toBe(true);
    expect(document.body.textContent).toContain('This selection is too large to send. Export the whole result instead.');
    expect(radio('Loaded rows')!.checked).toBe(true);
    act(() => button('Export…')!.click());
    expect(onExport.mock.calls[0]![0].scope).toBe('loaded');
  });

  it('when the loaded rows are too large too, Whole result is what is left', () => {
    const { onExport } = render({ hasSelection: true, tooLarge: { selection: true, loaded: true } });
    expect(radio('Loaded rows')!.disabled).toBe(true);
    expect(radio('Whole result')!.checked).toBe(true);
    act(() => button('Export…')!.click());
    expect(onExport.mock.calls[0]![0].scope).toBe('whole');
  });

  it('without a run to find again, Whole result is not offered', () => {
    render({ canWhole: false });
    expect(radio('Whole result')!.disabled).toBe(true);
  });

  it('with nothing that can be sent, Export… is off', () => {
    const { onExport } = render({ canWhole: false, tooLarge: { selection: false, loaded: true } });
    expect(button('Export…')!.disabled).toBe(true);
    act(() => button('Export…')!.click());
    expect(onExport).not.toHaveBeenCalled();
  });

  it('Cancel closes', () => {
    const { onCancel } = render();
    act(() => button('Cancel')!.click());
    expect(onCancel).toHaveBeenCalled();
  });
});

const col = (name: string, table = 'links'): DbResultColumn => ({
  name, type: 'VARCHAR', schema: 's', table, tableAlias: table, orgName: name, primaryKey: name === 'id', numeric: false,
});
const options = { format: 'csv', delimiter: ',', quote: '"', headers: true, nullAs: 'empty', dates: 'asIs', escapeFormulas: true } as const;

describe('buildExportRequest', () => {
  const columns = [col('id'), col('url'), col('title')];
  const rows: DbCell[][] = [['1', 'a', 'A'], ['2', 'b', 'B'], ['3', 'c', 'C']];
  const ctx = {
    name: 'links', columns, rows, order: [2, 0, 1] as const, source: { tabId: 't1', runId: 'r1', index: 1 },
    selection: { kind: 'cells', anchor: { row: 0, col: 1 }, focus: { row: 1, col: 2 } } as const,
  };

  it('selection: every column (for the key), the selected block as `cols`, its loaded rows in view order', () => {
    expect(buildExportRequest({ scope: 'selection', options }, ctx)).toEqual({
      scope: 'rows', name: 'links', options, columns, cols: [1, 2], rows: [['3', 'c', 'C'], ['1', 'a', 'A']],
    });
  });

  it('selection: cells neither selected nor a primary key are sent as null (the body stays small)', () => {
    const wide = [col('id'), col('url'), col('title'), col('blob')];
    const req = buildExportRequest({ scope: 'selection', options }, {
      ...ctx, columns: wide, rows: [['1', 'a', 'A', 'x'.repeat(50)]], order: null,
      selection: { kind: 'cells', anchor: { row: 0, col: 1 }, focus: { row: 0, col: 1 } },
    });
    expect(req.cols).toEqual([1]);
    expect(req.rows).toEqual([['1', 'a', null, null]]);
    expect(exportSentColumns(wide, [1])).toEqual([0, 1]);
  });

  it('parity: a selection without its primary key gets the same full-value lookup as Copy', () => {
    const cut: DbCell = { kind: 'text', preview: 'p', bytes: 70000, truncated: true };
    const c2 = { ...ctx, columns: [col('id'), col('body')], rows: [['7', cut]] as DbCell[][], order: null,
      selection: { kind: 'cells', anchor: { row: 0, col: 1 }, focus: { row: 0, col: 1 } } as const };
    const req = buildExportRequest({ scope: 'selection', options }, c2);
    const copy = fullValueRequest(c2.columns, c2.rows[0]!, 1);
    expect(copy).toEqual({ schema: 's', table: 'links', column: 'body', key: { id: '7' } });
    expect(fullValueRequest(req.columns!, req.rows![0]!, req.cols![0]!)).toEqual(copy);
  });

  it('selection reaching past the loaded rows is clamped to them (G14)', () => {
    const req = buildExportRequest({ scope: 'selection', options }, { ...ctx, order: null, selection: { kind: 'rows', from: 1, to: 99 } });
    expect(req.rows).toEqual([['2', 'b', 'B'], ['3', 'c', 'C']]);
  });

  it('loaded rows: every loaded row and column, in view order', () => {
    expect(buildExportRequest({ scope: 'loaded', options }, ctx)).toEqual({
      scope: 'rows', name: 'links', options, columns, rows: [rows[2], rows[0], rows[1]],
    });
  });

  it('whole result: the store’s run and the result’s index, no rows', () => {
    expect(buildExportRequest({ scope: 'whole', options }, ctx)).toEqual({
      scope: 'whole', name: 'links', options, source: { tabId: 't1', runId: 'r1', index: 1 },
    });
  });

  it('sends only the column fields the server takes', () => {
    const extra = { ...col('id'), extra: 1 } as DbResultColumn;
    const req = buildExportRequest({ scope: 'loaded', options }, { ...ctx, columns: [extra], rows: [['1']], order: null });
    expect(Object.keys(req.columns![0]!).sort()).toEqual(['name', 'numeric', 'orgName', 'primaryKey', 'schema', 'table', 'tableAlias', 'type']);
  });
});

describe('exportName', () => {
  it('is the table when every column comes from one, else "result"', () => {
    expect(exportName([col('id'), col('url')])).toBe('links');
    expect(exportName([col('id'), col('n', 'other')])).toBe('result');
    expect(exportName([col('x', '')])).toBe('result');
    expect(exportName([])).toBe('result');
  });
});
