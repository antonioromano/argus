import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import type { TileQuickAction } from '@argus/shared';
import {
  ALL_QUICK_ACTIONS,
  moveAction,
  TILE_QUICK_ACTIONS_MAX,
  tileActionMeta,
} from '../../constants/tileActions.js';
import { Icon, Tooltip } from '../../components/primitives/index.js';
import { isMac } from '../../utils/platform.js';

const REORDER_KEYS = isMac ? ['⌥↑', '⌥↓'] : ['Alt+↑', 'Alt+↓'];

interface QuickActionsPickerProps {
  /** Pinned actions, left to right as the header shows them. */
  value: readonly TileQuickAction[];
  onChange: (next: TileQuickAction[]) => void;
}

/**
 * The session header's pinned actions, as rows with a switch each. Pinned rows
 * sit on top in header order — drag a row by its grip to reorder, or Alt+↑/↓
 * on the grip — and the rest follow under "In ⋯ menu only". At
 * TILE_QUICK_ACTIONS_MAX pinned, the remaining switches are disabled.
 *
 * Rows change background only on hover — no size change, so the list never
 * reflows under the cursor.
 */
export function QuickActionsPicker({ value, onChange }: QuickActionsPickerProps) {
  // While dragging, the order is previewed locally and saved once on drop.
  const [draft, setDraft] = useState<TileQuickAction[] | null>(null);
  const [dragId, setDragId] = useState<TileQuickAction | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pinned = draft ?? [...value];
  const rest = ALL_QUICK_ACTIONS.filter((id) => !pinned.includes(id));
  const full = pinned.length >= TILE_QUICK_ACTIONS_MAX;

  const toggle = (id: TileQuickAction) => {
    if (value.includes(id)) onChange(value.filter((a) => a !== id));
    else if (value.length < TILE_QUICK_ACTIONS_MAX) onChange([...value, id]);
    else return;
    // The row moves between the pinned and unpinned groups, which remounts it:
    // keep keyboard focus on its switch.
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-action="${id}"] .argus-qa-switch`)?.focus());
  };
  const onDragOver = (e: DragEvent, overId: TileQuickAction) => {
    if (!dragId) return;
    e.preventDefault();
    const from = pinned.indexOf(dragId);
    const to = pinned.indexOf(overId);
    if (from !== to && to >= 0) setDraft(moveAction(pinned, from, to));
  };
  const finish = () => {
    if (draft && draft.some((id, i) => id !== value[i])) onChange(draft);
    setDraft(null);
    setDragId(null);
  };
  const onGripKey = (e: KeyboardEvent, index: number) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const id = value[index];
    onChange(moveAction(value, index, index + (e.key === 'ArrowUp' ? -1 : 1)));
    // The row moves in the DOM, which drops focus: put it back on its grip so
    // Alt+↑/↓ can be pressed again.
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-action="${id}"] .argus-qa-grip`)?.focus());
  };

  const switchButton = (id: TileQuickAction, on: boolean, label: string, disabled: boolean) => (
    <button
      type="button"
      role="switch"
      className="argus-qa-switch"
      aria-checked={on}
      aria-label={`Pin ${label}`}
      disabled={disabled}
      onClick={() => toggle(id)}
    />
  );

  const row = (id: TileQuickAction, index: number) => {
    const meta = tileActionMeta(id);
    const on = index >= 0;
    return (
      <div
        key={id}
        className="argus-qa-row"
        data-on={on}
        data-dragging={dragId === id}
        data-action={id}
        draggable={on}
        onDragStart={on ? (e) => {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', id);
          setDragId(id);
        } : undefined}
        onDragOver={on ? (e) => onDragOver(e, id) : undefined}
        onDrop={on ? (e) => { e.preventDefault(); finish(); } : undefined}
        onDragEnd={on ? finish : undefined}
      >
        {on ? (
          <Tooltip content="Drag to reorder" shortcut={REORDER_KEYS}>
            <button
              type="button"
              className="argus-qa-grip"
              aria-label={`Reorder ${meta.label}`}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              onKeyDown={(e) => onGripKey(e, index)}
            >⋮⋮</button>
          </Tooltip>
        ) : <span className="argus-qa-grip" aria-hidden />}
        <Icon icon={meta.icon} size="md" className="argus-qa-icon" />
        <span className="argus-qa-label">
          <span className="argus-qa-name">{meta.label}</span>
          <span className="argus-qa-hint">{meta.hint}</span>
        </span>
        {!on && full ? (
          <Tooltip content={`Up to ${TILE_QUICK_ACTIONS_MAX} pinned actions`} detail="Unpin one to make room">
            {switchButton(id, on, meta.label, true)}
          </Tooltip>
        ) : switchButton(id, on, meta.label, false)}
      </div>
    );
  };

  return (
    <div ref={listRef} className="argus-qa-list" role="group" aria-label="Quick actions">
      {pinned.map((id, i) => row(id, i))}
      {rest.length > 0 && (
        <div className="argus-qa-divider">
          In ⋯ menu only{full ? ` · ${TILE_QUICK_ACTIONS_MAX} of ${TILE_QUICK_ACTIONS_MAX} pinned` : ''}
        </div>
      )}
      {rest.map((id) => row(id, -1))}
    </div>
  );
}
