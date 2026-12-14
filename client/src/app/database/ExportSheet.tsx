import { useState } from 'react';
import type { ReactNode } from 'react';
import type { DbExportFormat, DbExportOptions } from '@argus/shared';
import { Sheet } from '../../components/primitives/Sheet.js';
import { Checkbox, Field, TextInput } from '../../components/primitives/Form.js';
import { Segmented } from '../../components/primitives/Segmented.js';
import { Select, type SelectOption } from '../../components/primitives/Select.js';
import { Button } from '../../components/primitives/Button.js';
import { Row, Stack, Text } from '../../components/primitives/Layout.js';
import type { ExportChoice } from './useDbExport.js';

export type { ExportChoice } from './useDbExport.js';

/*
 * Databases beta: the Export… sheet. Format, which rows (the selection, the loaded rows, or the
 * whole result run again on the server), and how to write them. Delimiter and Quote are CSV's;
 * "Escape spreadsheet formulas" is CSV's and TSV's. The other formats still send a valid
 * delimiter and quote (the server checks them for every format) and never escape.
 *
 * Export… opens the save dialog (or, for a prod whole result, the question first), so its
 * button carries the ellipsis.
 */

const FORMATS: readonly SelectOption<DbExportFormat>[] = [
  { value: 'csv', label: 'CSV' },
  { value: 'tsv', label: 'TSV' },
  { value: 'json', label: 'JSON' },
  { value: 'jsonl', label: 'JSON lines' },
  { value: 'sql', label: 'SQL INSERT' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'xlsx', label: 'XLSX' },
];
const NULL_OPTIONS = [{ value: 'empty', label: 'Empty' }, { value: 'NULL', label: 'NULL' }] as const;
const DATE_OPTIONS = [{ value: 'asIs', label: 'As stored' }, { value: 'iso', label: 'ISO 8601' }] as const;

const DEFAULT_DELIMITER = ',';
const DEFAULT_QUOTE = '"';
const SELECTION_TOO_LARGE = 'This selection is too large to send. Export the whole result instead.';
const LOADED_TOO_LARGE = 'These rows are too large to send. Export the whole result instead.';
const DELIMITER_ERROR = 'The delimiter and the quote must each be one character, not a line break, and different.';

/** The server's rule (writers.ts validDelimiters): one character each, not CR or LF, not the same. */
function validDelimiters(delimiter: string, quote: string): boolean {
  const one = (c: string) => c.length === 1 && c !== '\r' && c !== '\n';
  return one(delimiter) && one(quote) && delimiter !== quote;
}

/** A labelled control that is not a single input (so not a <label>). */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack gap={1.5} role="group" aria-label={label}>
      <span className="eyebrow argus-db-export-label">{label}</span>
      {children}
    </Stack>
  );
}

function Scope({ value, checked, disabled, onPick, children, hint }: {
  value: ExportChoice['scope']; checked: boolean; disabled?: boolean; onPick(v: ExportChoice['scope']): void; children: ReactNode; hint?: string;
}) {
  return (
    <label className="argus-db-export-scope" data-disabled={disabled || undefined}>
      <input type="radio" name="argus-db-export-scope" value={value} checked={checked} disabled={disabled} onChange={() => onPick(value)} />
      <Stack gap={0.5}>
        <Text size="small" className="argus-db-export-scope-title">{children}</Text>
        {hint && <Text size="caption" tone="faint">{hint}</Text>}
      </Stack>
    </label>
  );
}

export interface ExportSheetProps {
  isOpen: boolean;
  /** The grid has a selection: Selection is offered (and picked first). */
  hasSelection: boolean;
  loadedRows: number;
  /** The data source is marked prod: a whole export asks first. */
  prod: boolean;
  /** The selection or the loaded rows are too large for the request body: only Whole result is left. */
  tooLarge?: { selection: boolean; loaded: boolean };
  /** The result has a run the server can find again; without one there is no Whole result. */
  canWhole?: boolean;
  onExport(choice: ExportChoice): void;
  onCancel(): void;
}

