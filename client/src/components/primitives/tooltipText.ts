/**
 * The hover text a <Tooltip> gives an element, as assistive tech reads it
 * (aria-description: label, then the detail line). For tests and for
 * anything that used to read a native `title`. Null when the element has no
 * tooltip, or its tooltip only repeats the aria-label.
 */
export function tooltipText(el: Element | null | undefined): string | null {
  return el?.getAttribute('aria-description') ?? null;
}
