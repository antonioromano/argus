import { useEffect, useRef } from 'react';
import { Check } from 'lucide-react';
import { SuppressWhileMounted } from '../../hooks/useOverlaySuppression.js';
import { Icon } from './Icon.js';

interface AlertSheetProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  confirmDestructive?: boolean;
  /** Disables actions and shows the confirm button as busy (for async confirms). */
  confirmLoading?: boolean;
  /** Focus starts on Cancel instead of the confirm button: the safe answer for a question about losing work. */
  focusCancel?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  altAction?: { label: string; onClick: () => void };
  /** Like confirmLoading, but the alt action is the one in flight: it shows as busy, the confirm button keeps its label. */
  altLoading?: boolean;
  /** Optional "don't ask again" checkbox shown above the action row. */
  rememberChoice?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
  /** Nothing to choose, only to read: one OK button that answers `onCancel` (no confirm, no alt action). */
  acknowledgeOnly?: boolean;
}

export function AlertSheet({
  isOpen,
  title,
  message,
  confirmLabel,
  confirmDestructive = false,
  confirmLoading = false,
  focusCancel = false,
  onConfirm,
  onCancel,
  altAction,
  altLoading = false,
  rememberChoice,
  acknowledgeOnly = false,
}: AlertSheetProps) {
  // Either action in flight: every button waits.
  const busy = confirmLoading || altLoading;
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isOpen) {
      const id = requestAnimationFrame(() => (focusCancel || acknowledgeOnly ? cancelRef : confirmRef).current?.focus());
      return () => cancelAnimationFrame(id);
    }
  }, [isOpen, focusCancel, acknowledgeOnly]);

  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onCancel(); return; }
      if (e.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled])'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || !panel.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  // AlertSheet is always mounted (callers toggle isOpen rather than
  // conditionally rendering it), so a top-level useOverlaySuppression call
  // would suppress forever from first mount. SuppressWhileMounted below is
  // only rendered while isOpen, giving it the correct mount/unmount lifetime.

  const confirmBg = confirmDestructive ? 'var(--danger)' : 'var(--accent)';
  const confirmFg = confirmDestructive ? 'var(--fg-on-danger)' : 'var(--fg-on-accent)';

  // Labels stay on one line (L2): a button never shrinks below its label.
  const ghostBtn: React.CSSProperties = {
    flex: 1,
    minWidth: 'max-content',
    whiteSpace: 'nowrap',
    padding: '0 var(--s-3)',
    height: 32,
    border: '1px solid var(--line-3)',
    background: 'transparent',
    color: 'var(--fg-1)',
    borderRadius: 'var(--r-2)',
    fontSize: 'var(--t-sm)',
    fontFamily: 'var(--font-sans)',
    cursor: 'pointer',
  };

  return (
    <div
      onClick={onCancel}
      className="glass-overlay"
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 'var(--z-overlay)',
      }}
    >
      <SuppressWhileMounted target="all" />
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="material-float"
        style={{
          // Three actions (an alt action) need more room than two.
          width: altAction && !acknowledgeOnly ? 440 : 320,
          background: 'var(--material-sheet)',
          border: '1px solid var(--line-2)',
          borderRadius: 'var(--r-4)',
          boxShadow: 'var(--shadow-sheet)',
          padding: 'var(--s-5) var(--s-5) var(--s-4)',
          animation: 'argus-fade-in var(--dur-base) var(--ease) both',
        }}
      >
        <p
          style={{
            margin: '0 0 var(--s-1-5)',
            fontSize: 'var(--t-md)',
            fontWeight: 600,
            fontFamily: 'var(--font-sans)',
            color: 'var(--fg-0)',
            lineHeight: 1.3,
          }}
        >
          {title}
        </p>
        <p
          style={{
            margin: '0 0 var(--s-5)',
            fontSize: 'var(--t-sm)',
            fontFamily: 'var(--font-sans)',
            color: 'var(--fg-1)',
            lineHeight: 1.5,
            // A message may list items one per line (the database prod confirmation).
            whiteSpace: 'pre-line',
            overflowWrap: 'anywhere',
          }}
        >
          {message}
        </p>
        {rememberChoice && (
          <button
            type="button"
            onClick={() => rememberChoice.onChange(!rememberChoice.checked)}
            disabled={busy}
            aria-checked={rememberChoice.checked}
            role="checkbox"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--s-2)',
              margin: '0 0 var(--s-4)',
              padding: 0,
              border: 'none',
              background: 'transparent',
              color: 'var(--fg-1)',
              fontSize: 'var(--t-sm)',
              fontFamily: 'var(--font-sans)',
              cursor: busy ? 'default' : 'pointer',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 16,
                height: 16,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 'var(--r-1)',
                border: `1px solid ${rememberChoice.checked ? 'var(--accent)' : 'var(--line-3)'}`,
                background: rememberChoice.checked ? 'var(--accent)' : 'var(--bg-2)',
                color: rememberChoice.checked ? 'var(--bg-0)' : 'transparent',
              }}
            >
              {rememberChoice.checked && <Icon icon={Check} size="sm" strokeWidth={2} />}
            </span>
            {rememberChoice.label}
          </button>
        )}
        <div style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'center' }}>
          <button ref={cancelRef} onClick={onCancel} disabled={busy} style={{ ...ghostBtn, opacity: busy ? 0.5 : 1 }}>{acknowledgeOnly ? 'OK' : 'Cancel'}</button>
          {altAction && !acknowledgeOnly && (
            <button onClick={() => { altAction.onClick(); onCancel(); }} disabled={busy} aria-busy={altLoading || undefined} style={ghostBtn}>
              {altLoading ? 'Working…' : altAction.label}
            </button>
          )}
          {confirmDestructive && !acknowledgeOnly && <div style={{ width: 'var(--s-3)' }} aria-hidden="true" />}
          {!acknowledgeOnly && <button
            ref={confirmRef}
            onClick={onConfirm}
            disabled={busy}
            aria-busy={confirmLoading}
            style={{
              flex: 1,
              minWidth: 'max-content',
              whiteSpace: 'nowrap',
              padding: '0 var(--s-3)',
              height: 32,
              border: 'none',
              background: confirmBg,
              color: confirmFg,
              borderRadius: 'var(--r-2)',
              fontSize: 'var(--t-sm)',
              fontWeight: 600,
              fontFamily: 'var(--font-sans)',
              cursor: busy ? 'default' : 'pointer',
              opacity: busy ? 0.7 : 1,
            }}
          >
            {confirmLoading ? 'Working…' : confirmLabel}
          </button>}
        </div>
      </div>
    </div>
  );
}
