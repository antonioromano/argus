import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DbResultColumn } from '@argus/shared';

const calls = vi.hoisted(() => ({ n: 0 }));
vi.mock('./prettyJson.js', async (orig) => {
  const real = await orig<typeof import('./prettyJson.js')>();
  return { prettyJson: (t: string) => { calls.n++; return real.prettyJson(t); } };
});
const { CellViewer } = await import('./CellViewer.js');

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined; }

const column: DbResultColumn = { name: 'doc', type: 'JSON', schema: 's', table: 't', tableAlias: 't', orgName: 'doc', primaryKey: false, numeric: false };

let container: HTMLDivElement; let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container);
  act(() => { root = createRoot(container); });
});
afterEach(() => { act(() => root.unmount()); container.remove(); globalThis.IS_REACT_ACT_ENVIRONMENT = undefined; });

describe('CellViewer formatting', () => {
  it('formats a value once, not on every render', () => {
    const cell = '{"a":1}';
    const draw = () => act(() => root.render(
      <CellViewer column={column} cell={cell} canFetchFull={false} onFetchFull={() => Promise.reject(new Error('x'))} onClose={() => {}} />,
    ));
    draw();
    const after = calls.n;
    draw(); draw();
    expect(calls.n).toBe(after);
    expect(after).toBe(1);
  });
});
