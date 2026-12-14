import { useMemo } from 'react';
import { comboMatches, normalizeCombo } from './combo.js';
import type { AppConfig } from '@argus/shared';
import { SHORTCUTS, hiddenShortcuts, scopeOf, type ShortcutActionId, type ShortcutScope } from './registry.js';

export type ResolvedShortcuts = Record<ShortcutActionId, string>;

/** Merge user overrides over registry defaults. Fixed actions ignore overrides. */
export function resolveShortcuts(overrides?: Record<string, string>): ResolvedShortcuts {
  const out = {} as ResolvedShortcuts;
  for (const a of SHORTCUTS) {
    if (a.fixed) {
      out[a.id] = a.defaultCombo;
      continue;
    }
    const raw = overrides?.[a.id];
    const normalized = raw ? normalizeCombo(raw) : '';
    out[a.id] = normalized || a.defaultCombo;
  }
  return out;
}

const NONE: ReadonlySet<ShortcutActionId> = new Set();

/** The action whose resolved combo matches the event, else null. Actions of an active
 *  scope (see keyboard/scopes) win over global ones; inactive scoped actions never match,
 *  nor do `hidden` ones (a beta that is off, see `hiddenShortcuts`). */
export function matchEvent(
  e: KeyboardEvent,
  resolved: ResolvedShortcuts,
  scopes: ReadonlySet<ShortcutScope> = new Set(),
  hidden: ReadonlySet<ShortcutActionId> = NONE,
): ShortcutActionId | null {
  for (const a of SHORTCUTS) {
    const scope = scopeOf(a);
    if (scope !== 'global' && scopes.has(scope) && !hidden.has(a.id) && comboMatches(e, resolved[a.id])) return a.id;
  }
  for (const a of SHORTCUTS) {
    if (scopeOf(a) === 'global' && !hidden.has(a.id) && comboMatches(e, resolved[a.id])) return a.id;
  }
  return null;
}

/** Action ids that resolve to the same combo as another action in the same scope (for
 *  conflict warnings). A scoped action shadowing a global one is intended, not a conflict;
 *  a `hidden` action is skipped. */
export function findConflicts(resolved: ResolvedShortcuts, hidden: ReadonlySet<ShortcutActionId> = NONE): Set<ShortcutActionId> {
  const seen = new Map<string, ShortcutActionId>();
  const conflicting = new Set<ShortcutActionId>();
  for (const a of SHORTCUTS) {
    if (hidden.has(a.id)) continue;
    const combo = `${scopeOf(a)}:${resolved[a.id]}`;
    const prev = seen.get(combo);
    if (prev) {
      conflicting.add(prev);
      conflicting.add(a.id);
    } else {
      seen.set(combo, a.id);
    }
  }
  return conflicting;
}

export interface ShortcutsApi {
  resolved: ResolvedShortcuts;
  match: (e: KeyboardEvent, scopes?: ReadonlySet<ShortcutScope>) => ShortcutActionId | null;
  comboFor: (id: ShortcutActionId) => string;
  conflicts: Set<ShortcutActionId>;
  /** Actions whose beta is off: not matched, not listed, not in `conflicts`. */
  hidden: ReadonlySet<ShortcutActionId>;
}

/** Reactive resolver derived from AppConfig.keyboardShortcuts and the beta flags.
 *  Pure given its args. */
export function useShortcuts(overrides?: Record<string, string>, config?: Partial<AppConfig> | null): ShortcutsApi {
  const hiddenNow = hiddenShortcuts(config);
  // A fresh set each render; key the memo on its contents.
  const hiddenKey = [...hiddenNow].join(',');
  return useMemo(() => {
    const resolved = resolveShortcuts(overrides);
    const hidden = new Set(hiddenKey ? (hiddenKey.split(',') as ShortcutActionId[]) : []);
    return {
      resolved,
      match: (e: KeyboardEvent, scopes?: ReadonlySet<ShortcutScope>) => matchEvent(e, resolved, scopes, hidden),
      comboFor: (id: ShortcutActionId) => resolved[id],
      conflicts: findConflicts(resolved, hidden),
      hidden,
    };
  }, [overrides, hiddenKey]);
}
