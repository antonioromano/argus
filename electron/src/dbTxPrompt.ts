import type { MessageBoxOptions } from 'electron';

const MAIN_WINDOW_ID = 'main'; // mirror of @argus/shared MAIN_WINDOW_ID (electron avoids the runtime dep)
const MAX_NAMES = 10;

/** A console transaction still open (server `getOpenDbTransactions`); `windowId` null when unowned or its window is gone. */
export interface OpenDbTx {
  dataSourceName: string;
  windowId: string | null;
}

const count = (n: number) => `${n} open transaction${n === 1 ? '' : 's'}`;

function nameList(open: OpenDbTx[]): string {
  const names = open.slice(0, MAX_NAMES).map((o) => `• ${o.dataSourceName}`).join('\n');
  return open.length > MAX_NAMES ? `${names}\n…and ${open.length - MAX_NAMES} more` : names;
}

/** Quit with open transactions: quitting closes their sessions, so MySQL rolls them back. Null when none. */
export function quitTxPrompt(open: OpenDbTx[]): MessageBoxOptions | null {
  if (open.length === 0) return null;
  return {
    type: 'warning',
    message: `Quit with ${count(open.length)}?`,
    detail: `Quitting closes their connections, so MySQL rolls them back:\n\n${nameList(open)}\n\nCancel to commit them first.`,
    buttons: ['Cancel', 'Roll Back and Quit'],
    defaultId: 0,
    cancelId: 0,
  };
}

/**
 * The transactions of consoles `windowId` owns (unowned count for 'main'); null when none.
 * Only a reminder: closing a window ends no transaction.
 */
export function windowCloseTxPrompt(open: OpenDbTx[], windowId: string): MessageBoxOptions | null {
  const mine = open.filter((o) => o.windowId === windowId || (o.windowId === null && windowId === MAIN_WINDOW_ID));
  if (mine.length === 0) return null;
  return {
    type: 'warning',
    message: `Close this window with ${count(mine.length)}?`,
    detail: `They stay open, holding their locks, until you commit or roll them back from their console:\n\n${nameList(mine)}`,
    buttons: ['Cancel', 'Close Window'],
    defaultId: 0,
    cancelId: 0,
  };
}
