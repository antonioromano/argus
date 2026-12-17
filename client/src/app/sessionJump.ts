import type { SessionInfo } from '@argus/shared';
import type { GroupedSessions } from '../hooks/useGroups.js';

/**
 * The sessions of this window in the order its sidebar lists them: favourites,
 * then each group, then Others. Sessions another window owns are skipped, and
 * so are favourites whose session is gone. Collapsed groups still count, the
 * way a tab in a collapsed Chrome tab group keeps its number.
 */
export function sidebarOrder(grouped: GroupedSessions, isForeign: (id: string) => boolean): SessionInfo[] {
  const seen = new Set<string>();
  const out: SessionInfo[] = [];
  const add = (s: SessionInfo) => {
    if (seen.has(s.id) || isForeign(s.id)) return;
    seen.add(s.id);
    out.push(s);
  };
  for (const item of grouped.favorites?.items ?? []) if (!('ghost' in item)) add(item);
  for (const { sessions } of grouped.groups) sessions.forEach(add);
  grouped.others.forEach(add);
  return out;
}

/** ⌘1–⌘9 from a keydown: the digit, or null. Matched on the physical key, so it
 *  works on layouts where the digits need Shift (AZERTY). */
export function jumpDigit(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'code'>): number | null {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return null;
  const m = /^Digit([1-9])$/.exec(e.code);
  return m ? Number(m[1]) : null;
}

/** Chrome's rule: 1–8 is that place, 9 is the last one. Null when there is no such session. */
export function jumpTarget(order: readonly SessionInfo[], digit: number): string | null {
  if (order.length === 0) return null;
  if (digit === 9) return order[order.length - 1].id;
  return order[digit - 1]?.id ?? null;
}
