import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppWindow, Check, Play, Square, SquareTerminal, Undo2 } from 'lucide-react';
import type { DataSourceView, DbRunAck, DbTab, DbTxAck } from '@argus/shared';
import { AlertSheet } from '../../components/primitives/AlertSheet.js';
import { Badge } from '../../components/primitives/Badge.js';
import { Button } from '../../components/primitives/Button.js';
import { Row, Spacer, Text } from '../../components/primitives/Layout.js';
import { Segmented } from '../../components/primitives/Segmented.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/primitives/States.js';
import { pushToast } from '../../components/primitives/Toast.js';
import { Tooltip } from '../../components/primitives/Tooltip.js';
import { useRegisterCommands } from '../../commands/registry.js';
import type { Command } from '../../commands/types.js';
import { toastError } from '../../errors/toastError.js';
import { useNow } from '../../hooks/useNow.js';
import { formatCombo } from '../../keyboard/combo.js';
import { ResultsPanel, type ResultsEditing, type TableDetails } from './ResultsPanel.js';
import type { EditStore } from './editStore.js';
import { pendingCount } from './editModel.js';
import { SqlEditor, type SqlRunMode, type SqlSelection } from './SqlEditor.js';
import type { PendingConfirm, RunStore } from './runStore.js';
import { delimiterAt, parseScript, rerunsSafely, selectionCutsDelimiter, statementAt } from './sqlStatements.js';
import type { TextRange } from './statementHighlight.js';
import { formatTxAge, useTx, type DbTxRegistry } from './txStore.js';
import { NOT_RERUN_MESSAGE } from './useGridEdits.js';
import { useConsoleText } from './useConsoleText.js';
import { pendingInRun, submittingInRun, useDiscardGuard } from './useDiscardGuard.js';

/*
 * Databases beta: a console tab. A toolbar (Run, Run all, Cancel while running, the timing), the
 * SQL editor on top and the results below.
 *
 * Running goes through the tab's RunStore. A prod source answers a write with `confirm`; the
 * store keeps that exact script, the AlertSheet lists it, and its Run calls `runConfirmed()`.
 * Every edit reaches `store.setText`, which drops a pending confirmation, so the sheet closes
 * as soon as the text changes under it.
 *
 * Ownership: the console claims itself when it becomes visible (mounted, or `visible` turning
 * true) and another window owns it. It never claims back because the owner changed while it is
 * on screen (two windows would trade it forever): it shows "Open in another window" with
 * Show here instead.
 *
 * A user Run (button, ⌘↵, ⌘⇧↵, palette) replaces the run's results and drops their grid
 * changes: with changes pending it asks first (useDiscardGuard). The reload after a Submit
 * isn't asked: it runs only when no other result holds changes.
 *
 * Transactions (with a `transactions` registry): an Auto / Manual switch (not on a read-only
 * source, locked while a transaction is open) and, whenever the server reports one open, a badge
 * with its age plus Commit and Roll back. Commit on a prod-colored source asks first (so does a
 * `confirm` answer from the server); Roll back never asks.
 */

const NO_COMMANDS: readonly Command[] = [];
const SHEET_STATEMENTS = 5;
const SHEET_STATEMENT_CHARS = 120;
const RUN_KEY = 'mod+enter';
const RUN_ALL_KEY = 'mod+shift+enter';

/** The prod question's note when a statement of the run commits the open transaction (I4). */
const COMMITS_OPEN_TX = 'A transaction is open on this console. This run commits it.';