export function ExportSheet({ isOpen, hasSelection, loadedRows, prod, tooLarge, canWhole = true, onExport, onCancel }: ExportSheetProps) {
  const [format, setFormat] = useState<DbExportFormat>('csv');
  const [picked, setPicked] = useState<ExportChoice['scope'] | null>(null);
  const [headers, setHeaders] = useState(true);
  const [nullAs, setNullAs] = useState<DbExportOptions['nullAs']>('empty');
  const [dates, setDates] = useState<DbExportOptions['dates']>('asIs');
  const [delimiter, setDelimiter] = useState(DEFAULT_DELIMITER);
  const [quote, setQuote] = useState(DEFAULT_QUOTE);
  const [escapeFormulas, setEscapeFormulas] = useState(true);

  // Selection first when there is one; a scope that can't be sent is never picked.
  const offered: Record<ExportChoice['scope'], boolean> = {
    selection: hasSelection && !tooLarge?.selection,
    loaded: !tooLarge?.loaded,
    whole: canWhole,
  };
  const order: ExportChoice['scope'][] = hasSelection ? ['selection', 'loaded', 'whole'] : ['loaded', 'whole'];
  const fallback = order.find((o) => offered[o]) ?? null;
  const scope = picked !== null && offered[picked] ? picked : fallback;
  const csv = format === 'csv';
  const spreadsheetText = csv || format === 'tsv';
  const delimiterError = csv && !validDelimiters(delimiter, quote) ? DELIMITER_ERROR : undefined;

  const submit = () => {
    if (delimiterError || scope === null) return;
    onExport({
      scope,
      options: {
        format,
        delimiter: csv ? delimiter : DEFAULT_DELIMITER,
        quote: csv ? quote : DEFAULT_QUOTE,
        headers,
        nullAs,
        dates,
        escapeFormulas: spreadsheetText && escapeFormulas,
      },
    });
  };

  return (
    <Sheet
      eyebrow="Databases"
      title="Export"
      width={440}
      isOpen={isOpen}
      onClose={onCancel}
      footer={(
        <>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" disabled={!!delimiterError || scope === null} onClick={submit}>Export…</Button>
        </>
      )}
    >
      <Stack gap={4}>
        <Group label="Format">
          <Select aria-label="Format" value={format} options={FORMATS} onChange={setFormat} />
        </Group>

        <Group label="Rows">
          <Scope
            value="selection"
            checked={scope === 'selection'}
            disabled={!offered.selection}
            onPick={setPicked}
            hint={hasSelection && tooLarge?.selection ? SELECTION_TOO_LARGE : undefined}
          >
            Selection
          </Scope>
          <Scope
            value="loaded"
            checked={scope === 'loaded'}
            disabled={!offered.loaded}
            onPick={setPicked}
            hint={tooLarge?.loaded ? LOADED_TOO_LARGE : undefined}
          >
            {`Loaded rows (${loadedRows.toLocaleString()})`}
          </Scope>
          <Scope
            value="whole"
            checked={scope === 'whole'}
            disabled={!offered.whole}
            onPick={setPicked}
            hint={prod ? 'Runs the statement again and writes every row on the server, once you confirm.' : 'Runs the statement again and writes every row on the server.'}
          >
            Whole result
          </Scope>
        </Group>

        <Checkbox checked={headers} onChange={setHeaders} label="Include headers" />

        <Row gap={4} align="start">
          <Group label="NULL as">
            <Segmented label="NULL as" options={NULL_OPTIONS} value={nullAs} onChange={setNullAs} />
          </Group>
          <Group label="Dates">
            <Segmented label="Dates" options={DATE_OPTIONS} value={dates} onChange={setDates} />
          </Group>
        </Row>

        {csv && (
          <Stack gap={1}>
            <Row gap={3} align="start">
              <div className="argus-db-export-char">
                <Field label="Delimiter">
                  <TextInput value={delimiter} onChange={setDelimiter} mono spellCheck={false} autoCapitalize="off" error={!!delimiterError} />
                </Field>
              </div>
              <div className="argus-db-export-char">
                <Field label="Quote">
                  <TextInput value={quote} onChange={setQuote} mono spellCheck={false} autoCapitalize="off" error={!!delimiterError} />
                </Field>
              </div>
            </Row>
            {delimiterError && <Text size="caption" tone="danger" role="alert">{delimiterError}</Text>}
          </Stack>
        )}

        {spreadsheetText && (
          <Stack gap={1}>
            <Checkbox checked={escapeFormulas} onChange={setEscapeFormulas} label="Escape spreadsheet formulas" />
            <Text size="caption" tone="faint">Adds a ' before values that start with = + - or @, so a spreadsheet won’t run them.</Text>
          </Stack>
        )}
      </Stack>
    </Sheet>
  );
}
