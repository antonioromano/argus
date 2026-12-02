import type { SessionInfo } from '@argus/shared';
import { filterSessions } from '../../utils/sessionFilter.js';

/** Most tiles Mosaic renders; sessions past it are listed as "N more hidden". */
export const MAX_TILES = 12;

type IsMinimized = (id: string, groupFilterIds: Set<string> | null | undefined, activeGroupId: string | null | undefined) => boolean;

/**
 * How many chips Mosaic's minimized row shows: the same filter and tile cap
 * Mosaic applies, so the title bar's count never disagrees with the row.
 */
export function minimizedRowCount(
  sessions: SessionInfo[],
  filter: string,
  isMinimized: IsMinimized,
  groupFilterIds: Set<string> | null | undefined,
  activeGroupId: string | null | undefined,
): number {
  return filterSessions(sessions, filter)
    .slice(0, MAX_TILES)
    .filter((s) => isMinimized(s.id, groupFilterIds, activeGroupId))
    .length;
}
