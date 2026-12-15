/**
 * File → Review Pending Launch moves focus into the pending-launch stack. The
 * stack (LaunchCardStack, one per window) registers its element here; the menu
 * handler map calls focusPendingLaunch. Kept out of the component file so it
 * stays a components-only module (fast refresh).
 */
let mountedStack: HTMLElement | null = null;

/** Register the mounted stack element; returns the matching unregister. */
export function registerLaunchStack(el: HTMLElement | null): () => void {
  mountedStack = el;
  return () => { if (mountedStack === el) mountedStack = null; };
}

// Launch cards and agent DB write cards (both live in the stack); the first match in DOM order.
const PENDING = '[data-testid="launch-prompt"], [data-testid="launch-card"] button, [data-testid="dbwrite-card"] button';

/** Focus the first pending card's first control (a DB write or a launch), if a stack is showing one. */
export function focusPendingLaunch(): void {
  mountedStack?.querySelector<HTMLElement>(PENDING)?.focus();
}

/** Whether a stack is showing a launch or DB write to review (gates the palette's row). */
export function hasPendingLaunch(): boolean {
  return !!mountedStack?.querySelector(PENDING);
}