function confirmMessage(p: PendingConfirm): string {
  const list = p.writes.length > 0 ? p.writes : p.statements;
  const shown = list.slice(0, SHEET_STATEMENTS).map((s) => {
    const one = s.replace(/\s+/g, ' ').trim();
    return `• ${one.length > SHEET_STATEMENT_CHARS ? `${one.slice(0, SHEET_STATEMENT_CHARS - 1)}…` : one}`;
  });
  const more = list.length - shown.length;
  const commits = p.commitsOpenTx ? `\n\n${COMMITS_OPEN_TX}` : '';
  return `These statements change data on a prod data source:\n${shown.join('\n')}${more > 0 ? `\nand ${more} more` : ''}${commits}`;
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function reportAck(ack: DbRunAck): void {
  if (!ack.ok && 'error' in ack) toastError(new Error(ack.error), 'Couldn’t run the statements');
}

function reportTxError(ack: DbTxAck, fallback: string): void {
  if (!ack.ok && 'error' in ack) toastError(new Error(ack.error), fallback);
}

/** `HH:MM`, local time. */
function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

type TxMode = 'auto' | 'manual';
const AUTO_LOCKED_HINT = 'Commit or roll back the open transaction first.';
/** A selection that starts or ends inside a DELIMITER line is refused (T3-m1). */
const CUT_DELIMITER_CAPTION = 'Select whole DELIMITER lines to run the selection.';

interface ConsoleTabProps {
  tab: DbTab;
  dataSource: DataSourceView;
  /** The window that owns the console (workspace `owners`), if any. */
  owner: string | undefined;
  store: RunStore;
  windowId: string;
  /**
   * The tab is on screen in this window. The surface keeps visited consoles mounted but hidden,
   * so only the visible one claims, contributes palette commands and shows its sheet. Default true.
   */
  visible?: boolean;
  /** The data source's schema tree: Copy as SQL UPDATE reads table keys from it. */
  tree?: TableDetails;
  /** The pending grid changes of a result of the tab's run; absent → read-only results. */
  edits?: (runId: string, index: number) => EditStore;
  /** The window's console transactions; absent → no transaction controls. */
  transactions?: DbTxRegistry;
}

export function ConsoleTab({ tab, dataSource, owner, store, windowId, visible = true, tree, edits, transactions }: ConsoleTabProps) {
  const saved = useConsoleText(tab.id, windowId, owner);
  const { text, setText, claim, flush } = saved;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const busy = state.running || state.results.some((r) => r.loadingMore);
  const tx = useTx(transactions ?? null, tab.id);
  const txOpen = !!transactions && tx.open;
  // A grid Submit names this tab (and so goes into its transaction) only while the registry says
  // the transaction is open and the console is this window's: the server can't tell which window
  // owns a tab. A closed console is unmounted, so its results submit nothing more.
  const submitIntoTx = txOpen && !saved.ownedElsewhere;
  // After a Submit the edited statement runs again alone (its result replaces the run's others),
  // unless another result of the run holds unsaved edits (the new run would drop them), or the
  // statement isn't a read: a CALL whose SELECT names one table would run the procedure again.
  const editing = useMemo<ResultsEditing | undefined>(() => {
    if (!edits) return undefined;
    return {
      ...(transactions ? { transaction: { tabId: tab.id, open: submitIntoTx, since: submitIntoTx ? tx.since : null } } : {}),
      storeFor: edits,
      reload: (r) => {
        if (!rerunsSafely(r.sql)) return NOT_RERUN_MESSAGE;
        const { runId, results } = store.getSnapshot();
        const othersPending = runId !== null && results.some((x) => x.index !== r.index && x.status === 'rows'
          && pendingCount(edits(runId, x.index).getSnapshot().pending) > 0);
        if (othersPending) return false;
        void store.run([r.sql]).then(reportAck);
        return true;
      },
    };
  }, [edits, store, transactions, tab.id, submitIntoTx, tx.since]);

  // The store must know the text the editor shows: loads included.
  useEffect(() => { store.setText(text); }, [store, text]);

  // Claim only on the way to visible (F14), never because `owner` moved while on screen.
  const ownerRef = useRef(owner);
  useEffect(() => { ownerRef.current = owner; }, [owner]);
  useEffect(() => {
    if (visible && ownerRef.current !== windowId) void claim();
  }, [visible, windowId, claim]);

  const cursor = useRef<{ selection: SqlSelection | null; offset: number }>({ selection: null, offset: 0 });
  const textRef = useRef(text);
  useEffect(() => { textRef.current = text; }, [text]);

  const { guard, sheet: discardSheet } = useDiscardGuard(
    () => pendingInRun(store, edits),
    () => submittingInRun(store, edits),
  );
  // The span a ⌘↵ / Run sent, tinted while it runs. Set only once the run really starts (a run the
  // discard guard cancelled leaves it alone), and dropped when nothing is running or waiting on
  // the prod sheet.
  const [sentSpan, setSentSpan] = useState<TextRange | null>(null);
  const send = useCallback((statements: string[], span: TextRange | null = null) => {
    guard(() => {
      setSentSpan(span);
      void store.run(statements).then(reportAck);
    });
  }, [store, guard]);
  if (sentSpan && !state.running && !state.pendingConfirm) setSentSpan(null);

  // A refused DELIMITER line: inline only (a marker in the editor and a caption), never a toast.
  const deferredText = useDeferredValue(text);
  const problem = useMemo(() => parseScript(deferredText).problem, [deferredText]);

  // The text a selection was refused in (T3-m1): the caption shows until the text changes or a run goes.
  const [cutIn, setCutIn] = useState<string | null>(null);
  const run = useCallback((mode: SqlRunMode, all: string, selection: SqlSelection | null, offset: number) => {
    if (busy) return;
    setCutIn(null);
    if (mode === 'all') {
      const script = parseScript(all);
      if (script.problem) return;
      if (script.spans.length === 0) { pushToast('There’s nothing to run.', 'warn'); return; }
      send(script.spans.map((s) => s.sql));
      return;
    }
    if (selection !== null && selection.text.trim() !== '') {
      // The selection splits with the terminator in effect where it starts; a refused line ahead of
      // it or inside it runs nothing.
      const end = selection.start + selection.text.length;
      if (selectionCutsDelimiter(all, selection.start, end)) { setCutIn(all); return; }
      const delimiter = delimiterAt(all, selection.start);
      if (delimiter === null || delimiterAt(all, end) === null) return;
      const script = parseScript(selection.text, delimiter);
      if (script.problem) return;
      if (script.spans.length === 0) { pushToast('There’s nothing to run in the selection.', 'warn'); return; }
      send(script.spans.map((s) => s.sql));
      return;
    }
    const span = statementAt(all, offset);
    if (!span) {
      if (!parseScript(all).problem) pushToast('Put the cursor in a statement to run it.', 'warn');
      return;
    }
    send([span.sql], { start: span.start, end: span.end });
  }, [busy, send]);

  const runCurrent = useCallback(() => run('current', textRef.current, cursor.current.selection, cursor.current.offset), [run]);
  const runAll = useCallback(() => run('all', textRef.current, null, 0), [run]);
  const cancel = useCallback(() => store.cancel(), [store]);

  const onChange = useCallback((next: string) => {
    store.setText(next);
    setText(next);
  }, [store, setText]);

  // ---- transactions ----
  const now = useNow(1000, txOpen);
  // The Commit question: the data source it names and the transaction it was asked for (its
  // `since`), or null. It belongs to that transaction only: once it ends, the question goes.
  const [commitAsk, setCommitAsk] = useState<{ target: string; since: number | null } | null>(null);
  const askLive = commitAsk !== null && txOpen && tx.since === commitAsk.since;
  if (commitAsk && !askLive) setCommitAsk(null);
  // An end request in flight: Commit and Roll back wait for its answer.
  const [ending, setEnding] = useState(false);
  const setMode = useCallback((mode: TxMode) => {
    if (!transactions) return;
    void transactions.setMode(tab.id, mode === 'manual').then((a) => reportTxError(a, 'Couldn’t change the transaction mode'));
  }, [transactions, tab.id]);
  /** Ends the transaction the user saw: `since` defaults to the one rendered now. */
  const endTx = useCallback((action: 'commit' | 'rollback', confirmed?: boolean, since: number | null = tx.since) => {
    if (!transactions) return;
    setEnding(true);
    void transactions.end(tab.id, action, { confirmed, since }).then((a) => {
      setEnding(false);
      if (!a.ok && 'confirm' in a) setCommitAsk({ target: a.confirm.target, since });
      else reportTxError(a, action === 'commit' ? 'Couldn’t commit the transaction' : 'Couldn’t roll back the transaction');
    });
  }, [transactions, tab.id, tx.since]);
  const commit = useCallback(() => {
    if (dataSource.color === 'prod') setCommitAsk({ target: dataSource.name, since: tx.since });
    else endTx('commit');
  }, [dataSource.color, dataSource.name, endTx, tx.since]);
  const rollback = useCallback(() => endTx('rollback'), [endTx]);

  const editable = !saved.loading && !saved.error && !saved.ownedElsewhere;
  const commands = useMemo<Command[]>(() => [
    {
      id: 'database:run-statement', title: 'Run statement', category: 'Beta', keywords: 'database sql console query execute',
      shortcut: RUN_KEY, icon: Play, source: 'database', when: editable && !busy, run: runCurrent,
    },
    {
      id: 'database:run-all', title: 'Run all statements', category: 'Beta', keywords: 'database sql console query execute script',
      shortcut: RUN_ALL_KEY, icon: Play, source: 'database', when: editable && !busy, run: runAll,
    },
    {
      id: 'database:cancel', title: 'Cancel running statement', category: 'Beta', keywords: 'database sql console stop kill',
      icon: Square, source: 'database', when: busy, run: cancel,
    },
    {
      id: 'database:commit', title: 'Commit transaction', category: 'Beta', keywords: 'database sql console transaction commit save',
      icon: Check, source: 'database', when: txOpen && !busy && !ending, run: commit,
    },
    {
      id: 'database:rollback', title: 'Roll back transaction', category: 'Beta', keywords: 'database sql console transaction rollback undo discard',
      icon: Undo2, source: 'database', when: txOpen && !busy && !ending, run: rollback,
    },
  ], [editable, busy, runCurrent, runAll, cancel, txOpen, ending, commit, rollback]);
  // One key per console: a hidden one contributes nothing and can't replace the visible one's.
  useRegisterCommands(`database-console:${tab.id}`, visible ? commands : NO_COMMANDS);

  // The elapsed time of the run in progress, ticking.
  const [tick, setTick] = useState<{ runId: string; ms: number } | null>(null);
  const { running, runId } = state;
  useEffect(() => {
    if (!running || !runId) return;
    const at = Date.now();
    const id = setInterval(() => setTick({ runId, ms: Date.now() - at }), 100);
    return () => clearInterval(id);
  }, [running, runId]);
  const lastMs = state.results.reduce((sum, r) => sum + (r.elapsedMs ?? 0), 0);
  const timing = running
    ? formatMs(tick?.runId === runId ? tick.ms : 0)
    : state.results.length > 0 ? formatMs(lastMs) : '';

  const pending = state.pendingConfirm;

  let editor;
  if (saved.loading) {
    editor = <LoadingState label="Loading" />;
  } else if (saved.error) {
    editor = <ErrorState error={saved.error} fallbackTitle="Couldn’t load the console" onRetry={saved.reload} />;
  } else if (saved.ownedElsewhere) {
    editor = (
      <EmptyState
        icon={AppWindow}
        title="Open in another window"
        hint={`${tab.title} is being edited in another Argus window.`}
        action={<Button variant="outline" size="sm" icon={SquareTerminal} onClick={() => { void claim(); }}>Show here</Button>}
      />
    );
  } else {
    editor = (
      <SqlEditor
        value={text}
        onChange={onChange}
        onRun={run}
        onCancel={cancel}
        running={busy}
        runningRange={state.running ? sentSpan : null}
        onCursor={(selection, offset) => { cursor.current = { selection, offset }; }}
        problem={problem}
        onBlur={() => { void flush(); }}
        path={`argus-db-console:/${tab.id}.sql`}
      />
    );
  }

  return (
    <div className="argus-db-console" data-testid="db-console">
      <Row gap={1} className="argus-db-console-toolbar">
        <Tooltip content="Run statement" shortcut={formatCombo(RUN_KEY)} position="bottom">
          <Button size="sm" variant="ghost" icon={Play} disabled={!editable || busy} loading={state.running} onClick={runCurrent}>Run</Button>
        </Tooltip>
        <Tooltip content="Run all" shortcut={formatCombo(RUN_ALL_KEY)} position="bottom">
          <Button size="sm" variant="ghost" disabled={!editable || busy} onClick={runAll}>Run all</Button>
        </Tooltip>
        {busy && (
          <Tooltip content="Cancel" shortcut="⎋" position="bottom">
            <Button size="sm" variant="ghost" icon={Square} onClick={cancel}>Cancel</Button>
          </Tooltip>
        )}
        {transactions && !dataSource.readOnly && (
          <Segmented<TxMode>
            label="Transaction mode"
            compact
            value={tx.manual ? 'manual' : 'auto'}
            options={[
              { value: 'auto', label: 'Auto', title: txOpen ? AUTO_LOCKED_HINT : undefined },
              { value: 'manual', label: 'Manual' },
            ]}
            onChange={setMode}
            disabled={busy || txOpen}
          />
        )}
        {txOpen && (
          <Row gap={1} className="argus-db-console-tx" data-testid="db-console-tx">
            <Tooltip content={`Open since ${clockTime(tx.since ?? now)}. Commit or roll back to end it.`} position="bottom">
              <span>
                <Badge label={`Transaction open · ${formatTxAge(now - (tx.since ?? now))}`} color="var(--warn)" />
              </span>
            </Tooltip>
            <Button size="sm" variant="ghost" icon={Check} disabled={busy || ending} onClick={commit}>Commit</Button>
            <Button size="sm" variant="ghost" icon={Undo2} disabled={busy || ending} onClick={rollback}>Roll back</Button>
          </Row>
        )}
        {problem && (
          <Text size="caption" tone="warn" role="status">{problem.message}</Text>
        )}
        {cutIn !== null && cutIn === text && (
          <Text size="caption" tone="warn" role="status">{CUT_DELIMITER_CAPTION}</Text>
        )}
        {saved.tooLong && (
          <Text size="caption" tone="warn" role="status">This console is too long to save.</Text>
        )}
        <Spacer />
        {timing && <Text size="caption" tone="faint" mono data-testid="db-console-timing">{timing}</Text>}
      </Row>
      <div className="argus-db-console-editor">{editor}</div>
      <div className="argus-db-console-results">
        <ResultsPanel dataSource={dataSource} store={store} visible={visible} tree={tree} edit={editing} />
      </div>
      <AlertSheet
        isOpen={!!pending && visible}
        title={`Run on ${pending?.target ?? dataSource.name}?`}
        message={pending ? confirmMessage(pending) : ''}
        confirmLabel="Run"
        confirmDestructive
        onConfirm={() => { void store.runConfirmed().then(reportAck); }}
        onCancel={() => { setSentSpan(null); store.dismissConfirm(); }}
      />
      <AlertSheet
        isOpen={askLive && visible}
        title={`Commit on ${commitAsk?.target ?? dataSource.name}?`}
        message="The transaction’s changes become permanent. This can’t be undone."
        confirmLabel="Commit"
        confirmDestructive
        onConfirm={() => { if (askLive && commitAsk) endTx('commit', true, commitAsk.since); setCommitAsk(null); }}
        onCancel={() => setCommitAsk(null)}
      />
      {discardSheet}
    </div>
  );
}
