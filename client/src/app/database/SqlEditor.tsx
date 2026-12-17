import Editor, { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import { useCallback, useEffect, useRef } from 'react';
import { useFontSettings } from '../../context/font-settings-context.js';
import { useTheme } from '../../context/theme-context.js';
import { attachShikiToMonaco, monacoThemeName } from '../../syntax/monacoShiki.js';
import { noteEditorBlurred, noteEditorFocused } from '../../utils/editorFocusReporting.js';
import type { DelimiterProblem } from './sqlStatements.js';
import { attachStatementHighlight, type StatementHighlight, type TextRange } from './statementHighlight.js';

// Same setup as MonacoPane (both idempotent): the bundled Monaco, the Argus themes and Shiki grammars.
loader.config({ monaco });
attachShikiToMonaco(monaco);

export type SqlRunMode = 'current' | 'all';
/** The selected text and the offset where it starts (the DELIMITER in effect there decides how it splits). */
export interface SqlSelection { text: string; start: number }

const MARKER_OWNER = 'argus-db-delimiter';

interface SqlEditorProps {
  value: string;
  onChange(next: string): void;
  /**
   * ⌘↵ (`current`) or ⌘⇧↵ (`all`): the whole text, the selection (null when it is empty) and the
   * cursor's offset. The caller picks the statements.
   */
  onRun(mode: SqlRunMode, text: string, selection: SqlSelection | null, offset: number): void;
  /** ⎋ while `running`. */
  onCancel(): void;
  running: boolean;
  /** The span of the statement a ⌘↵ run is executing: tinted stronger, and it follows edits. */
  runningRange?: TextRange | null;
  /** The selection and cursor, as they move (for the toolbar and palette runs). */
  onCursor?(selection: SqlSelection | null, offset: number): void;
  /** A refused DELIMITER line: an error marker over it, cleared when null. */
  problem?: DelimiterProblem | null;
  onBlur?(): void;
  /** Model URI, one per console, so undo history never crosses tabs. */
  path?: string;
}

/**
 * Databases beta: the console's SQL editor. Monaco with the shared Shiki SQL grammar and the
 * Argus theme. Its keys are editor actions (scoped to this editor), so they work only while it has focus:
 * ⌘↵ runs the statement at the cursor (or the selection), ⌘⇧↵ runs all, and ⎋ cancels a run,
 * but only while one is running and neither the suggest nor the find widget is open, so those
 * still close on ⎋. Focus is reported like MonacoPane does (menu accelerator gating).
 */
export function SqlEditor({ value, onChange, onRun, onCancel, running, runningRange, onCursor, problem, onBlur, path }: SqlEditorProps) {
  const { theme, palette } = useTheme();
  const { codeFontSize } = useFontSettings();
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const runningKey = useRef<monaco.editor.IContextKey<boolean> | null>(null);
  const focusReported = useRef(false);
  const highlight = useRef<StatementHighlight | null>(null);
  const runningRangeRef = useRef(runningRange ?? null);
  const monacoRef = useRef<typeof monaco | null>(null);
  const problemRef = useRef(problem ?? null);
  // Monaco commands are bound once at mount: they read the latest props through this.
  const latest = useRef({ onRun, onCancel, onCursor, onBlur });
  useEffect(() => { latest.current = { onRun, onCancel, onCursor, onBlur }; });

  useEffect(() => { runningKey.current?.set(running); }, [running]);
  useEffect(() => {
    runningRangeRef.current = runningRange ?? null;
    highlight.current?.setRunning(runningRangeRef.current);
  }, [runningRange]);
  const applyProblem = useCallback(() => {
    const m = monacoRef.current;
    const model = editorRef.current?.getModel();
    if (!m || !model) return;
    const p = problemRef.current;
    if (!p) { m.editor.setModelMarkers(model, MARKER_OWNER, []); return; }
    const a = model.getPositionAt(p.start);
    const b = model.getPositionAt(p.end);
    m.editor.setModelMarkers(model, MARKER_OWNER, [{
      severity: m.MarkerSeverity.Error, message: p.message,
      startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column,
    }]);
  }, []);
  useEffect(() => {
    problemRef.current = problem ?? null;
    applyProblem();
  }, [problem, applyProblem]);
  useEffect(() => { editorRef.current?.updateOptions({ fontSize: codeFontSize }); }, [codeFontSize]);
  const disposables = useRef<monaco.IDisposable[]>([]);
  useEffect(() => () => {
    for (const d of disposables.current.splice(0)) d.dispose();
    if (focusReported.current) {
      focusReported.current = false;
      noteEditorBlurred();
    }
  }, []);

  const cursorOf = (editor: monaco.editor.IStandaloneCodeEditor) => {
    const model = editor.getModel();
    if (!model) return { text: '', selection: null, offset: 0 };
    const sel = editor.getSelection();
    const pos = editor.getPosition();
    return {
      text: model.getValue(),
      selection: sel && !sel.isEmpty()
        ? { text: model.getValueInRange(sel), start: model.getOffsetAt(sel.getStartPosition()) }
        : null,
      offset: pos ? model.getOffsetAt(pos) : 0,
    };
  };

  return (
    <Editor
      value={value}
      path={path}
      language="sql"
      theme={monacoThemeName(theme, palette)}
      onChange={(v) => onChange(v ?? '')}
      onMount={(editor, m) => {
        editorRef.current = editor;
        monacoRef.current = m;
        applyProblem();
        runningKey.current = editor.createContextKey('argusDbRunning', running);
        const fire = (mode: SqlRunMode) => {
          const c = cursorOf(editor);
          latest.current.onRun(mode, c.text, c.selection, c.offset);
        };
        // Actions, not addCommand: addCommand binds the key in every editor on the page for good;
        // an action is limited to this editor (editorId) and is disposed with the component.
        const subs = disposables.current;
        highlight.current = attachStatementHighlight(editor, m);
        highlight.current.setRunning(runningRangeRef.current);
        subs.push(
          { dispose: () => { highlight.current?.dispose(); highlight.current = null; } },
          editor.addAction({ id: 'argus.db.runStatement', label: 'Run statement', keybindings: [m.KeyMod.CtrlCmd | m.KeyCode.Enter], run: () => fire('current') }),
          editor.addAction({ id: 'argus.db.runAll', label: 'Run all', keybindings: [m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.Enter], run: () => fire('all') }),
          // Monaco binds ⌘I to Trigger Suggest on macOS (⌃Space still opens it) and stops the
          // event, so the app's ⌘I (the data source sheet on the Database view) would never fire
          // from the console. Hand the key on: the same keydown, from outside the editor.
          editor.addAction({
            id: 'argus.db.showSource',
            label: 'Data source details',
            keybindings: [m.KeyMod.CtrlCmd | m.KeyCode.KeyI],
            run: () => {
              (editor.getContainerDomNode().parentElement ?? document.body).dispatchEvent(
                new KeyboardEvent('keydown', { key: 'i', code: 'KeyI', metaKey: true, bubbles: true, cancelable: true }),
              );
            },
          }),
          editor.addAction({
            id: 'argus.db.cancel',
            label: 'Cancel',
            keybindings: [m.KeyCode.Escape],
            precondition: 'argusDbRunning && !suggestWidgetVisible && !findWidgetVisible',
            run: () => latest.current.onCancel(),
          }),
          editor.onDidChangeCursorSelection(() => {
            const c = cursorOf(editor);
            latest.current.onCursor?.(c.selection, c.offset);
          }),
          editor.onDidFocusEditorText(() => {
            focusReported.current = true;
            noteEditorFocused();
          }),
          editor.onDidBlurEditorText(() => {
            latest.current.onBlur?.();
            if (!focusReported.current) return;
            focusReported.current = false;
            noteEditorBlurred();
          }),
        );
      }}
      options={{
        fontFamily: 'var(--font-mono), Menlo, monospace',
        fontSize: codeFontSize,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        tabSize: 2,
        renderWhitespace: 'selection',
        padding: { top: 8, bottom: 8 },
        fixedOverflowWidgets: true,
      }}
    />
  );
}
