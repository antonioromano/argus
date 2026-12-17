import { describe, it, expect } from 'vitest';
import { CURRENT_INTRO_ID, introConfigPatch, introDiscoveryPatch, introToShow } from './intro.js';
import { EMPTY_DISCOVERY } from '../discovery/discoveryState.js';

describe('introToShow', () => {
  it('waits until both config and version are known', () => {
    expect(introToShow(null, '0.24.0')).toBeNull();
    expect(introToShow({ introSeen: '', quickActionPromptedAt: '' }, undefined)).toBeNull();
  });

  it('welcomes a brand-new user who has answered no one-time prompt', () => {
    expect(introToShow({ introSeen: '', quickActionPromptedAt: '' }, '0.24.0')).toBe('welcome');
  });

  it('shows What’s new to an existing user who has not seen this intro', () => {
    expect(introToShow({ introSeen: '', quickActionPromptedAt: '0.22.0' }, '0.24.0')).toBe('whatsNew');
    expect(introToShow({ introSeen: 'older-intro', quickActionPromptedAt: '' }, '0.24.0')).toBe('whatsNew');
  });

  it('re-shows What’s new to a user who finished an earlier intro', () => {
    expect(CURRENT_INTRO_ID).toBe('release-0.38');
    expect(introToShow({ introSeen: 'release-0.30', quickActionPromptedAt: '0.27.0' }, '0.38.2')).toBe('whatsNew');
    expect(introToShow({ introSeen: 'chat-view', quickActionPromptedAt: '0.27.0' }, '0.38.2')).toBe('whatsNew');
  });

  it('still welcomes a brand-new user rather than showing What’s new', () => {
    expect(introToShow({ introSeen: '', quickActionPromptedAt: '' }, '0.29.0')).toBe('welcome');
  });

  it('shows nothing once the current intro has been seen', () => {
    expect(introToShow({ introSeen: CURRENT_INTRO_ID, quickActionPromptedAt: '0.22.0' }, '0.24.0')).toBeNull();
  });
});

describe('introConfigPatch', () => {
  const seen = CURRENT_INTRO_ID;

  it('stamps the intro as seen and keeps an existing quick-action stamp', () => {
    expect(introConfigPatch({}, '0.22.0', '0.38.2', seen)).toEqual({ introSeen: CURRENT_INTRO_ID });
  });

  it('stamps the quick-action prompt for a user who never had it', () => {
    expect(introConfigPatch({}, '', '0.38.2', seen)).toEqual({ introSeen: CURRENT_INTRO_ID, quickActionPromptedAt: '0.38.2' });
  });

  it('turns Databases on the first time this intro closes', () => {
    expect(introConfigPatch({}, '0.22.0', '0.38.2', 'release-0.30'))
      .toEqual({ introSeen: CURRENT_INTRO_ID, betaDatabase: true });
    expect(introConfigPatch({}, '', '0.38.2', ''))
      .toEqual({ introSeen: CURRENT_INTRO_ID, quickActionPromptedAt: '0.38.2', betaDatabase: true });
  });

  it('leaves Databases alone when the intro is reopened from Help', () => {
    expect(introConfigPatch({}, '0.22.0', '0.38.2', seen)).not.toHaveProperty('betaDatabase');
  });

  it('saves the MCP opt-in in the same patch as introSeen', () => {
    expect(introConfigPatch({ mcpServerEnabled: true }, '0.22.0', '0.38.2', seen))
      .toEqual({ introSeen: CURRENT_INTRO_ID, mcpServerEnabled: true });
  });

  it('saves the Welcome terminal defaults', () => {
    expect(introConfigPatch({ defaults: { runMode: 'direct', terminalEngine: 'web' } }, '0.22.0', '0.38.2', seen))
      .toEqual({ introSeen: CURRENT_INTRO_ID, defaultRunMode: 'direct', defaultTerminalEngine: 'web' });
  });
});

describe('introDiscoveryPatch', () => {
  it('Welcome starts the checklist and keeps the other discovery fields', () => {
    const d = { ...EMPTY_DISCOVERY, used: ['inbox'] };
    expect(introDiscoveryPatch('welcome', d, 42)).toEqual({ ...d, checklistStartedAt: 42 });
  });

  it("What's new never starts it (upgrading users)", () => {
    expect(introDiscoveryPatch('whatsNew', EMPTY_DISCOVERY, 42)).toBeNull();
  });

  it('a second Welcome does not restart it', () => {
    expect(introDiscoveryPatch('welcome', { ...EMPTY_DISCOVERY, checklistStartedAt: 7 }, 42)).toBeNull();
  });
});
