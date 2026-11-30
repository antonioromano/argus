import { act } from 'react';

/**
 * Drive a <Select> from tests the way a user does: open the field, press an
 * option. (A native <select> took `.value = …` + a change event; this one is
 * a button and a portalled listbox.)
 */
function listOf(trigger: Element): HTMLElement | null {
  const id = trigger.getAttribute('aria-controls');
  return id ? trigger.ownerDocument.getElementById(id) : null;
}

function open(trigger: Element): HTMLElement {
  if (trigger.getAttribute('aria-expanded') !== 'true') act(() => { (trigger as HTMLElement).click(); });
  const list = listOf(trigger);
  if (!list) throw new Error('Select did not open');
  return list;
}

/** The option values, in order. Leaves the list closed. */
export function selectOptionValues(trigger: Element): string[] {
  const values = [...open(trigger).querySelectorAll('[role="option"]')].map((o) => o.getAttribute('data-value') ?? '');
  act(() => { (trigger as HTMLElement).click(); });
  return values;
}

/** Open the field and pick the option with this value. */
export function chooseOption(trigger: Element, value: string): void {
  const opt = [...open(trigger).querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.getAttribute('data-value') === value);
  if (!opt) throw new Error(`No option ${value}`);
  act(() => { opt.click(); });
}
