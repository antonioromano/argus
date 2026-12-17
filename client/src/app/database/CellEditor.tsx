import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DbEditValue } from '@argus/shared';
import { noteEditorBlurred, noteEditorFocused } from '../../utils/editorFocusReporting.js';

/*
 * Databases beta (Plan 4): the inline editor of one grid cell, an input laid over the cell.
 *
 * Enter commits and moves down, Tab commits and moves right, Escape cancels, a blur commits in
 * place when something was typed (and cancels otherwise, so opening a NULL cell and clicking
 * away leaves it NULL). The value is always text: an empty input is the empty string, never
 * NULL (Set to NULL is the context menu's). Keys stop here, so the grid's own keys (arrows,
 * ⌫, ⌘A) act on the text; only ⌘S goes on to the grid (after committing) so it submits.
 * Keys that end an IME composition are left to it. The focus is reported like Monaco's, so the menu accelerators that
 * collide with text editing stand aside while the input has it.
 */

export type EditMove = 'down' | 'right' | 'none';

interface CellEditorProps {
  initial: string | null;
  /** The input's accessible name, e.g. `Edit name`. */
  label: string;
  onCommit(value: DbEditValue, move: EditMove): void;
  onCancel(): void;
}

export function CellEditor({ initial, label, onCommit, onCancel }: CellEditorProps) {
  const [text, setText] = useState(initial ?? '');
  const ref = useRef<HTMLInputElement>(null);
  /** Committed, cancelled or unmounted: nothing more is reported. */
  const done = useRef(false);
  const dirty = useRef(false);
  const focused = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  // A layout cleanup runs before the input leaves the DOM, so a blur fired by its removal
  // commits nothing; an editor left focused still gives the accelerators back.
  useLayoutEffect(() => () => {
    done.current = true;
    if (focused.current) { focused.current = false; noteEditorBlurred(); }
  }, []);

  const finish = (fn: () => void) => {
    if (done.current) return;
    done.current = true;
    fn();
  };

  return (
    <input
      ref={ref}
      className="argus-db-cell-editor"
      aria-label={label}
      value={text}
      spellCheck={false}
      onChange={(e) => { dirty.current = true; setText(e.target.value); }}
      onFocus={() => { if (!focused.current) { focused.current = true; noteEditorFocused(); } }}
      onBlur={() => {
        if (focused.current) { focused.current = false; noteEditorBlurred(); }
        finish(() => (dirty.current ? onCommit(text, 'none') : onCancel()));
      }}
      onKeyDown={(e) => {
        // ⌘S commits, then reaches the grid, which submits (store updates are synchronous).
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
          e.preventDefault();
          finish(() => onCommit(text, 'none'));
          return;
        }
        e.stopPropagation();
        // A key that ends an IME composition belongs to the composition.
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); finish(() => onCommit(text, 'down')); }
        else if (e.key === 'Tab') { e.preventDefault(); finish(() => onCommit(text, e.shiftKey ? 'none' : 'right')); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(onCancel); }
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    />
  );
}
