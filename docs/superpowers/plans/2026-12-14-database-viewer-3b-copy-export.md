# Database viewer — Plan 3b: Copy and export

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the read-only results grid from Plan 3a, select cells / rows / columns and copy them in a DataGrip-style format (TSV default), and export a selection, the loaded rows or the whole result to a file chosen in the native save dialog — the whole result streamed on the server straight to disk with progress and Cancel.

**Architecture:** Client: a pure selection model and pure copy formatters; the grid toolbar holds the copy format and an Export… sheet. Server: streaming format writers (CSV/TSV/JSON/JSON lines/SQL INSERT/Markdown/XLSX) and an `ExportService` that either writes rows the renderer sent (selection / loaded) or re-runs the statement on its own connection (whole result, 10-min timeout). The file path comes only from a save dialog that Electron main injects into the server (`setDbExportHost`, same pattern as `setPickFolderFn`); the renderer never sends or receives a path. Progress is polled over REST.

**Tech Stack:** React + Vitest, Express, node:test (+tsx), `mysql2` session from Plan 3a, `exceljs` streaming `WorkbookWriter` (new **root** dependency), Electron `dialog.showSaveDialog` / `shell.showItemInFolder`.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — "Results grid and CRUD" → **Copy** and **Export to file** bullets; "Large-result protection"; "Agent access" (enforced server-side, which Task 0 makes true for the local REST API and sockets). Requires Plan 3a (`2026-12-14-database-viewer-3a-consoles-grid.md`): `DbCell`, `DbResultColumn`, `ResultGrid`, `ResultsPanel`, `RunStore`, `ConsoleService.statementOf`, `DbSession`, `fetchCellValue`, `quoteIdent`, `limits.ts`. Cross-plan pre-flight rulings G1–G18 (`.superpowers/sdd/xplan/preflight-3b-4-5-6.md`) are binding; this plan carries G2 (Task 0), G4, G5, G6, G7, G8, G9, G13 and G14.

## Global Constraints

