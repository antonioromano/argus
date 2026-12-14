# Database viewer — Plan 3b: Copy and export

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the read-only results grid from Plan 3a, select cells / rows / columns and copy them in a DataGrip-style format (TSV default), and export a selection, the loaded rows or the whole result to a file chosen in the native save dialog — the whole result streamed on the server straight to disk with progress and Cancel.

**Architecture:** Client: a pure selection model and pure copy formatters; the grid toolbar holds the copy format and an Export… sheet. Server: streaming format writers (CSV/TSV/JSON/JSON lines/SQL INSERT/Markdown/XLSX) and an `ExportService` that either writes rows the renderer sent (selection / loaded) or re-runs the statement on its own connection (whole result, 10-min timeout). The file path comes only from a save dialog that Electron main injects into the server (`setDbExportHost`, same pattern as `setPickFolderFn`); the renderer never sends or receives a path. Progress is polled over REST.

**Tech Stack:** React + Vitest, Express, node:test (+tsx), `mysql2` session from Plan 3a, `exceljs` streaming `WorkbookWriter` (new **root** dependency), Electron `dialog.showSaveDialog` / `shell.showItemInFolder`.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — "Results grid and CRUD" → **Copy** and **Export to file** bullets; "Large-result protection". Requires Plan 3a (`2026-12-14-database-viewer-3a-consoles-grid.md`): `DbCell`, `DbResultColumn`, `ResultGrid`, `ResultsPanel`, `RunStore`, `ConsoleService.statementOf`, `DbSession`, `fetchCellValue`, `quoteIdent`, `limits.ts`.

## Global Constraints

