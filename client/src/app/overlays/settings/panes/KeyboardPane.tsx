import { useContext, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Section, SettingRow, Icon, Row, Text, Tooltip } from '../../../../components/primitives/index.js';
import { SHORTCUTS, CATEGORY_ORDER, hiddenShortcuts, type ShortcutActionId } from '../../../../keyboard/registry.js';
import { resolveShortcuts, findConflicts } from '../../../../keyboard/useShortcuts.js';
import { eventToCombo, formatCombo, isLoneModifier } from '../../../../keyboard/combo.js';
import type { PaneProps } from '../types.js';
import { SettingTargetContext } from '../settingTarget.js';

/** Shortcuts only. "Confirm before closing a shell" used to head this pane — a
 *  behaviour pref that happened to mention ⌘W; it now lives with the other two
 *  confirmations in Behavior → General. */
export function KeyboardPane({ config, onSave }: PaneProps) {
  const overrides = useMemo(() => config.keyboardShortcuts ?? {}, [config.keyboardShortcuts]);
  const resolved = resolveShortcuts(overrides);
  // A beta's shortcut shows only while that beta is on.
  const hidden = hiddenShortcuts(config);
  const conflicts = findConflicts(resolved, hidden);
  const [recording, setRecording] = useState<ShortcutActionId | null>(null);
  const target = useContext(SettingTargetContext);

  // While recording, the next real keystroke becomes the binding. Capture phase so
  // we intercept before the global shortcut handler acts on (and consumes) the combo.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { setRecording(null); return; }
      if (isLoneModifier(e)) return; // still waiting for a non-modifier key
      onSave({ keyboardShortcuts: { ...overrides, [recording]: eventToCombo(e) } });
      setRecording(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, overrides, onSave]);

  const resetOne = (id: ShortcutActionId) => {
    const next = { ...overrides };
    delete next[id];
    void onSave({ keyboardShortcuts: next });
  };

  const comboPill = (danger = false): React.CSSProperties => ({
    minWidth: 56,
    textAlign: 'center',
    padding: 'var(--s-1) var(--s-2)',
    border: `1px solid ${danger ? 'var(--danger)' : 'var(--line-2)'}`,
    background: 'var(--bg-2)',
    borderRadius: 'var(--r-1)',
    fontSize: 'var(--t-sm)',
    fontFamily: 'var(--font-mono)',
    color: danger ? 'var(--danger)' : 'var(--fg-0)',
  });

  const actionBtn: React.CSSProperties = {
    all: 'unset',
    cursor: 'pointer',
    padding: 'var(--s-1) var(--s-3)',
    border: '1px solid var(--line-2)',
    borderRadius: 'var(--r-1)',
    fontSize: 'var(--t-sm)',
    color: 'var(--fg-1)',
    boxSizing: 'border-box',
  };

  return (
    <>
      {CATEGORY_ORDER.map((category) => {
        const actions = SHORTCUTS.filter((s) => s.category === category && !hidden.has(s.id));
        if (actions.length === 0) return null;
        return (
          <Section key={category} title={category}>
            {actions.map((a) => {
              const isRecording = recording === a.id;
              const conflict = conflicts.has(a.id);
              const overridden = !a.fixed && a.id in overrides;
              return (
                // Label and hint stay in the keyboard registry (the catalog
                // generates `shortcut:<id>` from it), so they are read from `a`.
                <SettingRow
                  key={a.id}
                  label={a.label}
                  hint={a.note}
                  anchorId={`shortcut:${a.id}`}
                  className={target === `shortcut:${a.id}` ? 'is-target' : undefined}
                >
                  <Row gap={2}>
                    {conflict && (
                      <Row as="span" align="stretch" title="This combo is bound to more than one action" style={{ color: 'var(--danger)' }}>
                        <Icon icon={AlertTriangle} size="md" />
                      </Row>
                    )}
                    <span style={comboPill(conflict)}>
                      {isRecording ? 'Press keys…' : formatCombo(resolved[a.id])}
                    </span>
                    {a.fixed ? (
                      <Text size="caption" tone="faint" style={{ minWidth: 70 }}>Not editable</Text>
                    ) : (
                      <>
                        <button
                          style={{ ...actionBtn, ...(isRecording ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : {}) }}
                          onClick={() => setRecording(isRecording ? null : a.id)}
                        >
                          {isRecording ? 'Cancel' : 'Record'}
                        </button>
                        <Tooltip content="Reset to default">
                          <button
                            aria-label="Reset to default"
                            style={{ ...actionBtn, opacity: overridden ? 1 : 0.35, cursor: overridden ? 'pointer' : 'default', display: 'flex', alignItems: 'center', gap: 'var(--s-1)' }}
                            disabled={!overridden}
                            onClick={() => overridden && resetOne(a.id)}
                          >
                            <Icon icon={RotateCcw} size="md" />
                          </button>
                        </Tooltip>
                      </>
                    )}
                  </Row>
                </SettingRow>
              );
            })}
          </Section>
        );
      })}
    </>
  );
}