- Everything in Plan 3a's Global Constraints holds.
- **Renderer-only gate (Task 0, ruling G2):** every `/api/databases*` route and every `db:*` socket event requires the per-launch renderer secret, **in addition to** the exposure check (exposure 403 → renderer-secret 403 → beta 404). The secret is minted by Electron main, handed to the renderer only through the preload (`ipcRenderer.sendSync`, trusted main frame only), given to the server in-process (`setDbRendererSecret`), and **never** written to `process.env`, a spawned session's env, a file, a log or a response. `/mcp` is untouched (its own HMAC token). Every later plan's new DB route or `db:*` event inherits the gate by being mounted under the same router / socket handler; none adds its own.
- **`?` and identifiers (ruling G4):** mysql2's client-side `?` substitution ignores quotes and backticks. Never pass `params` to a mysql2 `query()` / `session.run` whose SQL holds an identifier built by `quoteIdent` from a name that could contain `?`. Argus-composed SQL inlines `LIMIT` / `OFFSET` as integers the server checked (`Number.isSafeInteger(n) && n >= 0`) and carries `params: []`. Exports never add a `?` (Task 4). The 3a code (table page `OFFSET ?`, `fetchCellValue`) is fixed separately: `fetchCellValue` refuses (`no-key`) a schema, table or column name containing `?`.
- **One driver (ruling G1):** every DB-opening service gets its driver from `createDbWiring`'s single `driver` (the same object `ConnectionManager` and `ConsoleService` get). `ExportService` is built inside `createDbWiring`, never in `index.ts` with `mysqlDriver`. Plan 5 wraps that one driver with the tunnel.
- `npm run verify` is green before **every** code commit, and the implementer commits (ruling G9, the 3a practice).
- **Path rule:** no route, event or IPC takes a file path from the renderer; no response carries one (only the base name). The path comes from `dialog.showSaveDialog` in Electron main via the injected host.
- `exceljs` goes in the **root** `package.json` (server runtime dep); `npm run check:deps` must pass.
- Whole-result export: its own connection (never the console's, never the metadata pool), **always opened `readOnly: true`** whatever the data source's setting (ruling G6: `statementOf` serves reads only, and the READ ONLY session is the backstop against side-effect functions re-running, F19), `SET SESSION max_execution_time = 600000`, client-side timeout `EXPORT_TIMEOUT_MS = 600000`, cancellable; on a prod-colored source the client asks first and the server requires `confirmed: true`.
- **Copy and selection export take loaded rows only** (ruling G14): the selection is clamped to the loaded row count, so rows Plan 4 adds to the grid are never copied or exported. A grid whose order comes from the server reports the identity order (`onSortChange(null)`).
- **Clipboard through DOM events, not keydown** (ruling G7): the Electron Edit menu roles `copy` / `selectAll` own ⌘C / ⌘A, so the grid copies in its `copy` event handler and treats ⌘A through both keydown and the `selectAll` role's effect; both are verified in real Electron over CDP (memory: live renderer debugging), since jsdom can't see menu accelerators.
- **Close order** (ruling G5): beta off and `shutdownServer` close consoles, then connections, then `exports.closeAll()`. Later plans append `changes.closeAll()` (Plan 4), `agent.closeAll()` (Plan 6) and, last, `tunnels.closeAll()` (Plan 5).
- Export body (selection / loaded rows) route parses its own JSON with a **32 MB** limit and is listed in `SELF_PARSED` (`server/src/middleware/bodyParsers.ts`).
- Copy formats: TSV (default), CSV, JSON, Markdown, SQL INSERT, SQL UPDATE (only when every PK column of the result's single table is in the result), One row per line. "Copy with headers" toggle (default on). Format and toggle persist in localStorage `argus.dbCopy` (global, not per window).
- Export formats: CSV, TSV, JSON (array), JSON lines, SQL INSERT, Markdown, XLSX. Options: delimiter and quote character (CSV), headers, NULL as empty or `NULL`, dates as stored or ISO 8601.

## Decisions this plan makes (spec left them open)

- **Selection and loaded-rows exports send the rows from the renderer** (they are already there); the server completes truncated cells by primary key with `fetchCellValue`, and counts the cells it could not complete (`truncatedCells`), which the done toast reports. Whole result re-runs the statement of that run (`statementOf`) — never SQL from the request.
- **Progress is polled** (`GET /exports/:id`, every 500 ms) rather than a new socket event: REST is already exposure-gated and renderer-gated (Task 0), and nothing payload-bearing travels.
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
6. **A local process that isn't the Argus window** (an agent in a session, `curl` from a terminal) reaching `/api/databases*` or `db:*` on loopback with no password set — refused before the beta check, and the secret is in no session's env. (Task 0 tests `every route refuses a request without the renderer secret`, `db events refuse a socket without the renderer secret`, `the secret never reaches a session's env`.)

---

### Task 0: Renderer-only gate on DB routes and socket events (ruling G2)

Why: the local REST API and sockets accept any process on this Mac when no password is set, and every session gets `ARGUS_PORT`. Without this gate an agent can `PUT /api/databases/:id` (turn off `readOnly`, change `color`, raise Plan 6's `agentAccess`), or send `db:run` / `POST /changes` with `confirmed: true`, bypassing the prod `AlertSheet`, the stricter-wins rule and Plan 6's approval card. Plans 4 and 6 rely on this task; Plan 6 does not add the gate again.

**Files:**
- Create: `server/src/middleware/dbRendererGate.ts`, `electron/src/dbRendererSecret.ts`
- Modify: `server/src/routes/databases.ts` (`DatabaseRouteDeps.rendererGate`, the `router.use` gate), `server/src/socket/handler.ts` (record `dbRenderer` at handshake; join `DB_LOCAL_ROOM` only with it), `server/src/socket/dbHandler.ts` (`DbSocketDeps.rendererGate`; refusing handlers), `server/src/index.ts` (one gate, `setDbRendererSecret` export, passed to routes and socket deps), `electron/src/main.ts` (mint, `server.setDbRendererSecret` before `startServer()`, sync IPC `db:renderer-secret`), `electron/src/preload.ts` (`electronDbAuth` bridge), `client/src/utils/platform.ts` (`ElectronDbAuthBridge`, `electronDbAuth?` on `Window`), `client/src/services/api.ts` (`authFetch` header), `client/src/hooks/useSocket.ts` (handshake `auth`)
- Test: `server/src/middleware/dbRendererGate.test.ts`, `server/src/routes/databases.test.ts`, `server/src/socket/dbHandler.test.ts`, `server/src/socket/handler.test.ts`, `server/src/services/SessionManager.runMode.test.ts`, `electron/src/dbRendererSecret.test.ts`, `client/src/services/api.databases.test.ts`, `client/src/hooks/useSocket.reconnect.test.ts`

**Interfaces:**
- Produces (server, `middleware/dbRendererGate.ts`):
```ts
/** Request header the Argus window sends on /api/databases* requests. */
export const DB_SECRET_HEADER = 'x-argus-db-secret';
export const RENDERER_ONLY = 'Databases only answer the Argus app window.';
export interface DbRendererGate {
  /** True when `presented` equals the per-launch secret (constant-time). With no secret set: false when
   *  embedded in Electron (fail closed until main hands it over), true in plain-node dev:web (documented residual). */
  allows(presented: unknown): boolean;
}
export function createDbRendererGate(opts: { embedded: boolean }): DbRendererGate & {
  /** Once per process; a second call, or a string under 32 chars, throws. Never logs, never touches process.env. */
  setSecret(secret: string): void;
};
```
- Produces (server, `index.ts`): `const dbRendererGate = createDbRendererGate({ embedded: !!process.versions.electron })`; `export function setDbRendererSecret(secret: string): void` (calls `dbRendererGate.setSecret`). `createDatabaseRoutes({ …, rendererGate: dbRendererGate })`; `setupSocketHandler(…, { db: { …, rendererGate: dbRendererGate } })`.
- Produces (routes): `DatabaseRouteDeps.rendererGate: Pick<DbRendererGate, 'allows'>` (required). The existing `router.use` becomes: exposed → 403 `Databases are only available on this Mac.`; `!rendererGate.allows(req.headers[DB_SECRET_HEADER])` → 403 `{ error: RENDERER_ONLY }`; beta off → 404; then the `ready()` calls.
- Produces (sockets): `DbSocketDeps.rendererGate: Pick<DbRendererGate, 'allows'>`. In `setupSocketHandler`'s `io.use`, `SocketAuthData` gains `dbRenderer?: boolean` = `opts.db?.rendererGate.allows(socket.handshake.auth?.dbSecret) === true` (the secret itself is not stored on the socket). On connection, a socket joins `DB_LOCAL_ROOM` only when `exposedRequest === false && dbRenderer === true` (so `db:changed`, and Plan 6's `db:agent-activity`, reach only the window). `attachDbSocketHandlers`: exposed → attach nothing (as today); local without `dbRenderer` → `db:run` / `db:fetch-more` ack `{ ok: false, error: RENDERER_ONLY }`, `db:cancel` is ignored, and `consoles` is never called; with it → today's handlers, each of which also re-checks `socket.data.dbRenderer === true` first.
- Produces (electron, `dbRendererSecret.ts`, pure and unit-tested): `mintDbRendererSecret(): string` (`randomBytes(32).toString('base64url')`, 43 chars); `answerDbRendererSecret(e: IpcSenderLike, trusted: (e: IpcSenderLike) => boolean, secret: string): string | null` (the secret only for `trusted(e)`, else null).
- `main.ts`: `const dbRendererSecret = mintDbRendererSecret()` at module scope; `server.setDbRendererSecret(dbRendererSecret)` right after `setSecretBackend`, before `startServer()`; `ipcMain.on('db:renderer-secret', (e) => { e.returnValue = answerDbRendererSecret(e, trusted, dbRendererSecret); })` registered next to `trusted`'s definition, before the first window is created. The secret goes nowhere else: not `process.env`, not a window URL or query string, not `additionalArguments`, not a log line.
- Preload: `contextBridge.exposeInMainWorld('electronDbAuth', { secret: (() => { try { const s = ipcRenderer.sendSync('db:renderer-secret'); return typeof s === 'string' ? s : undefined; } catch { return undefined; } })() })` (read once at preload time, the `launch:scheme` pattern). Plan 5's `electronDatabases` bridge is a separate key.
- Client: `platform.ts` `export interface ElectronDbAuthBridge { readonly secret?: string }`. `api.ts` exports `dbSecret(): string | undefined` (`window.electronDbAuth?.secret`); `authFetch` sets `X-Argus-Db-Secret` only when the URL's path starts with `/api/databases` and a secret exists (it never travels on other routes). `useSocket.ts` builds the handshake through one helper `socketAuth(): { token?: string; dbSecret?: string }`, used by both `getSocket` and `reconnectSocket`.
- Residuals (write them in the `dbRendererGate.ts` header comment): a local process can still edit `server/data/datasources.json` on disk or script the UI; `dev:web` (plain node, no Electron) runs with the gate open and is a developer-only surface.

- [ ] **Step 1: Write failing tests**:
  - `dbRendererGate.test.ts`: embedded with no secret set → `allows('anything')` false; not embedded with no secret → true; after `setSecret(S)`: `allows(S)` true, and false for `undefined`, `''`, a non-string (`['S']`, `{}`), a same-length wrong string and a longer/shorter string (no throw from `timingSafeEqual` on unequal lengths); `setSecret` twice throws; `setSecret('short')` throws; `the secret never reaches process.env` — after `setSecret(S)`, no value of `process.env` equals or contains `S`.
  - `databases.test.ts`: the shared `call` helper sends the right `x-argus-db-secret` by default (the route deps get `rendererGate: createDbRendererGate({ embedded: true })` with a set secret). New `every route refuses a request without the renderer secret`: for every entry of `ROUTES` from loopback, no Authorization header (no password set), header missing → 403 `{ error: RENDERER_ONLY }`; a wrong header → 403; and no pool opened, no service write, no `db:changed`. `exposure is checked before the renderer gate` (exposed + right secret → 403 with the exposure message). `the renderer gate is checked before the flag` (beta off, no secret → 403, not 404).
  - `dbHandler.test.ts`: `db events refuse a socket without the renderer secret` — a local socket (`exposedRequest: false`, `dbRenderer: false`): `db:run` and `db:fetch-more` ack `{ ok: false, error: RENDERER_ONLY }`, `db:cancel` makes no call, the fake `consoles` records no call; with `dbRenderer: true` the existing tests pass unchanged.
  - `handler.test.ts`: a loopback socket whose handshake has no `dbSecret` connects (sessions still work) but is not in `DB_LOCAL_ROOM`; with the right `dbSecret` it joins it.
  - `SessionManager.runMode.test.ts`: `the secret never reaches a session's env` — with a gate holding secret `S` (and `process.env` checked before and after), a created Claude session's captured spawn options (`extraEnv`) and `process.env` contain no value equal to or containing `S`.
  - `dbRendererSecret.test.ts`: `mintDbRendererSecret` gives 43 base64url chars and differs per call; `answerDbRendererSecret` returns the secret for a trusted main frame and null for a subframe or a foreign origin; source guard — `main.ts` calls `setDbRendererSecret(` and no line of `main.ts` or `window.ts` assigns `process.env` from, or puts in a URL, the identifier `dbRendererSecret`.
  - `api.databases.test.ts`: with `window.electronDbAuth = { secret: 'S' }`, a `/api/databases/x` request carries `X-Argus-Db-Secret: S` and a `/api/sessions` request does not; without the bridge no header is sent.
  - `useSocket.reconnect.test.ts`: the handshake `auth` carries `dbSecret` when the bridge has one, also after `reconnectSocket()`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="renderer|databases|dbHandler|handler|runMode"`, `npm run test:electron`, `npm test -w client -- api.databases useSocket` → FAIL.
- [ ] **Step 3: Implement.** Compare with `timingSafeEqual` on equal-length buffers (unequal length → false). Keep `isExposedRequest` exactly as it is: the gate is an extra check, never a replacement.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS. **Manual check in real Electron** (`npm run dev`, beta on): the Databases surface loads, a console runs, and from a terminal inside an Argus session `curl -s http://127.0.0.1:5403/api/databases` answers 403 `Databases only answer the Argus app window.`; `env | grep -i argus` in that session shows no secret.
- [ ] **Step 5: Commit** `feat(db): renderer-only gate on database routes and socket events`.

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

- [ ] **Step 1: Write failing tests**: `selectedBlock` for each kind, reversed anchors, clamping (`rowCount` is the **loaded** row count: a selection reaching past it — Plan 4's added rows — is clamped, ruling G14). `escaping round-trips through papaparse`: CSV and TSV of `['a,b', 'q"q', 'l1\nl2', 't\tt', '', null]` parse back (papaparse, delimiter per format) to the same strings with NULL → `''`. Headers on/off. Markdown escapes `|` and newlines. JSON duplicate names. `sql formats quote identifiers and values` (`` we`ird `` table, `O'Brien`, backslash, NULL, binary, numeric string `'9007199254740993'` unquoted for a numeric column, quoted for a text one). `canCopyAsUpdate` false for a join (two tables) or without a PK column. `columnNames`.
- [ ] **Step 2: Run** `npm test -w client -- gridSelection copyFormats` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS (ruling G9).
- [ ] **Step 5: Commit** `feat(db): grid selection model and copy formats`.

### Task 2: Copy in the grid

**Files:**
- Modify: `client/src/app/database/ResultGrid.tsx`, `client/src/app/database/ResultsPanel.tsx`, `client/src/index.css`
- Create: `client/src/app/database/useCopyPrefs.ts`, `client/src/app/database/copyCells.ts`
- Test: `client/src/app/database/ResultGrid.test.tsx`, `client/src/app/database/copyCells.test.ts`, `client/src/app/database/useCopyPrefs.test.ts`

**Interfaces:**
- Consumes: Task 1; `api.fetchDbCell`; `ResultGrid` props from Plan 3a gain `selection: GridSelection | null`, `onSelectionChange(s: GridSelection | null)`, `onCopy()`, `onCopyColumnNames(cols: number[])`.
- Produces: `useCopyPrefs(): { format: CopyFormat; headers: boolean; setFormat(f): void; setHeaders(b): void }` (localStorage `argus.dbCopy`, invalid stored values → defaults); `copyCells(input: { dataSourceId: string; columns: DbResultColumn[]; rows: DbCell[][] /* already the selected block, unsorted values */ ; format: CopyFormat; headers: boolean }, fetchCell = api.fetchDbCell): Promise<{ text: string; unfetched: number }>` — fills `DbCellLong` values with `truncated: true` by PK (4 at a time; a binary value becomes `{ binaryHex }`), leaves the preview when not fetchable or the fetch fails, counts those.

UI decisions: the results toolbar gets a `Copy as` menu button showing the current format (`TSV`, `CSV`, `JSON`, `Markdown`, `SQL INSERT`, `SQL UPDATE` (disabled with tooltip `Needs the table’s primary key in the result` when `canCopyAsUpdate` is false), `One row per line`) and a `Copy with headers` checkbox item. ⌘C in the grid copies the selection (no selection → the active cell) from the grid's DOM **`copy` event** (ruling G7: the Edit menu `copy` role owns ⌘C in Electron and fires `copy` on the focused element, keydown may never arrive): when no truncated cell needs fetching the handler calls `preventDefault()` and sets `clipboardData.setData('text/plain', text)` synchronously; otherwise it calls `preventDefault()`, fetches, then writes with `navigator.clipboard.writeText`. ⌘A selects all loaded rows through keydown **and** through the `selectAll` role's effect (a `selectstart` / `selectionchange` inside the focused grid is turned into `{ kind: 'all' }` and the native text selection cleared); while fetching full values a muted `Copying…` shows in the footer; `unfetched > 0` → toast `Some values were copied cut at 64 KB: they can’t be looked up without a primary key.` The column header context menu: `Copy column name` / `Copy column names` (selected columns, else that one), `Select column`. Gutter click selects a row, shift-click extends. The active-cell outline and selection tint change background only.

- [ ] **Step 1: Write failing tests**: `useCopyPrefs` default TSV + headers, persists, ignores junk. `copyCells` fetches only truncated cells, at most 4 concurrently, `unfetchable truncated cells copy their preview with a toast` (`unfetched` counted when the result lacks the PK, a name holds `?` (G4), or the fetch rejects). Grid: shift-click builds a cell range; gutter click selects a row; `copy uses the DOM copy event` — a dispatched `ClipboardEvent('copy')` on the focused grid calls `onCopy`, is `defaultPrevented`, and (no truncated cell) puts the TSV in `clipboardData` synchronously; a keydown ⌘C alone is not required to copy; header context menu offers the two items and `Copy column names` gets the selected column indexes; ⌘A selects all, and so does a dispatched `selectstart` inside the focused grid; `copy takes loaded rows only` — a selection reaching past the loaded rows copies only loaded rows; `server order is the identity` — with `onSortChange(null)` rows map 1:1 (ruling G14).
- [ ] **Step 2: Run** `npm test -w client -- ResultGrid copyCells useCopyPrefs` → FAIL.
- [ ] **Step 3: Implement.** Selection is in view (sorted) coordinates; map rows back through the current sort order before copying (a null order is the identity). Copy reads `rows` (loaded rows) only.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS (ruling G9). **Manual check in real Electron over CDP** (`npm run dev`, remote debugging 9222, memory: live renderer debugging): with the grid focused, Edit ▸ Copy and ⌘C both put the selection on the clipboard; ⌘A and Edit ▸ Select All select every loaded row. jsdom can't see menu accelerators, so this step is required.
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
- Test: `server/src/services/db/export/ExportService.test.ts`, `server/src/routes/databases.test.ts`, `server/src/middleware/bodyParsers.test.ts`, `server/src/services/db/drivers/mysql.test.ts`, `server/src/services/db/dbWiring.test.ts`, `electron/src/dbExport.test.ts`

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
  - `class ExportService { constructor(deps: { driver: Pick<DbDriver, 'openSession'> /* the wiring's single driver (G1) */; resolve; dataSource; host: () => DbExportHost | undefined; statementOf: ConsoleService['statementOf']; fetchCell: (dataSourceId: string, req: DbCellRequest) => Promise<DbCellValue | null>; kill; openWriter?: typeof openWriter; timeoutMs?: number }); start(dataSourceId: string, req: DbExportRequest): Promise<DbExportStart>; status(id: string): DbExportStatus | null; cancel(id: string): Promise<boolean>; reveal(id: string): boolean; closeForDataSource(id: string): Promise<void>; closeAll(): Promise<void> }` — `start` validates, opens the dialog (`defaultName` = sanitized `name` + extension), resolves as soon as writing begins; finished statuses are kept 10 min.
  - `dbExportDialogOptions(defaultName: string, extension: string, documentsDir: string): Electron.SaveDialogOptions` in `electron/src/dbExport.ts` (title `Export Data`, `defaultPath` in Documents, one filter for the extension). `main.ts` calls `server.setDbExportHost({ pickSavePath: (o) => dialog.showSaveDialog(BrowserWindow.getFocusedWindow() ?? undefined, …).then(r => r.canceled ? null : r.filePath ?? null), reveal: (p) => shell.showItemInFolder(p) })`, serializing concurrent dialogs like `setPickFolderFn`.
- Routes (gated like the rest; static before `/:id…`):
  - `POST /:id/exports` (32 MB own parser) → 201 `DbExportStatus` | 200 `{ canceled: true }` | 400 (bad options/scope/rows shape) | 404 | 409 `{ error: 'Confirm the export first.', confirm: true }` for `whole` on a prod source without `confirmed` | 409 `This result is out of date. Run it again.` when `statementOf` is null | 501 `Export needs the Argus app.` without a host.
  - `GET /exports/:exportId` → `DbExportStatus` (404 unknown); `DELETE /exports/:exportId` → 204; `POST /exports/:exportId/reveal` → 204 / 404.
  - `DELETE /:id` and `POST /:id/disconnect` also `exports.closeForDataSource(id)`. **`PUT /:id` closes the pool, the consoles' sessions and the exports only when a connection field or `readOnly` changes** (ruling G13, extends the 3a final-wave minor): `export function needsReconnect(before: DataSource, after: DataSource, body: DataSourceInput): boolean` in `routes/databases.ts` is true when `host`, `port`, `user`, `database`, `options`, `ssh` (deep-equal) or `readOnly` differ, or the body carries `password` or `sshPassphrase` (any value, `''` included). `name`, `color` and (Plan 6) `agentAccess` never close anything; `db:changed` is emitted either way.
  - Built in `createDbWiring` (`exports` on its result) from the wiring's single `deps.driver` — the same object `ConnectionManager` and `ConsoleService` get (ruling G1; Plan 5 wraps that one driver, and its test `each service is tunneled` covers exports). `kill` is the wiring's one `kill` const (hoist the inline lambda now; Plan 6 reuses it). `applyBeta` (beta off) and `shutdownServer` close consoles, then connections, then `exports.closeAll()` (ruling G5).
- Whole scope: own session `openSession(opts, { maxExecutionMs: 600000, readOnly: true })` — **always** READ ONLY (ruling G6) — runs the `statementOf` SQL with **`params: []`** (ruling G4: a non-empty `params` from `statementOf` is refused as `This result is out of date. Run it again.`; table bases are unpaged and carry none) with a sink that awaits `writer.row` (backpressure), timer `EXPORT_TIMEOUT_MS` → kill + `error` `Stopped after 10 min (export timeout).`; then closes the session. Rows scope: writes the body rows, completing `truncated` `DbCellLong` cells via `fetchCell` when the columns carry that table's PK, else writing the preview and counting `truncatedCells` (a `?` in the schema, table or column name makes `fetchCellValue` refuse, which counts the same way, G4). The renderer sends loaded rows only (G14).

- [ ] **Step 1: Write failing tests**: driver — a sink returning a pending Promise pauses the connection and resumes after it resolves. `ExportService` (fake host, driver, writer): dialog cancelled → `{ canceled: true }` and nothing opened; `whole export opens READ ONLY` — whole scope runs on a new session with `{ maxExecutionMs: 600000, readOnly: true }` even for a source with `readOnly: false`, and closes it after; `whole export adds no params` — the session's `run` gets `params: []` for a table tab whose table is named `` a?b `` (statementOf base `` SELECT * FROM `s`.`a?b` ``), and a `statementOf` answer with params → 409 out of date; status counts rows; `cancel kills and removes the file` (writer `abort` called, state `cancelled`, session closed); `write failure removes the partial file` (writer `row` rejects with ENOSPC → `error` state with the message, `abort` called, session closed); timeout (`timeoutMs: 20`); `closeAll cancels running exports`; rows scope fills a truncated cell by PK and counts an unfetchable one; no path in any `DbExportStatus` (only `fileName`, the base name). Routes: the four new routes join `ROUTES`, so the exposure (403), renderer-secret (403, Task 0) and flag (404) tests cover them; `PUT only reconnects for connection fields` — a PUT changing only `name` or `color` calls neither `connections.close`, `consoles.closeForDataSource` nor `exports.closeForDataSource` (and still emits `db:changed`), while a PUT changing `host`, `readOnly`, or carrying `password: ''` calls all three; wiring (`dbWiring.test.ts`) — `beta off closes consoles, connections, then exports` (call order recorded), and `exports uses the wiring's driver` (the fake driver passed to `createDbWiring` is the one whose `openSession` the export calls); prod `whole` without `confirmed` → 409 `confirm`; 501 without a host; a 2 MB body accepted on `POST /:id/exports` while other routes keep the 1 MB limit (`bodyParsers.test.ts`); bad delimiter → 400. Electron: `dbExportDialogOptions`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="export|bodyParsers|databases|wiring"` and `npm run test:electron` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): server-side export to a file chosen in the save dialog`.

### Task 5: Export UI

**Files:**
- Create: `client/src/app/database/ExportSheet.tsx`, `client/src/app/database/useDbExport.ts`
- Modify: `client/src/app/database/ResultsPanel.tsx` (prop `dataSourceId: string` → `dataSource: DataSourceView`, ruling G8), `client/src/app/database/ConsoleTab.tsx` and `client/src/app/database/TableTab.tsx` (pass the `DataSourceView` they already hold), `client/src/app/database/ResultGrid.tsx` (context menu `Export…`), `client/src/services/api.ts` (`startDbExport(id, req): Promise<DbExportStart>`, `getDbExport(exportId): Promise<DbExportStatus>`, `cancelDbExport(exportId): Promise<void>`, `revealDbExport(exportId): Promise<void>`), `client/src/index.css`
- Test: `client/src/app/database/ExportSheet.test.tsx`, `client/src/app/database/useDbExport.test.ts`, `client/src/app/database/ResultsPanel.test.tsx`, `client/src/app/database/ConsoleTab.test.tsx`, `client/src/app/database/TableTab.test.tsx`

**Interfaces:**
- Produces: `ResultsPanel({ dataSource: DataSourceView; store })` (ruling G8; Plan 4 Task 7 consumes `dataSource.readOnly` / `color` from it; uses of `dataSourceId` inside become `dataSource.id`). `useDbExport(dataSource: DataSourceView): { active: DbExportStatus | null; start(req: DbExportRequest): Promise<void>; cancel(): Promise<void> }` — polls every 500 ms while `running`, stops on unmount; a 409 `confirm` answer is surfaced as `needsConfirm` for the caller. `<ExportSheet isOpen hasSelection loadedRows prod onExport(req) onCancel />`.

UI decisions: `Export…` in the results toolbar and the grid context menu opens the sheet: Format select (CSV, TSV, JSON, JSON lines, SQL INSERT, Markdown, XLSX), Scope radio `Selection` (disabled without one) / `Loaded rows (N)` / `Whole result` (hint: `Runs the statement again and writes every row on the server.`), `Include headers`, `NULL as` (`Empty` / `NULL`), `Dates` (`As stored` / `ISO 8601`), and for CSV `Delimiter` and `Quote` (one character each). Exporting the whole result of a prod source first shows an `AlertSheet`: title `Export the whole result from <data source>?`, message `This runs the statement again on <data source>, which can be a heavy query.`, confirm `Export`. While running, the results footer shows `Exporting… 12,345 rows` and a `Cancel` button; done → toast `Exported 12,345 rows to <fileName>` with action `Reveal in Finder`; `truncatedCells > 0` adds `N values were written cut at 64 KB.`; error → `toastError`; cancelled → no toast.

- [ ] **Step 1: Write failing tests**: `ResultsPanel` renders from a `dataSource` prop and `ConsoleTab` / `TableTab` pass theirs (G8); sheet builds the request for each scope (selection → the selected block's columns and rows, loaded rows only (G14); loaded → all loaded rows; whole → `source` with the store's run and index); CSV-only fields only for CSV; prod whole asks first and only then calls `startDbExport` with `confirmed: true`; `useDbExport` polls until `done`, shows the toast with Reveal (calls `revealDbExport`), stops polling on unmount, Cancel calls `cancelDbExport`; `{ canceled: true }` (dialog dismissed) does nothing.
- [ ] **Step 2: Run** `npm test -w client -- ExportSheet useDbExport` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run verify` → PASS.
- [ ] **Step 5: Manual check** in `npm run dev` (Electron), test source: select a range and ⌘C → pastes as a table in Numbers/Sheets; switch to SQL INSERT and copy two rows; a JSON cell over 64 KB copies in full; Export… → Whole result of `SELECT * FROM links` as CSV → save dialog → progress → Reveal in Finder opens the file; Cancel mid-way removes the file; XLSX of 1 000 rows opens in Numbers; on a prod-colored source Whole result asks first.
- [ ] **Step 6: Commit** `feat(db): export sheet with progress, cancel and reveal`.
