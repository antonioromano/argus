import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbCell, DbCellValue, DbResultColumn } from '@argus/shared';
import { CellViewer } from './CellViewer.js';
import { prettyJson } from './prettyJson.js';

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const colDef = (over: Partial<DbResultColumn> = {}): DbResultColumn => ({
  name: 'doc', type: 'VARCHAR', schema: 's', table: 't', tableAlias: 't', orgName: 'doc', primaryKey: false, numeric: false, ...over,
});

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); globalThis.IS_REACT_ACT_ENVIRONMENT = undefined; });

function render(cell: DbCell, opts: {
  column?: DbResultColumn; canFetchFull?: boolean; onFetchFull?: () => Promise<DbCellValue>; onClose?: () => void;
  editing?: { onApply(v: string | null): void; onCancel(): void };
} = {}) {
  act(() => root.render(
    <CellViewer
      column={opts.column ?? colDef()} cell={cell} canFetchFull={opts.canFetchFull ?? false}
      onFetchFull={opts.onFetchFull ?? (() => Promise.reject(new Error('no')))} onClose={opts.onClose ?? (() => {})}
      editing={opts.editing}
    />,
  ));
}
const value = () => container.querySelector<HTMLElement>('.argus-db-cellviewer-value')!;
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label));

describe('prettyJson', () => {
  it('re-indents without parsing numbers', () => {
    expect(prettyJson('{"a":12345678901234567890,"b":[1,{"c":"x, y"}],"e":{}}')).toBe(
      '{\n  "a": 12345678901234567890,\n  "b": [\n    1,\n    {\n      "c": "x, y"\n    }\n  ],\n  "e": {}\n}',
    );
  });

  it('leaves scalars and invalid JSON alone', () => {
    expect(prettyJson('42')).toBeNull();
    expect(prettyJson('"s"')).toBeNull();
    expect(prettyJson('{oops')).toBeNull();
  });

  it('falls back to the raw text for very deep nesting', () => {
    const deep = '['.repeat(20000) + ']'.repeat(20000);
    expect(prettyJson(deep)).toBeNull();
    const ok = '['.repeat(10) + '1' + ']'.repeat(10);
    expect(prettyJson(ok)).not.toBeNull();
  });

  it('keeps escaped quotes inside strings', () => {
    expect(prettyJson('["a\\"]b"]')).toBe('[\n  "a\\"]b"\n]');
  });
});

describe('CellViewer', () => {
  it('names the column and its type', () => {
    render('x', { column: colDef({ name: 'title', type: 'VARCHAR' }) });
    expect(container.textContent).toContain('title');
    expect(container.textContent).toContain('VARCHAR');
  });

  it('pretty-prints JSON', () => {
    render('{"a":1}', { column: colDef({ type: 'JSON' }) });
    expect(value().textContent).toBe('{\n  "a": 1\n}');
    render('[1,2]');
    expect(value().textContent).toBe('[\n  1,\n  2\n]');
  });

  it('shows NULL as such, and the empty string as empty', () => {
    render(null);
    expect(value().querySelector('.argus-db-null')?.textContent).toBe('NULL');
    render('');
    expect(value().querySelector('.argus-db-null')).toBeNull();
    expect(value().textContent).toBe('');
  });

  it('shows binary as hex', () => {
    render({ kind: 'binary', preview: '0x01ff', bytes: 2, truncated: false });
    expect(value().textContent).toBe('0x01ff');
  });

  it('offers no full value for a value that is complete', () => {
    render('short', { canFetchFull: true });
    expect(button('Show full value')).toBeUndefined();
  });

  it('Show full value replaces the preview with the fetched value', async () => {
    const onFetchFull = vi.fn(async (): Promise<DbCellValue> => ({ kind: 'text', value: 'the whole thing', bytes: 15 }));
    render({ kind: 'text', preview: 'the wh', bytes: 15, truncated: true }, { canFetchFull: true, onFetchFull });
    expect(value().textContent).toBe('the wh…');
    await act(async () => { button('Show full value')!.click(); });
    expect(onFetchFull).toHaveBeenCalledTimes(1);
    expect(value().textContent).toBe('the whole thing');
    expect(button('Show full value')).toBeUndefined();
  });

  it('shows an inline error when the fetch fails', async () => {
    render({ kind: 'text', preview: 'p', bytes: 99, truncated: true }, { canFetchFull: true, onFetchFull: () => Promise.reject(new Error('boom')) });
    await act(async () => { button('Show full value')!.click(); });
    expect(container.querySelector('.argus-inline-surface-error')).not.toBeNull();
    expect(value().textContent).toBe('p…');
  });

  it('disables Show full value without a usable primary key', () => {
    render({ kind: 'text', preview: 'p', bytes: 99, truncated: true }, { canFetchFull: false });
    expect(button('Show full value')?.disabled).toBe(true);
    expect(container.textContent).toContain('This value can’t be loaded in full: the result has no primary key for its table.');
  });

  it('closes from the close button', () => {
    const onClose = vi.fn();
    render('x', { onClose });
    act(() => (container.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalled();
  });

  describe('edit mode', () => {
    const area = () => container.querySelector<HTMLTextAreaElement>('textarea')!;
    function type(text: string) {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      act(() => { set.call(area(), text); area().dispatchEvent(new Event('input', { bubbles: true })); });
    }

    it('edits the value in a textarea; Apply sends the text as typed', () => {
      const editing = { onApply: vi.fn(), onCancel: vi.fn() };
      render('line 1\nline 2', { editing });
      expect(area().value).toBe('line 1\nline 2');
      expect(area().getAttribute('aria-label')).toBe('Value of doc');
      expect(document.activeElement).toBe(area());
      type('line 1\nline 2\nline 3');
      act(() => button('Apply')!.click());
      expect(editing.onApply).toHaveBeenCalledWith('line 1\nline 2\nline 3');
    });

    it('JSON is edited as it was loaded, not re-indented (an untouched Apply changes nothing)', () => {
      const editing = { onApply: vi.fn(), onCancel: vi.fn() };
      render('{"a":1}', { column: colDef({ type: 'JSON' }), editing });
      expect(area().value).toBe('{"a":1}');
    });

    it('Set to NULL applies NULL; a NULL value opens empty', () => {
      const editing = { onApply: vi.fn(), onCancel: vi.fn() };
      render(null, { editing });
      expect(area().value).toBe('');
      act(() => button('Set to NULL')!.click());
      expect(editing.onApply).toHaveBeenCalledWith(null);
    });

    it('Cancel and Escape cancel without applying', () => {
      const editing = { onApply: vi.fn(), onCancel: vi.fn() };
      const onClose = vi.fn();
      render('x', { editing, onClose });
      act(() => button('Cancel')!.click());
      expect(editing.onCancel).toHaveBeenCalledTimes(1);
      act(() => { area().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(editing.onCancel).toHaveBeenCalledTimes(2);
      expect(onClose).not.toHaveBeenCalled();
      expect(editing.onApply).not.toHaveBeenCalled();
    });
  });
});