- Everything in Plan 3a's Global Constraints holds.
- **Path rule:** no route, event or IPC takes a file path from the renderer; no response carries one (only the base name). The path comes from `dialog.showSaveDialog` in Electron main via the injected host.
- `exceljs` goes in the **root** `package.json` (server runtime dep); `npm run check:deps` must pass.
- Whole-result export: its own connection (never the console's, never the metadata pool), `SET SESSION max_execution_time = 600000`, client-side timeout `EXPORT_TIMEOUT_MS = 600000`, cancellable; on a prod-colored source the client asks first and the server requires `confirmed: true`.
- Export body (selection / loaded rows) route parses its own JSON with a **32 MB** limit and is listed in `SELF_PARSED` (`server/src/middleware/bodyParsers.ts`).
- Copy formats: TSV (default), CSV, JSON, Markdown, SQL INSERT, SQL UPDATE (only when every PK column of the result's single table is in the result), One row per line. "Copy with headers" toggle (default on). Format and toggle persist in localStorage `argus.dbCopy` (global, not per window).
- Export formats: CSV, TSV, JSON (array), JSON lines, SQL INSERT, Markdown, XLSX. Options: delimiter and quote character (CSV), headers, NULL as empty or `NULL`, dates as stored or ISO 8601.

## Decisions this plan makes (spec left them open)

- **Selection and loaded-rows exports send the rows from the renderer** (they are already there); the server completes truncated cells by primary key with `fetchCellValue`, and counts the cells it could not complete (`truncatedCells`), which the done toast reports. Whole result re-runs the statement of that run (`statementOf`) — never SQL from the request.
- **Progress is polled** (`GET /exports/:id`, every 500 ms) rather than a new socket event: REST is already exposure-gated and nothing payload-bearing travels.
- **A cancelled or failed export deletes its partial file.**
- **XLSX stops at 1 048 575 data rows** with `XLSX holds at most 1,048,575 rows. Export as CSV instead.` (the partial file is deleted).
- **Dates option**: "As stored" (default; `dateStrings` values as MySQL sends them) or "ISO 8601" (`YYYY-MM-DDTHH:MM:SS[.fff]`, no zone added).
- **TSV quoting**: a value with a tab, newline, carriage return or `"` is wrapped in `"` with `"` doubled (Sheets/Excel parse it); others are raw. Markdown escapes `|` and turns newlines into `<br>`.
- **Selection is rectangular** (click, shift-click, arrow + shift), plus whole rows (gutter) and whole columns (header context menu `Select column`; header click still sorts). ⌘A selects all loaded rows. No ⌘-click multi-ranges.
- **Copying truncated cells** fetches them in full first (4 at a time); a value that can't be fetched is copied as its 64 KB preview and a toast says so.

## Review Focus

1. **Values with delimiters, quotes, tabs, newlines, pipes, backticks** in every format, and NULL vs empty string staying distinguishable when `nullAs: 'NULL'`. (Task 1 test `escaping round-trips through papaparse`; Task 3 test `writers escape the same way as copy`.)
2. **The disk fills or the file can't be written mid-export** — the export ends in `error` with the message, the connection is closed, the partial file is removed. (Task 4 test `write failure removes the partial file`.)
3. **Cancel or quit during a whole-result export** — the query is killed, the partial file removed, and the connection never leaks; shutdown cancels running exports. (Task 4 tests `cancel kills and removes the file`, `closeAll cancels running exports`.)
4. **Copying cells from a result with no primary key** (a join, an aggregate) whose values were cut at 64 KB — copies the preview and says so instead of failing or hanging. (Task 2 test `unfetchable truncated cells copy their preview with a toast`.)
5. **SQL INSERT / UPDATE for odd identifiers and values** — backticks in names, binary values (`0x…` hex literal), NULL, numbers stored as strings (BIGINT/DECIMAL unquoted only when the column is numeric). (Task 1 test `sql formats quote identifiers and values`.)

---

### Task 1: Selection model and copy formatters

**Files:**
- Create: `client/src/app/database/gridSelection.ts`, `client/src/app/database/copyFormats.ts`
- Test: `client/src/app/database/gridSelection.test.ts`, `client/src/app/database/copyFormats.test.ts`

**Interfaces:**
- Produces:
```ts
export type GridSelection =
  | { kind: 'cells'; anchor: { row: number; col: number }; focus: { row: number; col: number } }   // view (sorted) coordinates
  | { kind: 'rows'; from: number; to: number }
  | { kind: 'columns'; from: number; to: number }
  | { kind: 'all' };
export function selectedBlock(sel: GridSelection, rowCount: number, colCount: number): { rows: number[]; cols: number[] };  // view row indexes, column indexes, in order
export type CopyFormat = 'tsv' | 'csv' | 'json' | 'markdown' | 'sql-insert' | 'sql-update' | 'lines';
export interface CopyInput { columns: DbResultColumn[]; rows: (string | number | null | { binaryHex: string })[][]; headers: boolean }
export function formatCopy(format: CopyFormat, input: CopyInput): string;
export function canCopyAsUpdate(columns: DbResultColumn[]): boolean;  // one source table, ≥1 PK column of it, all selected
export function columnNames(columns: DbResultColumn[]): string;       // newline-joined, for "Copy column name(s)"
```
Value rules: TSV/CSV/Markdown write NULL as empty; JSON writes `null`; SQL writes `NULL`; "lines" writes one row per line, values tab-joined, NULL as `NULL`. JSON = array of objects when headers are on (duplicate names suffixed `_2`, `_3`), else array of arrays. SQL INSERT: one `INSERT INTO <quoteIdent table> (<cols>) VALUES (…);` per row, table `` `<schema>`.`<table>` `` when all columns share one source table, else `` `result` ``; strings single-quoted with `'` and `\` escaped; numeric columns unquoted; binary as `0x…`. SQL UPDATE: `UPDATE … SET <non-PK cols> = … WHERE <pk> = … ;`. Client-side `quoteIdent` duplicates the server's (renderer may import, but the server can't import from the client; keep both tiny and tested).

- [ ] **Step 1: Write failing tests**: `selectedBlock` for each kind, reversed anchors, clamping. `escaping round-trips through papaparse`: CSV and TSV of `['a,b', 'q"q', 'l1\nl2', 't\tt', '', null]` parse back (papaparse, delimiter per format) to the same strings with NULL → `''`. Headers on/off. Markdown escapes `|` and newlines. JSON duplicate names. `sql formats quote identifiers and values` (`` we`ird `` table, `O'Brien`, backslash, NULL, binary, numeric string `'9007199254740993'` unquoted for a numeric column, quoted for a text one). `canCopyAsUpdate` false for a join (two tables) or without a PK column. `columnNames`.
- [ ] **Step 2: Run** `npm test -w client -- gridSelection copyFormats` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): grid selection model and copy formats`.

### Task 2: Copy in the grid

**Files:**
- Modify: `client/src/app/database/ResultGrid.tsx`, `client/src/app/database/ResultsPanel.tsx`, `client/src/index.css`
- Create: `client/src/app/database/useCopyPrefs.ts`, `client/src/app/database/copyCells.ts`
- Test: `client/src/app/database/ResultGrid.test.tsx`, `client/src/app/database/copyCells.test.ts`, `client/src/app/database/useCopyPrefs.test.ts`

**Interfaces:**
- Consumes: Task 1; `api.fetchDbCell`; `ResultGrid` props from Plan 3a gain `selection: GridSelection | null`, `onSelectionChange(s: GridSelection | null)`, `onCopy()`, `onCopyColumnNames(cols: number[])`.
- Produces: `useCopyPrefs(): { format: CopyFormat; headers: boolean; setFormat(f): void; setHeaders(b): void }` (localStorage `argus.dbCopy`, invalid stored values → defaults); `copyCells(input: { dataSourceId: string; columns: DbResultColumn[]; rows: DbCell[][] /* already the selected block, unsorted values */ ; format: CopyFormat; headers: boolean }, fetchCell = api.fetchDbCell): Promise<{ text: string; unfetched: number }>` — fills `DbCellLong` values with `truncated: true` by PK (4 at a time; a binary value becomes `{ binaryHex }`), leaves the preview when not fetchable or the fetch fails, counts those.

UI decisions: the results toolbar gets a `Copy as` menu button showing the current format (`TSV`, `CSV`, `JSON`, `Markdown`, `SQL INSERT`, `SQL UPDATE` (disabled with tooltip `Needs the table’s primary key in the result` when `canCopyAsUpdate` is false), `One row per line`) and a `Copy with headers` checkbox item. ⌘C in the grid copies the selection (no selection → the active cell) through `navigator.clipboard.writeText`; while fetching full values a muted `Copying…` shows in the footer; `unfetched > 0` → toast `Some values were copied cut at 64 KB: they can’t be looked up without a primary key.` The column header context menu: `Copy column name` / `Copy column names` (selected columns, else that one), `Select column`. Gutter click selects a row, shift-click extends. The active-cell outline and selection tint change background only.

- [ ] **Step 1: Write failing tests**: `useCopyPrefs` default TSV + headers, persists, ignores junk. `copyCells` fetches only truncated cells, at most 4 concurrently, `unfetchable truncated cells copy their preview with a toast` (`unfetched` counted when the result lacks the PK or the fetch rejects). Grid: shift-click builds a cell range; gutter click selects a row; ⌘C calls `onCopy`; header context menu offers the two items and `Copy column names` gets the selected column indexes; ⌘A selects all.
- [ ] **Step 2: Run** `npm test -w client -- ResultGrid copyCells useCopyPrefs` → FAIL.
- [ ] **Step 3: Implement.** Selection is in view (sorted) coordinates; map rows back through the current sort order before copying.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): copy selections in DataGrip-style formats`.

