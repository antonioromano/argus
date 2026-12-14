import { useCallback, useEffect, useRef, useState } from 'react';
import type { DataSourceView, DbCell, DbExportOptions, DbExportRequest, DbExportStatus, DbResultColumn } from '@argus/shared';
import { api, DbExportConfirmError } from '../../services/api.js';
import { toastError } from '../../errors/toastError.js';
import { pushToast, type ToastTone } from '../../components/primitives/Toast.js';
import { myWindowId } from '../../utils/windowId.js';
import { selectedData } from './copyCells.js';
import type { GridSelection } from './gridSelection.js';

/*
 * Databases beta: one results panel's export. `start` sends the request (the server opens the
 * save dialog as a sheet on this window, so the renderer never sees a path), then polls the
 * status every 500 ms while it runs. Done → a toast with Reveal in Finder (by export id);
 * error → toastError; cancelled, or the save dialog dismissed → nothing.
 *
 * Polling stops on unmount and while `paused` (a hidden console). A remount with the same `key`
 * (the tab's run store: a table tab unmounts when another tab is shown) picks a running export
 * up again; a closed tab drops its store, so nothing comes back for it. A prod whole export the
 * server wants confirmed comes back as `needsConfirm` for the caller to ask about.
 */

export const EXPORT_POLL_MS = 500;
const FAILED = 'Couldn’t export';

/** The exports still running, by the key of the panel that started them. */
const running = new WeakMap<object, string>();

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The done toast: rows and file, then what was cut or changed (any of which makes it a warning). */
export function exportDoneMessage(s: DbExportStatus): { text: string; tone: ToastTone } {
  const head = `Exported ${plural(s.rows, 'row', 'rows')} to ${s.fileName}`;
  const notes: string[] = [];
  const cut = s.truncatedCells ?? 0;
  if (cut > 0) notes.push(`${plural(cut, 'value was', 'values were')} written cut at 64 KB.`);
  if (s.warning) notes.push(s.warning);
  return notes.length > 0 ? { text: `${head}. ${notes.join(' ')}`, tone: 'warn' } : { text: head, tone: 'ok' };
}

function announce(s: DbExportStatus): void {
  if (s.state === 'done') {
    const { text, tone } = exportDoneMessage(s);
    pushToast(text, tone, {
      action: {
        label: 'Reveal in Finder',
        run: () => api.revealDbExport(s.id).catch((err: unknown) => { toastError(err, 'Couldn’t show the file'); }),
      },
    });
  } else if (s.state === 'error') {
    toastError(new Error(s.error ?? 'The export failed.'), FAILED);
  }
}

export interface DbExportHandle {
  active: DbExportStatus | null;
  /** A request the server wants confirmed (prod, whole result); resend it with `confirmed: true`. */
  needsConfirm: DbExportRequest | null;
  start(req: DbExportRequest): Promise<void>;
  cancel(): Promise<void>;
  dismissConfirm(): void;
}

export function useDbExport(dataSource: DataSourceView, opts: { key?: object; paused?: boolean } = {}): DbExportHandle {
  const { key, paused = false } = opts;
  const [active, setActive] = useState<DbExportStatus | null>(() => {
    const id = key ? running.get(key) : undefined;
    return id ? { id, state: 'running', rows: 0, fileName: '' } : null;
  });
  const [needsConfirm, setNeedsConfirm] = useState<DbExportRequest | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const activeId = active?.state === 'running' ? active.id : null;

  const finish = useCallback((s: DbExportStatus) => {
    if (key && running.get(key) === s.id) running.delete(key);
    setActive((cur) => (cur?.id === s.id ? null : cur));
    announce(s);
  }, [key]);

  // Polls while running and shown; one request at a time, then the next 500 ms later.
  useEffect(() => {
    if (!activeId || paused) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      timer = setTimeout(() => {
        void api.getDbExport(activeId).then((s) => {
          if (stopped) return;
          if (s.state === 'running') { setActive(s); poll(); } else finish(s);
        }, (err: unknown) => {
          if (stopped) return;
          if (key && running.get(key) === activeId) running.delete(key);
          setActive(null);
          toastError(err, FAILED);
        });
      }, EXPORT_POLL_MS);
    };
    poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [activeId, paused, finish, key]);

  const start = useCallback(async (req: DbExportRequest) => {
    setNeedsConfirm(null);
    let s;
    try {
      s = await api.startDbExport(dataSource.id, { ...req, windowId: myWindowId });
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof DbExportConfirmError) setNeedsConfirm(req);
      else toastError(err, FAILED);
      return;
    }
    if ('canceled' in s) return;
    if (s.state === 'running') {
      if (key) running.set(key, s.id);
      if (mounted.current) setActive(s);
    } else {
      announce(s);
    }
  }, [dataSource.id, key]);

  const cancel = useCallback(async () => {
    if (!activeId) return;
    if (key && running.get(key) === activeId) running.delete(key);
    setActive(null);
    try {
      await api.cancelDbExport(activeId);
    } catch (err) {
      toastError(err, 'Couldn’t cancel the export');
    }
  }, [activeId, key]);

  const dismissConfirm = useCallback(() => setNeedsConfirm(null), []);

  return { active, needsConfirm, start, cancel, dismissConfirm };
}

/** What the Export sheet hands back: the rows to take and how to write them. */
export interface ExportChoice {
  scope: 'selection' | 'loaded' | 'whole';
  options: DbExportOptions;
}

export interface ExportContext {
  name: string;
  /** The result's columns and loaded rows (unsorted), and the grid's sort (`order[view]` = data row). */
  columns: DbResultColumn[];
  rows: DbCell[][];
  order: readonly number[] | null;
  selection: GridSelection | null;
  /** Where the server finds the statement again for a whole export. */
  source: { tabId: string; runId: string; index: number };
}

/** Only the fields the server takes (it refuses unknown keys). */
const pickColumn = (c: DbResultColumn): DbResultColumn => ({
  name: c.name, type: c.type, schema: c.schema, table: c.table, tableAlias: c.tableAlias,
  orgName: c.orgName, primaryKey: c.primaryKey, numeric: c.numeric,
});

/**
 * The export request for a choice. Selection: its block of loaded rows (G14) in view order;
 * loaded rows: all of them in view order; whole result: the statement run again on the server.
 */
export function buildExportRequest(choice: ExportChoice, ctx: ExportContext): DbExportRequest {
  const base = { name: ctx.name, options: choice.options };
  if (choice.scope === 'whole') return { ...base, scope: 'whole', source: { ...ctx.source } };
  const all: GridSelection = { kind: 'all' };
  const sel = choice.scope === 'selection' && ctx.selection ? ctx.selection : all;
  const { rows, cols } = selectedData(sel, ctx.order, ctx.rows.length, ctx.columns.length);
  return {
    ...base,
    scope: 'rows',
    columns: cols.map((c) => pickColumn(ctx.columns[c]!)),
    rows: rows.map((d) => cols.map((c) => ctx.rows[d]![c] ?? null)),
  };
}

/** A file name to suggest: the table when every column comes from the same one, else "result". */
export function exportName(columns: readonly DbResultColumn[]): string {
  const table = columns[0]?.table ?? '';
  return table !== '' && columns.every((c) => c.table === table) ? table : 'result';
}
