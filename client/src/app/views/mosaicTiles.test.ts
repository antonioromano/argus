import { describe, it, expect } from 'vitest';
import type { SessionInfo } from '@argus/shared';
import { minimizedRowCount, MAX_TILES } from './mosaicTiles.js';

const mk = (n: number) => ({ id: `s${n}`, name: `s${n}`, folderPath: `/tmp/s${n}`, agentType: 'claude' }) as unknown as SessionInfo;
const sessions = Array.from({ length: MAX_TILES + 3 }, (_, i) => mk(i));

describe('minimizedRowCount', () => {
  it('counts only minimized sessions within the tile cap, as the row does', () => {
    // The three past the cap are minimized: Mosaic renders no chip for them.
    const pastCap = new Set(sessions.slice(MAX_TILES).map((s) => s.id));
    expect(minimizedRowCount(sessions, '', (id) => pastCap.has(id), null, null)).toBe(0);
  });

  it('applies the filter before the cap', () => {
    const min = new Set(['s1', 's13']);
    expect(minimizedRowCount(sessions, 's13', (id) => min.has(id), null, null)).toBe(1);
    expect(minimizedRowCount(sessions, '', (id) => min.has(id), null, null)).toBe(1);
  });
});