### Task 3: Export writers

**Files:**
- Modify: `package.json` (root: `"exceljs": "^4"`), `package-lock.json`
- Create: `server/src/services/db/export/writers.ts`
- Test: `server/src/services/db/export/writers.test.ts`

**Interfaces:**
- Produces (shared, in `shared/src/types.ts`):
```ts
export type DbExportFormat = 'csv' | 'tsv' | 'json' | 'jsonl' | 'sql' | 'markdown' | 'xlsx';
export interface DbExportOptions { format: DbExportFormat; delimiter: string; quote: string; headers: boolean; nullAs: 'empty' | 'NULL'; dates: 'asIs' | 'iso' }
```
- Produces (server): `XLSX_MAX_ROWS = 1048575`; `interface ExportWriter { begin(columns: DbResultColumn[]): Promise<void>; row(cells: (string | number | null | Buffer)[]): Promise<void>; end(): Promise<void>; abort(): Promise<void> }`; `openWriter(path: string, opts: DbExportOptions): ExportWriter` — text formats over `fs.createWriteStream` awaiting `drain` when `write` returns false; XLSX via `new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useStyles: false, useSharedStrings: false })`, `addRow(...).commit()`; `abort` destroys the stream and unlinks the file; `row` past `XLSX_MAX_ROWS` rejects with the XLSX message. Escaping for csv/tsv/markdown/sql/json matches Task 1's rules (server copy; values arrive full here, binary as `Buffer`).
- `delimiter`/`quote` validation: exactly one character, not a newline; else the route answers 400 (Task 4).

