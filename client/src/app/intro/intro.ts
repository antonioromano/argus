import type { AppConfig, DiscoveryState } from '@argus/shared';
import type { IntroResult } from './IntroSheet.js';

/**
 * The one-time intro shown after an update (What's new) or on a first launch
 * (Welcome). `config.introSeen` holds the id of the last intro the user
 * finished or skipped; bump CURRENT_INTRO_ID in a release that has something
 * new to show and every existing user sees it once. An id rather than the app
 * version, so a patch release doesn't re-show the same content.
 */
export const CURRENT_INTRO_ID = 'release-0.38';

export type IntroFlow = 'whatsNew' | 'welcome';

/**
 * Which intro to open on launch, if any. Held back until both the config and
 * the running version are known, so nothing is stamped on a half-loaded boot.
 *
 * A brand-new user is one who has never answered any one-time prompt: both
 * `introSeen` and the older `quickActionPromptedAt` are empty. Everyone who ran
 * a previous release has the latter stamped, so they get What's new instead.
 */
export function introToShow(
  config: Pick<AppConfig, 'introSeen' | 'quickActionPromptedAt'> | null | undefined,
  version: string | null | undefined,
): IntroFlow | null {
  if (!config || !version) return null;
  if (config.introSeen === CURRENT_INTRO_ID) return null;
  if (!config.introSeen && !config.quickActionPromptedAt) return 'welcome';
  return 'whatsNew';
}

/**
 * The single config save made when the intro closes: the intro is stamped as
 * seen, plus whatever the user chose on its steps.
 *
 * The first time this intro closes (`introSeen` was another id) it also turns
 * the Database view on: Databases left beta-off-by-default in 0.38, and every
 * existing config file still holds the old `betaDatabase: false`, so a new
 * default alone would never reach an upgrading user. Reopening it from Help
 * changes nothing, so a user who turned Databases off again keeps it off.
 */
export function introConfigPatch(
  result: IntroResult,
  quickActionPromptedAt: string | undefined,
  version: string,
  introSeen?: string,
): Partial<AppConfig> {
  return {
    introSeen: CURRENT_INTRO_ID,
    // Welcome replaces the older quick-action prompt for new users.
    ...(quickActionPromptedAt ? {} : { quickActionPromptedAt: version }),
    ...(result.defaults
      ? { defaultRunMode: result.defaults.runMode, defaultTerminalEngine: result.defaults.terminalEngine }
      : {}),
    ...(introSeen !== CURRENT_INTRO_ID ? { betaDatabase: true } : {}),
    // What's new: "Let Claude sessions use Argus (MCP server)".
    ...(result.mcpServerEnabled ? { mcpServerEnabled: true } : {}),
  };
}

/**
 * The Welcome intro also starts the getting-started checklist — only for a
 * brand-new user, so What's new (an upgrade) never offers it. Applied through
 * the discovery writer, not the intro patch, so it can't race tip bookkeeping.
 * Null = nothing to change.
 */
export function introDiscoveryPatch(flow: IntroFlow, d: DiscoveryState, now: number): DiscoveryState | null {
  if (flow !== 'welcome' || d.checklistStartedAt > 0) return null;
  return { ...d, checklistStartedAt: now };
}
