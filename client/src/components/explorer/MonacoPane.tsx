import Editor, { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import { useEffect, useRef } from 'react';
import { registerSymbolProviders, addSymbolEditorActions } from './registerSymbolProviders.js';
import { retainModel, releaseModel } from './monacoModelRefs.js';
import { useFontSettings } from '../../context/font-settings-context.js';
import { noteEditorFocused, noteEditorBlurred } from '../../utils/editorFocusReporting.js';
import { useTheme } from '../../context/theme-context.js';
import { attachShikiToMonaco, monacoThemeName, registeredMonacoLanguage } from '../../syntax/monacoShiki.js';

// Use locally-bundled Monaco rather than the default CDN loader (works offline / in Electron).
loader.config({ monaco });
// Argus themes (backgrounds + syntax from the paint tokens) and the shared
// Shiki grammars, wired once before any editor mounts.
attachShikiToMonaco(monaco);

interface MonacoPaneProps {
  value: string;
  onChange: (next: string) => void;
  language: string;
  theme: 'dark' | 'light';
  readOnly?: boolean;
  onSaveShortcut?: () => void;
  /** Absolute path of the open file — sets the model URI, which is what the
   *  symbol providers resolve against (and keeps same-file go-to-def native). */
  path: string;
  revealLine?: number;
  /** Bump to force a re-reveal even when revealLine is unchanged (same-line jumps). */
  revealNonce?: number;
}

// How long the .argus-line-flash animation runs (keep in sync with index.css).
const FLASH_MS = 1400;
// Minimum editor viewport height (px) before revealLineInCenter can actually
// scroll. A freshly-mounted tab briefly reports a few px mid-layout; revealing
// then is a no-op, so we wait until the editor is at least this tall.
const MIN_REVEAL_HEIGHT = 80;

export function MonacoPane({ value, onChange, language: mappedLanguage, theme, readOnly, onSaveShortcut, path, revealLine, revealNonce }: MonacoPaneProps) {
  const { palette } = useTheme();
  // Extensions langFromPath doesn't map still get whatever Monaco registers for them.
  const language = mappedLanguage === 'plaintext' ? registeredMonacoLanguage(monaco, path) : mappedLanguage;
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const { codeFontSize } = useFontSettings();
  const decoRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  // Latest reveal request + the last one we actually applied, so a request that
  // arrives before the editor is mounted/laid out still lands (and never twice).
  const pendingRevealRef = useRef<{ line: number; nonce: number } | null>(null);
  const appliedNonceRef = useRef<number | null>(null);
  // A one-shot onDidLayoutChange listener waiting for the editor to gain height,
  // and the timer that clears the flash decoration — both disposed on unmount.
  const layoutWaitRef = useRef<monaco.IDisposable | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether THIS instance is currently counted in the shared editor-focus
  // count (editorFocusReporting.ts). Tracked per-instance so the unmount
  // cleanup below can decrement exactly once — and only if a final blur never
  // fired — never double-counting against a blur that already ran.
  const focusReportedRef = useRef(false);
  // The ⌘S action of this editor, disposed on unmount.
  const saveActionRef = useRef<monaco.IDisposable | null>(null);

  // Reveal + position the cursor on a line and flash-highlight the whole row,
  // then clear the decoration once the flash settles so no tint lingers.
  const revealAndHighlight = (editor: monaco.editor.IStandaloneCodeEditor, line: number) => {
    editor.revealLineInCenter(line);
    editor.setPosition({ lineNumber: line, column: 1 });
    decoRef.current?.clear();
    decoRef.current = editor.createDecorationsCollection([
      { range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: 'argus-line-flash' } },
    ]);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      decoRef.current?.clear();
      flashTimerRef.current = null;
    }, FLASH_MS);
  };

  // Apply the pending reveal once the editor exists AND is actually laid out.
  // A freshly-mounted editor in a flex container ramps its height up over a few
  // layout passes (0 → a few px → final) before automaticLayout's ResizeObserver
  // settles. revealLineInCenter against a near-zero-height viewport silently
  // fails to scroll, so a bare `height > 0` check fires too early (a 5px sliver
  // passes it) and the line never comes into view. We require a usable height,
  // and otherwise wait for the onDidLayoutChange that reaches it. Nonce-guarded.
  const drainReveal = () => {
    const editor = editorRef.current;
    const pending = pendingRevealRef.current;
    if (!editor || !pending) return;
    if (pending.nonce === appliedNonceRef.current) return;
    // Claim this nonce up front so re-renders/onMount don't arm duplicate
    // listeners; a newer nonce still supersedes (it won't equal applied).
    appliedNonceRef.current = pending.nonce;
    const line = pending.line;
    layoutWaitRef.current?.dispose();
    layoutWaitRef.current = null;

    if (editor.getLayoutInfo().height >= MIN_REVEAL_HEIGHT) {
      revealAndHighlight(editor, line);
      return;
    }
    layoutWaitRef.current = editor.onDidLayoutChange(() => {
      if (editor.getLayoutInfo().height < MIN_REVEAL_HEIGHT) return;
      layoutWaitRef.current?.dispose();
      layoutWaitRef.current = null;
      revealAndHighlight(editor, line);
    });
  };

  // Record the reveal request and drain it. revealNonce covers jumps to the same
  // line (search re-hit, cross-file open to an identical line number) that a bare
  // revealLine dependency would swallow. drainReveal handles the case where the
  // editor isn't mounted/laid out yet (cross-file open of a not-yet-loaded file).
  useEffect(() => {
    if (!revealLine) return;
    pendingRevealRef.current = { line: revealLine, nonce: revealNonce ?? revealLine };
    drainReveal();
    // drainReveal reads only refs/props through its closure; re-run is keyed on
    // the reveal request itself, not on the (per-render) function identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealLine, revealNonce]);

  // Own the model's lifetime (Editor gets keepCurrentModel): the same file can be
  // open in both split groups on one shared model, and must not be disposed
  // under the other group when one tab closes. See monacoModelRefs.ts.
  useEffect(() => {
    retainModel(path);
    return () => {
      releaseModel(path, () => {
        monaco.editor.getModel(monaco.Uri.parse(path))?.dispose();
      });
    };
  }, [path]);

  // Live-apply the code font size to the mounted editor.
  useEffect(() => {
    editorRef.current?.updateOptions({ fontSize: codeFontSize });
  }, [codeFontSize]);

  // Dispose the pending layout listener + flash timer + decoration on unmount so
  // no callback fires against a disposed editor. Also settle the shared
  // editor-focus count: if this instance unmounts while still counted focused
  // (a hard teardown with no final onDidBlurEditorText), decrement here so the
  // count can never get stuck above zero — see editorFocusReporting.ts.
  useEffect(() => {
    return () => {
      layoutWaitRef.current?.dispose();
      saveActionRef.current?.dispose();
      saveActionRef.current = null;
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      decoRef.current?.clear();
      if (focusReportedRef.current) {
        focusReportedRef.current = false;
        noteEditorBlurred();
      }
    };
  }, []);

  return (
    <Editor
      value={value}
      path={path}
      keepCurrentModel
      language={language}
      theme={monacoThemeName(theme, palette)}
      onChange={(v) => onChange(v ?? '')}
      onMount={(editor, monacoInstance) => {
        editorRef.current = editor;
        registerSymbolProviders(monacoInstance);
        addSymbolEditorActions(editor);
        if (onSaveShortcut) {
          // An action, not addCommand: addCommand would bind ⌘S in every editor on the page
          // (the database console included) and could never be removed.
          saveActionRef.current = editor.addAction({
            id: 'argus.file.save',
            label: 'Save',
            keybindings: [monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS],
            run: () => onSaveShortcut(),
          });
        }
        // Report focus enter/leave so main can gate the four menu accelerators
        // that would otherwise steal Monaco's own Cmd+D/E/F/L (see
        // editorFocusReporting.ts / electron/src/menuAcceleratorGating.ts).
        editor.onDidFocusEditorText(() => {
          focusReportedRef.current = true;
          noteEditorFocused();
        });
        editor.onDidBlurEditorText(() => {
          if (!focusReportedRef.current) return;
          focusReportedRef.current = false;
          noteEditorBlurred();
        });
        if (revealLine) {
          pendingRevealRef.current = { line: revealLine, nonce: revealNonce ?? revealLine };
        }
        drainReveal();
      }}
      options={{
        readOnly,
        fontFamily: 'var(--font-mono), Menlo, monospace',
        fontSize: codeFontSize,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        wordWrap: language === 'markdown' ? 'on' : 'off',
        tabSize: 2,
        renderWhitespace: 'selection',
        smoothScrolling: true,
        padding: { top: 8, bottom: 8 },
      }}
    />
  );
}
