/**
 * The window's title. Electron mirrors it into the macOS window title, which is
 * what Mission Control, the Window menu and the Dock's window list show — so with
 * several windows open, each carries its own label ("Argus — Window 2") and the
 * user can tell them apart. With one window there is nothing to tell apart.
 */
export function windowTitle(opts: { waiting: number; windowCount: number; label?: string }): string {
  const base = opts.windowCount > 1 && opts.label ? `Argus — ${opts.label}` : 'Argus';
  return opts.waiting > 0 ? `(${opts.waiting}) ${base}` : base;
}
