import type * as monaco from 'monaco-editor';
import { statementAt } from './sqlStatements.js';

export interface TextRange { start: number; end: number }

/**
 * What ⌘↵ would run: the span `statementAt` picks for the cursor, or null when there is no
 * statement or a selection takes over (`selectionEmpty` false). `statementAt` stays the single
 * source of truth, so the highlight can never disagree with the run.
 */
export function currentStatementRange(text: string, offset: number, selectionEmpty: boolean): TextRange | null {
  if (!selectionEmpty) return null;
  const span = statementAt(text, offset);
  return span ? { start: span.start, end: span.end } : null;
}

export interface StatementHighlight {
  /** The statement a run is executing, tinted stronger; null clears it. Monaco moves it with edits. */
  setRunning(range: TextRange | null): void;
  dispose(): void;
}

/**
 * Databases beta: tints (and marks in the gutter) the statement ⌘↵ would run, whether or not the
 * editor has focus. Content and cursor changes schedule at most one animation frame, which reads
 * the model and recomputes once. Background and a 2px gutter border only: no layout change.
 */
export function attachStatementHighlight(editor: monaco.editor.IStandaloneCodeEditor, m: typeof monaco): StatementHighlight {
  const current = editor.createDecorationsCollection();
  const running = editor.createDecorationsCollection();
  let frame: number | null = null;

  const rangeOf = (r: TextRange): monaco.Range | null => {
    const model = editor.getModel();
    if (!model) return null;
    const a = model.getPositionAt(r.start);
    const b = model.getPositionAt(r.end);
    return new m.Range(a.lineNumber, a.column, b.lineNumber, b.column);
  };

  const recompute = () => {
    frame = null;
    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos) { current.clear(); return; }
    const sel = editor.getSelection();
    // The same rule as ConsoleTab.run: a whitespace-only selection still runs the statement.
    const selectionEmpty = !sel || sel.isEmpty() || model.getValueInRange(sel).trim() === '';
    const found = currentStatementRange(model.getValue(), model.getOffsetAt(pos), selectionEmpty);
    const range = found && rangeOf(found);
    current.set(range ? [{ range, options: { className: 'argus-db-stmt', linesDecorationsClassName: 'argus-db-stmt-gutter' } }] : []);
  };
  const schedule = () => { if (frame === null) frame = requestAnimationFrame(recompute); };

  const subs = [
    editor.onDidChangeModelContent(schedule),
    editor.onDidChangeCursorSelection(schedule),
    editor.onDidChangeModel(schedule),
  ];
  schedule();

  return {
    setRunning(range) {
      const r = range && rangeOf(range);
      running.set(r ? [{
        range: r,
        options: { className: 'argus-db-stmt-running', stickiness: m.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
      }] : []);
    },
    dispose() {
      for (const s of subs) s.dispose();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      current.clear();
      running.clear();
    },
  };
}
