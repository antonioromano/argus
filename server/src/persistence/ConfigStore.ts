import { readFile } from 'fs/promises';
import type { AppConfig } from '@argus/shared';
import { atomicWrite } from '../utils/atomicWrite.js';
import { isTileQuickActionList, legacyQuickActions } from '../constants/tileActions.js';

/**
 * The shipped defaults a partial config file is merged over.
 *
 * Deliberately a literal here rather than an import of shared's DEFAULT_CONFIG,
 * even though the two must agree (ConfigStore.defaults.test.ts pins them): every
 * other server import from `@argus/shared` is `import type`, so nothing in the
 * running server ever loads shared/src/types.ts. Importing a *value* from it
 * would make Electron's Node parse a TypeScript file at boot — which works only
 * because current Node strips types by default, and is not something app
 * startup should depend on. The renderer gets the shared copy through Vite,
 * where it is compiled like any other source file.
 */
export const DEFAULT_CONFIG: AppConfig = {
  defaultAgent: 'claude',
  customAgents: [],
  agentFlags: {},
  notificationsEnabled: false,
  notifyOnWaiting: true,
  notifyOnDone: false,
  notifyOnPrChecks: true,
  notificationSound: false,
  showClock: false,
  clockShowSeconds: false,
  showStatusBar: true,
  restoreLayoutOnLaunch: true,
  othersFolderName: 'Others',
  preventSleepWhileRunning: false,
  confirmCloseShell: true,
  exitSessionsOnQuit: false,
  confirmExitOnQuit: true,
  keyboardShortcuts: {},
  uiFontSize: 14,
  codeFontSize: 13,
  mosaicWaitingStyle: 'breathing',
  mosaicOrientation: 'horizontal',
  density: 'default',
  debugToolsEnabled: false,
  ptyBackend: 'auto',
  tileQuickActions: ['diff'],
  showTerminalBadge: true,
  tileRunningIndicator: 'hairline',
  quickActionPromptedAt: '',
  introSeen: '',
  defaultTerminalEngine: 'web',
  defaultRunMode: 'persistent',
  confirmQuitDirectSessions: true,
  launchFolderRoots: ['~/development'],
  showUsageMeter: true,
  usageMeterParts: [{ id: 'ctx', on: true }, { id: 'plan', on: true }, { id: 'tok', on: false }, { id: 'model', on: false }],
  usageWarnContext: { amber: 70, red: 90 },
  usageWarnPlan: { amber: 80, red: 95 },
  showPrStatus: true,
  inspectorSide: 'left',
  inspectorVisible: true,
  inspectorWidth: 300,
  inspectorCollapsed: [],
  autoApprovalEnabled: false,
  mcpServerEnabled: false,
  claudeRenderer: 'fullscreen',
  defaultSessionView: 'terminal',
  betaActivityTimeline: false,
  betaWorktreeLifecycle: false,
  betaSessionTemplates: false,
  betaHandoff: false,
  betaSessionChains: false,
  betaDatabase: false,
  showTips: true,
  discovery: { tipsSeen: [], tipLastShownAt: 0, notifAskedAt: 0, used: [], checklistStartedAt: 0, checklistDone: [], checklistDismissed: false, betaPromosHidden: [] },
};

/**
 * Carry old keys forward in a config file as read. Pre-0.37 configs pinned one
 * header action in `tileQuickAction`; it becomes the one-item (or empty, for
 * 'none') `tileQuickActions` list, unless the file already has a valid list.
 */
export function migrateConfigFile(file: Record<string, unknown>): Partial<AppConfig> {
  const { tileQuickAction, ...rest } = file;
  if (tileQuickAction !== undefined && !isTileQuickActionList(rest.tileQuickActions)) {
    const legacy = legacyQuickActions(tileQuickAction);
    if (legacy) rest.tileQuickActions = legacy;
  }
  return rest as Partial<AppConfig>;
}

export class ConfigStore {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async save(config: AppConfig): Promise<void> {
    await atomicWrite(this.filePath, JSON.stringify(config, null, 2));
  }

  async load(): Promise<AppConfig> {
    try {
      const data = await readFile(this.filePath, 'utf-8');
      return { ...DEFAULT_CONFIG, ...migrateConfigFile(JSON.parse(data) as Record<string, unknown>) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[ConfigStore] Failed to load config:', err);
      }
      return { ...DEFAULT_CONFIG };
    }
  }
}
