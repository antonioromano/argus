import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';

export interface QuitAskerDeps {
  /** Shows the dialog; `parentless` asks for a free-standing one (no sheet). */
  show: (opts: MessageBoxOptions, parentless: boolean) => Promise<MessageBoxReturnValue>;
  /** Is a window-close reminder sheet up? A quit sheet would queue behind it, maybe on a window about to hide. */
  closeReminderUp: () => boolean;
  /** Cancel: back to a normal running app (Quit & Stop All disarmed, not quitting). */
  resetQuit: () => void;
}

export interface QuitAsker {
  /** A quit dialog is up: another ⌘Q meanwhile asks nothing more. */
  readonly asking: boolean;
  /**
   * One quit dialog. `go` false on Cancel (response 0), after `resetQuit`; a dialog that fails
   * lets quit go on. `asking` is cleared on every path.
   */
  ask: (opts: MessageBoxOptions) => Promise<{ go: boolean; checkboxChecked: boolean }>;
}

export function createQuitAsker(deps: QuitAskerDeps): QuitAsker {
  let asking = false;
  return {
    get asking() { return asking; },
    async ask(opts) {
      asking = true;
      try {
        const r = await deps.show(opts, deps.closeReminderUp());
        if (r.response === 0) {
          deps.resetQuit();
          return { go: false, checkboxChecked: false };
        }
        return { go: true, checkboxChecked: r.checkboxChecked };
      } catch (err) {
        console.error(err);
        return { go: true, checkboxChecked: false };
      } finally {
        asking = false;
      }
    },
  };
}
