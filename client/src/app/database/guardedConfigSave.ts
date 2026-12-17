import type { AppConfig } from '@argus/shared';

/**
 * Databases beta (Plan 4): a config save that turns the beta off asks first while grid changes
 * are pending (`confirmDiscardAll`). Cancel aborts the whole save, Reset all included, and
 * resolves null: nothing was written. Any other save goes straight through.
 */
export function guardedConfigSave(
  save: (patch: Partial<AppConfig>) => Promise<AppConfig>,
  confirmDiscardAll: () => Promise<boolean>,
): (patch: Partial<AppConfig>) => Promise<AppConfig | null> {
  return async (patch) => {
    if (patch.betaDatabase === false && !(await confirmDiscardAll())) return null;
    return save(patch);
  };
}
