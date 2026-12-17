import { describe, it, expect } from 'vitest';
import type { SessionInfo, SessionGroup } from '@argus/shared';
import type { GroupedSessions } from '../hooks/useGroups.js';
import { jumpDigit, jumpTarget, sidebarOrder } from './sessionJump.js';

const s = (id: string) => ({ id }) as SessionInfo;
const g = (id: string) => ({ id, name: id, color: 'gray', collapsed: false, sessionIds: [] }) as SessionGroup;
const grouped = (over: Partial<GroupedSessions> = {}): GroupedSessions => ({
  favorites: { collapsed: false, items: [s('fav'), { ghost: true, id: 'gone', meta: {} } as never] },
  groups: [{ group: { ...g('a'), collapsed: true }, sessions: [s('a1'), s('a2')] }, { group: g('b'), sessions: [s('b1')] }],
  others: [s('o1'), s('o2')],
  othersColor: null,
  ...over,
});
const key = (code: string, mods: Partial<KeyboardEvent> = {}) =>
  ({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, code, ...mods }) as KeyboardEvent;

describe('sidebarOrder', () => {
  it('lists favourites, then each group (collapsed too), then Others; skips ghosts', () => {
    expect(sidebarOrder(grouped(), () => false).map((x) => x.id)).toEqual(['fav', 'a1', 'a2', 'b1', 'o1', 'o2']);
  });
  it('skips sessions another window owns', () => {
    expect(sidebarOrder(grouped(), (id) => id === 'a2' || id === 'o1').map((x) => x.id)).toEqual(['fav', 'a1', 'b1', 'o2']);
  });
});

describe('jumpTarget (Chrome rule)', () => {
  const order = ['fav', 'a1', 'a2', 'b1', 'o1', 'o2'].map(s);
  it('1–8 open that place', () => {
    expect(jumpTarget(order, 1)).toBe('fav');
    expect(jumpTarget(order, 4)).toBe('b1');
  });
  it('9 opens the last one, however many there are', () => {
    expect(jumpTarget(order, 9)).toBe('o2');
    expect(jumpTarget(Array.from({ length: 12 }, (_, i) => s(`s${i}`)), 9)).toBe('s11');
  });
  it('a place past the end, or no sessions, opens nothing', () => {
    expect(jumpTarget(order, 8)).toBeNull();
    expect(jumpTarget([], 1)).toBeNull();
    expect(jumpTarget([], 9)).toBeNull();
  });
});

describe('jumpDigit', () => {
  it('reads ⌘1–⌘9 by physical key', () => {
    expect(jumpDigit(key('Digit1'))).toBe(1);
    expect(jumpDigit(key('Digit9'))).toBe(9);
  });
  it('leaves ⌘0 (Actual Size), other modifiers and other keys alone', () => {
    expect(jumpDigit(key('Digit0'))).toBeNull();
    expect(jumpDigit(key('Digit1', { shiftKey: true }))).toBeNull();
    expect(jumpDigit(key('Digit1', { altKey: true }))).toBeNull();
    expect(jumpDigit(key('Digit1', { ctrlKey: true }))).toBeNull();
    expect(jumpDigit(key('Digit1', { metaKey: false }))).toBeNull();
    expect(jumpDigit(key('Numpad1'))).toBeNull();
  });
});
