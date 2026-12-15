import { describe, it, expect, vi } from 'vitest';
import type { AppConfig } from '@argus/shared';
import { guardedConfigSave } from './guardedConfigSave.js';

const saved = { betaDatabase: false } as AppConfig;

describe('guardedConfigSave', () => {
  it('saves anything that keeps the beta on without asking', async () => {
    const save = vi.fn(async () => saved);
    const ask = vi.fn(async () => false);
    expect(await guardedConfigSave(save, ask)({ showStatusBar: false })).toBe(saved);
    expect(await guardedConfigSave(save, ask)({ betaDatabase: true })).toBe(saved);
    expect(ask).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('turning the beta off asks; Discard saves the whole patch', async () => {
    const save = vi.fn(async () => saved);
    const patch = { betaDatabase: false, showStatusBar: true } as Partial<AppConfig>;
    expect(await guardedConfigSave(save, async () => true)(patch)).toBe(saved);
    expect(save).toHaveBeenCalledWith(patch);
  });

  it('Cancel aborts the whole save, Reset all included: nothing is written', async () => {
    const save = vi.fn(async () => saved);
    const resetAll = { betaDatabase: false, showStatusBar: true, inspectorWidth: 300 } as Partial<AppConfig>;
    expect(await guardedConfigSave(save, async () => false)(resetAll)).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});
