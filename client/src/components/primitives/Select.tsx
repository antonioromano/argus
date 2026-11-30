import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as RKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { useOverlaySuppression } from '../../hooks/useOverlaySuppression.js';
import { Icon } from './Icon.js';

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  /** Muted second line in the list (not on the closed field). */
  hint?: string;
  disabled?: boolean;
}

interface SelectProps<V extends string> {
  value: V;
  options: readonly SelectOption<V>[];
  onChange: (value: V) => void;
  /** Accessible name; pass it unless a <label> already names the field. */
  'aria-label'?: string;
  disabled?: boolean;
  /** md: form fields (32px). sm: toolbars and dense rows. */
  size?: 'md' | 'sm';
  /** accent: a tinted chip (e.g. a target branch) instead of a form field. */
  variant?: 'field' | 'accent';
  /** Render the value and options in the mono face (branches, paths). */
  mono?: boolean;
  /** Shown when `value` matches no option. */
  placeholder?: string;
  style?: CSSProperties;
  'data-testid'?: string;
}

const GAP = 4;
const PAD = 8;

/**
 * The app's dropdown: a field that opens the app menu surface (not the OS
 * popup a native <select> draws). ✓ marks the current value. Keyboard: ↑/↓,
 * Home/End, type-to-jump, ↵/Space to pick, Esc to close; ↑/↓/↵/Space on the
 * closed field opens it. Opens below and flips above near the window edge.
 */
export function Select<V extends string>({
  value,
  options,
  onChange,
  'aria-label': ariaLabel,
  disabled = false,
  size = 'md',
  variant = 'field',
  mono = false,
  placeholder,
  style,
  'data-testid': testId,
}: SelectProps<V>) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const current = options.find((o) => o.value === value);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  const openList = () => {
    if (disabled || options.length === 0) return;
    const i = options.findIndex((o) => o.value === value);
    setActive(i >= 0 ? i : options.findIndex((o) => !o.disabled));
    setOpen(true);
  };

  const pick = (i: number) => {
    const o = options[i];
    if (!o || o.disabled) return;
    if (o.value !== value) onChange(o.value);
    close(true);
  };

  const step = (from: number, dir: 1 | -1) => {
    for (let n = 1; n <= options.length; n++) {
      const i = (from + dir * n + options.length) % options.length;
      if (!options[i].disabled) return i;
    }
    return from;
  };

  // Type-to-jump: letters typed within 600ms build a prefix.
  const typed = useRef({ text: '', at: 0 });
  const jumpTo = (ch: string) => {
    const now = Date.now();
    typed.current = { text: (now - typed.current.at < 600 ? typed.current.text : '') + ch.toLowerCase(), at: now };
    const i = options.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(typed.current.text));
    return i;
  };

  const onKeyDown = (e: RKeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); openList(); }
      else if (e.key.length === 1 && /\S/.test(e.key)) {
        const i = jumpTo(e.key);
        if (i >= 0 && options[i].value !== value) onChange(options[i].value);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); setActive((a) => step(a, 1)); break;
      case 'ArrowUp': e.preventDefault(); setActive((a) => step(a, -1)); break;
      case 'Home': e.preventDefault(); setActive(step(-1, 1)); break;
      case 'End': e.preventDefault(); setActive(step(options.length, -1)); break;
      case 'Enter': case ' ': e.preventDefault(); pick(active); break;
      case 'Escape': e.preventDefault(); e.stopPropagation(); close(true); break;
      case 'Tab': close(false); break;
      default:
        if (e.key.length === 1 && /\S/.test(e.key)) { const i = jumpTo(e.key); if (i >= 0) setActive(i); }
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="argus-select"
        data-size={size}
        data-variant={variant}
        data-mono={mono || undefined}
        data-testid={testId}
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        disabled={disabled}
        style={style}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={onKeyDown}
        onBlur={(e) => { if ((e.relatedTarget as Element | null)?.closest?.('[role="listbox"]')?.id !== listId) close(false); }}
      >
        <span className="argus-select-value" data-placeholder={current ? undefined : ''}>{current?.label ?? placeholder ?? ''}</span>
        <Icon icon={ChevronDown} size="sm" className="argus-select-chev" />
      </button>
      {open && (
        <SelectList
          id={listId}
          anchor={triggerRef}
          options={options}
          value={value}
          active={active}
          mono={mono}
          onHover={setActive}
          onPick={pick}
          onDismiss={() => close(false)}
        />
      )}
    </>
  );
}

interface ListProps<V extends string> {
  id: string;
  anchor: React.RefObject<HTMLButtonElement | null>;
  options: readonly SelectOption<V>[];
  value: V;
  active: number;
  mono: boolean;
  onHover: (i: number) => void;
  onPick: (i: number) => void;
  onDismiss: () => void;
}

function SelectList<V extends string>({ id, anchor, options, value, active, mono, onHover, onPick, onDismiss }: ListProps<V>) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number } | null>(null);

  useOverlaySuppression(() => ref.current?.getBoundingClientRect() ?? null);

  // Below the field, or above it when the window has no room underneath.
  useLayoutEffect(() => {
    const a = anchor.current?.getBoundingClientRect();
    const el = ref.current;
    if (!a || !el) return;
    const h = el.offsetHeight;
    const w = Math.max(el.offsetWidth, a.width);
    const below = a.bottom + GAP + h <= window.innerHeight - PAD || a.top - GAP - h < PAD;
    setPos({
      left: Math.max(PAD, Math.min(a.left, window.innerWidth - w - PAD)),
      top: below ? a.bottom + GAP : a.top - GAP - h,
      minWidth: a.width,
    });
  }, [anchor, options.length]);

  // Keep the keyboard row in view.
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.current?.contains(t)) onDismiss();
    };
    // The list is fixed-position: a scroll of anything but the list itself
    // would leave it floating away from its field.
    const onScroll = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onDismiss(); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('blur', onDismiss);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('blur', onDismiss);
    };
  }, [anchor, onDismiss]);

  return createPortal(
    <div
      ref={ref}
      id={id}
      role="listbox"
      className="ds-float argus-select-menu"
      data-mono={mono || undefined}
      style={pos ? { left: pos.left, top: pos.top, minWidth: pos.minWidth } : { visibility: 'hidden' }}
      // Keep focus on the field: a press in the list must not blur it.
      onMouseDown={(e) => e.preventDefault()}
    >
      {options.map((o, i) => (
        <div
          key={o.value}
          id={`${id}-${i}`}
          data-index={i}
          data-value={o.value}
          role="option"
          aria-selected={o.value === value}
          aria-disabled={o.disabled || undefined}
          data-active={i === active || undefined}
          className="argus-select-opt"
          onMouseEnter={() => !o.disabled && onHover(i)}
          onClick={() => onPick(i)}
        >
          <span className="argus-select-check">{o.value === value && <Icon icon={Check} size="sm" />}</span>
          <span className="argus-select-text">
            <span className="argus-select-label">{o.label}</span>
            {o.hint && <span className="argus-select-hint">{o.hint}</span>}
          </span>
        </div>
      ))}
    </div>,
    document.body,
  );
}
