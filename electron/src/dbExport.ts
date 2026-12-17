/**
 * The Databases export save dialog. Pure, so it is unit-tested; main.ts shows the dialog and
 * hands the server a host (`setDbExportHost`). The renderer never sends or receives a path:
 * the server asks main for one, and Reveal in Finder goes by export id.
 */
import { basename, join } from 'path';
import type { OpenDialogOptions, SaveDialogOptions } from 'electron';

const FILTER_NAMES: Record<string, string> = {
  csv: 'CSV', tsv: 'TSV', json: 'JSON', jsonl: 'JSON Lines', sql: 'SQL', md: 'Markdown', xlsx: 'Excel Workbook',
};

export function dbExportDialogOptions(defaultName: string, extension: string, documentsDir: string): SaveDialogOptions {
  return {
    title: 'Export Data',
    defaultPath: join(documentsDir, basename(defaultName)),
    filters: [{ name: FILTER_NAMES[extension] ?? extension.toUpperCase(), extensions: [extension] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  };
}

/**
 * Runs dialogs one at a time: a second export waits for the first dialog to close and then
 * gets its own (sharing the in-flight answer, as the folder picker does, would hand two
 * exports the same file).
 */
export function createDialogQueue(): <T>(open: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(open: () => Promise<T>): Promise<T> => {
    const next = tail.then(open, open);
    tail = next.catch(() => {});
    return next;
  };
}

/**
 * The window the save dialog is a sheet on: the one that asked (by its id, never a path), or
 * the focused window when that one is gone or no id came; null → an app-modal dialog.
 */
export function dialogParent<W>(windowId: string | undefined, lookup: (id: string) => W | null, focused: () => W | null): W | null {
  return (windowId ? lookup(windowId) : null) ?? focused();
}

/**
 * The data source sheet's private key picker: opens in ~/.ssh with dotfiles shown. Main answers
 * the chosen path only; the file is never read here.
 */
export function sshKeyDialogOptions(homeDir: string): OpenDialogOptions {
  return {
    title: 'Choose Private Key File',
    defaultPath: join(homeDir, '.ssh'),
    properties: ['openFile', 'showHiddenFiles'],
  };
}
