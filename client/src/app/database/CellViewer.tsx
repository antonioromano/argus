import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import type { DbCell, DbCellValue, DbEditValue, DbResultColumn } from '@argus/shared';
import { Button } from '../../components/primitives/Button.js';
import { IconButton } from '../../components/primitives/IconButton.js';
import { InlineErrorState } from '../../components/primitives/States.js';
import { Row, Stack, Text } from '../../components/primitives/Layout.js';
import { noteEditorBlurred, noteEditorFocused } from '../../utils/editorFocusReporting.js';
import { prettyJson } from './prettyJson.js';

/*
 * Databases beta: the side panel that shows one cell of a result in full (Enter or double-click
 * in the grid). NULL stays NULL, binary is hex, JSON is re-indented. A value the server cut at
 * 64 KB offers "Show full value", which only works when the result has a usable primary key.
 *
 * Edit mode (Plan 4, `editing`) is where long, multi-line and JSON values are edited: a textarea
 * with the value exactly as loaded (JSON is not re-indented, so an untouched Apply changes
 * nothing), and Apply, Set to NULL and Cancel. The caller passes the full value as `cell`.
 */

/** The text a value shows: re-indented when it is a JSON object or array (a JSON column's
 *  scalar reads the same either way), otherwise as it is. */
function display(text: string): string {
  return prettyJson(text) ?? text;
}

function renderBody(cell: DbCell, fetched: DbCellValue | null): ReactNode {
  if (fetched) {
    return fetched.kind === 'binary'
      ? <span className="argus-db-cellviewer-hex">{'0x' + fetched.value}</span>
      : display(fetched.value);
  }
  if (cell === null) return <span className="argus-db-null">NULL</span>;
  if (typeof cell === 'number') return String(cell);
  if (typeof cell === 'string') return display(cell);
  const text = cell.kind === 'binary'
    ? <span className="argus-db-cellviewer-hex">{cell.preview}</span>
    : display(cell.preview);
  return <>{text}{cell.truncated && <span className="argus-db-trunc">…</span>}</>;
}

interface CellViewerProps {
  column: DbResultColumn;
  cell: DbCell;
  /** The result has a usable (non-binary) primary key for the cell's table. */
  canFetchFull: boolean;
  onFetchFull(): Promise<DbCellValue>;
  onClose(): void;
  /** Edit mode: Apply sends the text (or NULL); Cancel and Escape leave it. */
  editing?: { onApply(value: DbEditValue): void; onCancel(): void };
}

/** The text a cell edits as: NULL opens empty (Apply then sends the empty string). */
function editText(cell: DbCell): string {
  if (cell === null) return '';
  if (typeof cell === 'object') return cell.preview;
  return String(cell);
}

function EditBody({ column, cell, editing }: { column: DbResultColumn; cell: DbCell; editing: NonNullable<CellViewerProps['editing']> }) {
  // The text belongs to the cell it was opened on: another cell starts over.
  const [edit, setEdit] = useState(() => ({ cell, text: editText(cell) }));
  const text = edit.cell === cell ? edit.text : editText(cell);
  const ref = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  useEffect(() => { ref.current?.focus(); }, []);
  useEffect(() => () => { if (focused.current) noteEditorBlurred(); }, []);
  return (
    <>
      <textarea
        ref={ref}
        className="argus-db-cellviewer-value argus-db-cellviewer-edit argus-scroll"
        aria-label={`Value of ${column.name}`}
        value={text}
        spellCheck={false}
        onChange={(e) => setEdit({ cell, text: e.target.value })}
        onFocus={() => { if (!focused.current) { focused.current = true; noteEditorFocused(); } }}
        onBlur={() => { if (focused.current) { focused.current = false; noteEditorBlurred(); } }}
      />
      <Row gap={2} className="argus-db-cellviewer-foot">
        <Button size="sm" variant="primary" onClick={() => editing.onApply(text)}>Apply</Button>
        <Button size="sm" variant="outline" onClick={() => editing.onApply(null)}>Set to NULL</Button>
        <Button size="sm" variant="ghost" onClick={editing.onCancel}>Cancel</Button>
      </Row>
    </>
  );
}

type Full =
  | { cell: DbCell; state: 'loading' }
  | { cell: DbCell; state: 'error'; error: unknown }
  | { cell: DbCell; state: 'done'; value: DbCellValue };

export function CellViewer({ column, cell, canFetchFull, onFetchFull, onClose, editing }: CellViewerProps) {
  // The fetch belongs to the cell it was made for: opening another cell drops it.
  const [fullFor, setFull] = useState<Full | null>(null);
  const full = fullFor && fullFor.cell === cell ? fullFor : null;

  const truncated = typeof cell === 'object' && cell !== null && cell.truncated;
  const fetched = full?.state === 'done' ? full.value : null;

  const load = () => {
    const forCell = cell;
    setFull({ cell: forCell, state: 'loading' });
    onFetchFull().then(
      (value) => setFull((f) => (f?.cell === forCell ? { cell: forCell, state: 'done', value } : f)),
      (error: unknown) => setFull((f) => (f?.cell === forCell ? { cell: forCell, state: 'error', error } : f)),
    );
  };

  // Formatting a 16 MB value is not free: only a new cell or a fetched value redoes it.
  const body = useMemo(() => renderBody(cell, fetched), [cell, fetched]);

  return (
    <Stack
      className="argus-db-cellviewer"
      role="region"
      aria-label={`Value of ${column.name}`}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        if (editing) editing.onCancel();
        else onClose();
      }}
    >
      <Row gap={2} className="argus-db-cellviewer-head">
        <Text truncate weight={500} title={column.name}>{column.name}</Text>
        <Text size="caption" tone="faint" mono truncate className="ds-grow">{column.type}</Text>
        <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
      </Row>
      {editing && <EditBody column={column} cell={cell} editing={editing} />}
      {!editing && <pre className="argus-db-cellviewer-value argus-scroll">{body}</pre>}
      {!editing && truncated && !fetched && (
        <Stack gap={2} className="argus-db-cellviewer-foot">
          {full?.state === 'error' && (
            <InlineErrorState error={full.error} fallbackTitle="Couldn’t load the full value" onRetry={load} />
          )}
          <Row>
            <Button
              size="sm"
              variant="outline"
              disabled={!canFetchFull}
              loading={full?.state === 'loading'}
              onClick={load}
            >
              Show full value
            </Button>
          </Row>
          {!canFetchFull && (
            <Text size="caption" tone="faint">
              This value can’t be loaded in full: the result has no primary key for its table.
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  );
}