- [ ] **Step 1: Write failing tests** (temp dir): each text format's exact output for a 3-row fixture with NULL, `,`, `"`, tab, newline, binary and a numeric column — `writers escape the same way as copy` (same expected strings as Task 1's tests for csv/tsv/markdown/sql); `nullAs: 'NULL'`; `dates: 'iso'` turns `'2024-01-02 03:04:05.123'` into `'2024-01-02T03:04:05.123'` only for DATE/DATETIME/TIMESTAMP columns; JSON is valid JSON (array) and JSONL one object per line; XLSX opens back with `ExcelJS.Workbook().xlsx.readFile` with the same cell values; `abort` removes the file; the XLSX row cap rejects at `XLSX_MAX_ROWS + 1` (test with an injected lower cap).
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/export/writers.test.ts` → FAIL.
- [ ] **Step 3: Implement**; `npm install` the root dep.
- [ ] **Step 4: Run** → PASS; `npm run check:deps` → PASS.
- [ ] **Step 5: Commit** `feat(db): streaming export writers incl. XLSX`.

### Task 4: `ExportService`, routes, Electron save dialog

**Files:**
- Modify: `server/src/services/db/drivers/types.ts`, `server/src/services/db/drivers/mysql.ts` (`DbRowSink.row` may return a Promise: the session pauses the connection until it settles)
- Create: `server/src/services/db/export/ExportService.ts`, `electron/src/dbExport.ts`
- Modify: `server/src/routes/databases.ts`, `server/src/middleware/bodyParsers.ts` (`SELF_PARSED` entries gain an optional `pattern: RegExp`; add `{ method: 'POST', pattern: /^\/api\/databases\/[A-Za-z0-9-]{1,64}\/exports$/ }` so only that route skips the 1 MB parser), `server/src/services/db/dbWiring.ts`, `server/src/index.ts` (`setDbExportHost`), `electron/src/main.ts`
- Test: `server/src/services/db/export/ExportService.test.ts`, `server/src/routes/databases.test.ts`, `server/src/middleware/bodyParsers.test.ts`, `server/src/services/db/drivers/mysql.test.ts`, `electron/src/dbExport.test.ts`

**Interfaces:**
- Produces (shared):
```ts
export type DbExportScope = 'rows' | 'whole';   // 'rows' = selection or loaded rows, sent in the body
export interface DbExportRequest {
  options: DbExportOptions; scope: DbExportScope; confirmed?: boolean;
  /** Suggested file name without extension, e.g. the table or "result". */
  name: string;
  /** scope 'rows' */ columns?: DbResultColumn[]; rows?: DbCell[][];
  /** scope 'whole' */ source?: { tabId: string; runId: string; index: number };
}
export interface DbExportStatus { id: string; state: 'running' | 'done' | 'error' | 'cancelled'; rows: number; fileName: string; error?: string; truncatedCells?: number }
export type DbExportStart = { canceled: true } | DbExportStatus;
```
- Produces (server):
  - `interface DbExportHost { pickSavePath(o: { defaultName: string; extension: string }): Promise<string | null>; reveal(path: string): void }`; `setDbExportHost(h: DbExportHost)` exported from `server/src/index.ts`.
  - `class ExportService { constructor(deps: { driver: Pick<DbDriver, 'openSession'>; resolve; dataSource; host: () => DbExportHost | undefined; statementOf: ConsoleService['statementOf']; fetchCell: (dataSourceId: string, req: DbCellRequest) => Promise<DbCellValue | null>; kill; openWriter?: typeof openWriter; timeoutMs?: number }); start(dataSourceId: string, req: DbExportRequest): Promise<DbExportStart>; status(id: string): DbExportStatus | null; cancel(id: string): Promise<boolean>; reveal(id: string): boolean; closeForDataSource(id: string): Promise<void>; closeAll(): Promise<void> }` — `start` validates, opens the dialog (`defaultName` = sanitized `name` + extension), resolves as soon as writing begins; finished statuses are kept 10 min.
  - `dbExportDialogOptions(defaultName: string, extension: string, documentsDir: string): Electron.SaveDialogOptions` in `electron/src/dbExport.ts` (title `Export Data`, `defaultPath` in Documents, one filter for the extension). `main.ts` calls `server.setDbExportHost({ pickSavePath: (o) => dialog.showSaveDialog(BrowserWindow.getFocusedWindow() ?? undefined, …).then(r => r.canceled ? null : r.filePath ?? null), reveal: (p) => shell.showItemInFolder(p) })`, serializing concurrent dialogs like `setPickFolderFn`.
- Routes (gated like the rest; static before `/:id…`):
  - `POST /:id/exports` (32 MB own parser) → 201 `DbExportStatus` | 200 `{ canceled: true }` | 400 (bad options/scope/rows shape) | 404 | 409 `{ error: 'Confirm the export first.', confirm: true }` for `whole` on a prod source without `confirmed` | 409 `This result is out of date. Run it again.` when `statementOf` is null | 501 `Export needs the Argus app.` without a host.
  - `GET /exports/:exportId` → `DbExportStatus` (404 unknown); `DELETE /exports/:exportId` → 204; `POST /exports/:exportId/reveal` → 204 / 404.
  - `PUT /:id`, `DELETE /:id`, `POST /:id/disconnect` also `exports.closeForDataSource(id)`; beta off and `shutdownServer` → `exports.closeAll()`.
- Whole scope: own session `openSession(opts, { maxExecutionMs: 600000, readOnly: ds.readOnly })`, runs the `statementOf` SQL/params with a sink that awaits `writer.row` (backpressure), timer `EXPORT_TIMEOUT_MS` → kill + `error` `Stopped after 10 min (export timeout).`; then closes the session. Rows scope: writes the body rows, completing `truncated` `DbCellLong` cells via `fetchCell` when the columns carry that table's PK, else writing the preview and counting `truncatedCells`.

- [ ] **Step 1: Write failing tests**: driver — a sink returning a pending Promise pauses the connection and resumes after it resolves. `ExportService` (fake host, driver, writer): dialog cancelled → `{ canceled: true }` and nothing opened; whole scope runs on a new session with `maxExecutionMs: 600000` and closes it after; status counts rows; `cancel kills and removes the file` (writer `abort` called, state `cancelled`, session closed); `write failure removes the partial file` (writer `row` rejects with ENOSPC → `error` state with the message, `abort` called, session closed); timeout (`timeoutMs: 20`); `closeAll cancels running exports`; rows scope fills a truncated cell by PK and counts an unfetchable one; no path in any `DbExportStatus` (only `fileName`, the base name). Routes: exposure/flag tests extended to the four new routes; prod `whole` without `confirmed` → 409 `confirm`; 501 without a host; a 2 MB body accepted on `POST /:id/exports` while other routes keep the 1 MB limit (`bodyParsers.test.ts`); bad delimiter → 400. Electron: `dbExportDialogOptions`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="export|bodyParsers|databases"` and `npm run test:electron` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): server-side export to a file chosen in the save dialog`.

### Task 5: Export UI

**Files:**
- Create: `client/src/app/database/ExportSheet.tsx`, `client/src/app/database/useDbExport.ts`
- Modify: `client/src/app/database/ResultsPanel.tsx`, `client/src/app/database/ResultGrid.tsx` (context menu `Export…`), `client/src/services/api.ts` (`startDbExport(id, req): Promise<DbExportStart>`, `getDbExport(exportId): Promise<DbExportStatus>`, `cancelDbExport(exportId): Promise<void>`, `revealDbExport(exportId): Promise<void>`), `client/src/index.css`
- Test: `client/src/app/database/ExportSheet.test.tsx`, `client/src/app/database/useDbExport.test.ts`

**Interfaces:**
- Produces: `useDbExport(dataSource: DataSourceView): { active: DbExportStatus | null; start(req: DbExportRequest): Promise<void>; cancel(): Promise<void> }` — polls every 500 ms while `running`, stops on unmount; a 409 `confirm` answer is surfaced as `needsConfirm` for the caller. `<ExportSheet isOpen hasSelection loadedRows prod onExport(req) onCancel />`.

UI decisions: `Export…` in the results toolbar and the grid context menu opens the sheet: Format select (CSV, TSV, JSON, JSON lines, SQL INSERT, Markdown, XLSX), Scope radio `Selection` (disabled without one) / `Loaded rows (N)` / `Whole result` (hint: `Runs the statement again and writes every row on the server.`), `Include headers`, `NULL as` (`Empty` / `NULL`), `Dates` (`As stored` / `ISO 8601`), and for CSV `Delimiter` and `Quote` (one character each). Exporting the whole result of a prod source first shows an `AlertSheet`: title `Export the whole result from <data source>?`, message `This runs the statement again on <data source>, which can be a heavy query.`, confirm `Export`. While running, the results footer shows `Exporting… 12,345 rows` and a `Cancel` button; done → toast `Exported 12,345 rows to <fileName>` with action `Reveal in Finder`; `truncatedCells > 0` adds `N values were written cut at 64 KB.`; error → `toastError`; cancelled → no toast.

- [ ] **Step 1: Write failing tests**: sheet builds the request for each scope (selection → the selected block's columns and rows; loaded → all rows; whole → `source` with the store's run and index); CSV-only fields only for CSV; prod whole asks first and only then calls `startDbExport` with `confirmed: true`; `useDbExport` polls until `done`, shows the toast with Reveal (calls `revealDbExport`), stops polling on unmount, Cancel calls `cancelDbExport`; `{ canceled: true }` (dialog dismissed) does nothing.
- [ ] **Step 2: Run** `npm test -w client -- ExportSheet useDbExport` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run verify` → PASS.
- [ ] **Step 5: Manual check** in `npm run dev` (Electron), test source: select a range and ⌘C → pastes as a table in Numbers/Sheets; switch to SQL INSERT and copy two rows; a JSON cell over 64 KB copies in full; Export… → Whole result of `SELECT * FROM links` as CSV → save dialog → progress → Reveal in Finder opens the file; Cancel mid-way removes the file; XLSX of 1 000 rows opens in Numbers; on a prod-colored source Whole result asks first.
- [ ] **Step 6: Commit** `feat(db): export sheet with progress, cancel and reveal`.
