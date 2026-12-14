# Database viewer — Plan 3a: Query consoles and the read-only grid

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind `betaDatabase`, a console tab becomes a Monaco SQL editor that runs the statement at the cursor, the selection, or the whole script, streams each statement's result into a virtualized read-only grid (sortable loaded page, cell viewer, distinct NULL), cancels with ⎋, and persists its text; a table tab shows its rows. Large results never beachball the app (stop at 501 + `KILL QUERY`, `max_execution_time`, 64 KB cell cap, 1 MB per emit).

**Architecture:** Server: a `DbSession` per tab (one dedicated mysql2 callback-API connection, never the metadata pool) streams rows through a `ConsoleService` that classifies statements, enforces read-only / prod confirmation, encodes cells and emits `db:result` chunks to the **issuing local socket only**. `KILL QUERY` goes over the data source's metadata pool (the side connection). Console text and window ownership ("last window wins") live in a `ConsoleTextService` backed by `server/data/dbconsoles.json`. Client: a `DbRunRegistry` turns `db:result` events into per-tab `RunStore`s; `ConsoleTab` (Monaco + results) and `TableTab` render them through one `ResultGrid`.

**Tech Stack:** `mysql2` callback API (streaming `query` events, `pause`/`resume`), Socket.io acks, Express, node:test (+tsx), React + Vitest, `@monaco-editor/react`, `@tanstack/react-virtual` (already a client dep).

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — "Query consoles" (incl. "Large-result protection" 1–4), "Results grid and CRUD" (first paragraph only: sort, cell viewer, NULL), "Opening it: the sidebar" (ownership), "TLS". Plans 1–2 are done; the **code on `feat/database-viewer-3` is the authority** for existing names. Plan 3b (`2026-12-14-database-viewer-3b-copy-export.md`) adds copy and export on top of this.

## Global Constraints

- Everything from Plans 1–2 Global Constraints holds: root deps only, server/electron `import type` only from `@argus/shared`, no secret in any response / socket payload / log, exposure 403 before beta 404 on every `/api/databases/*` route, `betaDatabase` off → no route, no event handler effect, no UI, `npm run verify` green before every code commit.
- Socket DB events: handlers are attached **only** to sockets with `socket.data.exposedRequest === false`; each handler also refuses while the beta is off. Payload-bearing events (`db:result`) go to the **issuing socket** via `socket.emit`, never to a room, never `io.emit`.
- Consoles never use the metadata pool (pool-wide 30 s cap). Each console / table tab gets its own connection with `SET SESSION max_execution_time = 60000`.
- Constants (server `services/db/limits.ts`): `RESULT_PAGE = 500` (fetch stops at 501), `CELL_CAP_BYTES = 65536`, `EMIT_CAP_BYTES = 1048576`, `CONSOLE_TIMEOUT_MS = 60000`, `SESSION_IDLE_MS = 600000`, `MAX_STATEMENTS_PER_RUN = 100`, `CONSOLE_TEXT_MAX_CHARS = 262144`, `FULL_VALUE_MAX_BYTES = 16777216`, `KILL_TIMEOUT_MS = 5000`.
- The user's SQL is never rewritten (no LIMIT added). `multipleStatements` stays false on every connection.
- Identifiers Argus builds into SQL (table tab, cell lookup) go through `quoteIdent` (backtick-doubling) after the 1–64 char check; values are always `?` parameters.
- TLS / secret rules unchanged: sessions are built from `connectOptionsFor(ds, password)` + `buildMysqlConfig`, errors pass `describeDbError(err, password)`.
- Client conventions: `api`/`authFetch`, `toastError()`, `States.tsx`, layout primitives + `argus/no-raw-style-scale`, writing guide (nouns "console", "data source", "result"; sentence case), hover changes background only, prod write confirmation is an `AlertSheet` (irreversible), never `window.confirm`.

## Decisions this plan makes (spec left them open)

- **"Load more" on a console re-runs the statement and skips the rows already loaded** on the server (streamed and discarded, constant memory), because the spec forbids rewriting user SQL. Table tabs page with Argus-built `ORDER BY <pk> LIMIT 501 OFFSET ?` (natural order when there is no PK).
- **Side connection for `KILL QUERY`** = the data source's metadata pool via `connections.use` (5 s timeout). If the kill fails, the tab's session is destroyed and reopened on the next run.
- **Statement splitting is client-side** (cursor / selection / all); the server runs one statement per call. No `DELIMITER` support in v1.
- **Classification is conservative**: read = `SELECT`, `SHOW`, `DESCRIBE`/`DESC`, `EXPLAIN` (not `EXPLAIN ANALYZE` of a write), `TABLE`, `VALUES`, `WITH` without `INSERT|UPDATE|DELETE|REPLACE`, `USE`, `HELP`; a `SELECT` with a top-level `INTO`, `FOR UPDATE`, `FOR SHARE` or `LOCK IN SHARE MODE` is a write; everything else (incl. `SET`, `CALL`, `DO`) is a write. A read-only source rejects the **whole** script if any statement is a write; the session also runs `SET SESSION TRANSACTION READ ONLY`.
- **Prod confirmation** is an ack: the server answers `{ ok: false, confirm }` listing the writes, the client shows an `AlertSheet` and resends with `confirmed: true`.
- **Out of Plan 3** (spec items not in the brief): schema completion in Monaco, Manual transaction mode, history. Monaco gets SQL highlighting only. Auto-commit only.
- **One run per tab at a time**; Run is disabled while running and the server refuses a second run. A cancelled or timed-out statement stops the script.
- **Ownership** applies to console tabs only, in memory (lost on restart; the first window to show it claims it). The owner is listed in `DbWorkspace.owners`.
- **A row is never split across emits**: a single row over 1 MB (many 64 KB cells) goes alone in its own chunk.
- **Cells**: `rowsAsArray`, `dateStrings`, `supportBigNumbers` + `bigNumberStrings`, `jsonStrings` — so BIGINT/DECIMAL/DATETIME/JSON arrive as exact strings; Buffers become hex previews.
- **Results survive switching tabs** within a window (kept in the registry), not a reload; a reload's socket disconnect cancels its runs.

## Review Focus

1. **Duplicate or empty column names** (`SELECT a.id, b.id …`, `SELECT 1, 1`, `SELECT ''`) — every column shows, values land under the right header. (Task 3 test `duplicate column names keep both values`; Task 8 test `columns are keyed by index`.)
2. **A window reloads or closes mid-run** — the server kills the query, the tab's session stays usable for the next run, nothing is emitted to a dead socket. (Task 4 test `dropSink cancels its runs`; Task 6 test `disconnect drops the socket's runs`.)
3. **Semicolons and comment markers inside strings, backticks and comments**, `--x` (not a comment in MySQL) vs `-- x`, `#` comments, a last statement without `;`, the cursor on the blank line after a statement. (Task 7 tests `splitSql respects quotes and comments`, `statementAt picks the statement before the cursor`.)
4. **Exact values**: BIGINT `9007199254740993`, DECIMAL `0.10`, DATETIME, JSON, a 0x00-containing BLOB, a 70 KB emoji text cut on a character boundary. (Task 1 tests `encodeCell keeps exact strings`, `text over 64 KB is cut on a UTF-8 boundary`.)
5. **Two windows on one console** — the window that showed it last owns it; the other shows "Open in another window" and its pending save gets 409 without clobbering. (Task 5 test `save from a non-owner is 409`; Task 9 test `losing ownership shows Show here`.)

---

### Task 1: Shared protocol types, limits, cell encoding and chunking

**Files:**
- Modify: `shared/src/types.ts` ("Databases" section, `ClientToServerEvents`, `ServerToClientEvents`)
- Create: `server/src/services/db/limits.ts`, `server/src/services/db/resultEncoding.ts`
- Test: `server/src/services/db/resultEncoding.test.ts`

**Interfaces:**
- Produces (shared, exact):
```ts
/** A cell the server didn't send as a plain value: text over 64 KB, or any binary value (hex preview). */
export interface DbCellLong { kind: 'text' | 'binary'; preview: string; bytes: number; truncated: boolean }
export type DbCell = string | number | null | DbCellLong;
export interface DbResultColumn { name: string; type: string; schema: string; table: string; orgName: string; primaryKey: boolean; numeric: boolean }
export interface DbRunRequest { tabId: string; windowId: string; runId: string; statements?: string[]; confirmed?: boolean }
export type DbRunAck =
  | { ok: true }
  | { ok: false; error: string }
  | { ok: false; confirm: { target: string; statements: string[] } };
export interface DbFetchMoreRequest { tabId: string; runId: string; index: number }
export type DbSimpleAck = { ok: true } | { ok: false; error: string };
export type DbResultEvent =
  | { runId: string; index: number; type: 'columns'; sql: string; columns: DbResultColumn[] }
  | { runId: string; index: number; type: 'rows'; offset: number; rows: DbCell[][] }
  | { runId: string; index: number; type: 'done'; rowCount: number; hasMore: boolean; elapsedMs: number }
  | { runId: string; index: number; type: 'ok'; affectedRows: number; info: string; elapsedMs: number }
  | { runId: string; index: number; type: 'error'; message: string }
  | { runId: string; type: 'end'; cancelled: boolean };
export interface DbConsoleState { text: string; owner: string | null }
export interface DbCellRequest { schema: string; table: string; column: string; key: Record<string, string | number | null> }
export interface DbCellValue { kind: 'text' | 'binary'; value: string; bytes: number }
// DbWorkspace gains: owners: Record<string, string>   (console tab id → window id)
// ClientToServerEvents: 'db:run': (req: DbRunRequest, ack: (a: DbRunAck) => void) => void;
//   'db:fetch-more': (req: DbFetchMoreRequest, ack: (a: DbSimpleAck) => void) => void;
//   'db:cancel': (req: { tabId: string; runId: string }) => void;
// ServerToClientEvents: 'db:result': (e: DbResultEvent) => void;  // issuing socket only
```
- Produces (server): constants in `limits.ts` (Global Constraints). In `resultEncoding.ts`: `encodeCell(v: unknown): DbCell`; `class ChunkBuffer { constructor(flush: (rows: DbCell[][], offset: number) => void, startOffset: number, capBytes?: number); push(row: DbCell[]): void; end(): void }`.

- [ ] **Step 1: Write failing tests** (`resultEncoding.test.ts`):
  - `encodeCell keeps exact strings`: `'9007199254740993'`, `'0.10'`, `'2024-01-02 03:04:05'`, `'{"a":1}'` pass through unchanged; `null`/`undefined` → `null`; safe integers and finite floats stay numbers.
  - `text over 64 KB is cut on a UTF-8 boundary`: a 70 000-byte string of `😀` → `{ kind: 'text', truncated: true, bytes: 70000 }`, `Buffer.byteLength(preview) <= 65536`, preview ends on a whole emoji; exactly 65 536 bytes → plain string.
  - binary: `Buffer.from([0, 255])` → `{ kind: 'binary', preview: '0x00ff', bytes: 2, truncated: false }`; a 40 000-byte buffer → preview of the first 32 768 bytes as hex (`'0x'` + 65 536 hex chars), `truncated: true`.
  - `ChunkBuffer`: rows flush when the next row would push the JSON size past `capBytes` (test with `capBytes: 100`); offsets are cumulative from `startOffset`; a single row bigger than the cap flushes alone; `end()` flushes the remainder and nothing when empty.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/resultEncoding.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Row size = `JSON.stringify(row).length` (UTF-16 length is an upper-bound proxy for the socket.io JSON frame). Add the shared types; `DbWorkspace.owners` is filled by Task 5 (until then the `/workspace` route returns `owners: {}`; update the existing workspace test).
- [ ] **Step 4: Run** → PASS; `npm run build:all` → PASS.
- [ ] **Step 5: Commit** `feat(db): result protocol types and cell encoding`.

### Task 2: Statement classifier and identifier quoting

**Files:**
- Create: `server/src/services/db/classify.ts`
- Test: `server/src/services/db/classify.test.ts`

**Interfaces:**
- Produces: `type StatementKind = 'read' | 'write'`; `classifyStatement(sql: string): StatementKind`; `quoteIdent(name: string): string` (`` `a``b` `` for ``a`b``).

- [ ] **Step 1: Write failing tests** — table-driven, each `[sql, expected]`:
  - reads: `SELECT 1`, `  /* c */ select * from t`, `(SELECT 1) UNION (SELECT 2)`, `-- x\nSHOW TABLES`, `# x\nDESC t`, `EXPLAIN SELECT 1`, `EXPLAIN ANALYZE SELECT 1`, `TABLE t`, `VALUES ROW(1)`, `WITH c AS (SELECT 1) SELECT * FROM c`, `USE db`, `SELECT 'INTO' FROM t`, ``SELECT `into` FROM t``.
  - writes: `INSERT …`, `update t set a=1`, `DELETE FROM t`, `REPLACE …`, `CREATE TABLE …`, `DROP …`, `TRUNCATE t`, `ALTER …`, `SET SESSION TRANSACTION READ WRITE`, `SET @a = 1`, `CALL p()`, `DO SLEEP(1)`, `GRANT …`, `LOCK TABLES t WRITE`, `SELECT * FROM t FOR UPDATE`, `SELECT 1 INTO @v`, `SELECT * FROM t INTO OUTFILE '/tmp/x'`, `SELECT * FROM t LOCK IN SHARE MODE`, `WITH c AS (SELECT 1) DELETE FROM t`, `EXPLAIN ANALYZE DELETE t FROM t JOIN u`, `/*!50000 DROP TABLE t */`, `` (empty → write) ``, `--x\nSELECT 1` (MySQL: `--x` is not a comment → write).
  - `quoteIdent`: ``we`ird`` → `` `we``ird` ``; `a b` → `` `a b` ``.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/classify.test.ts` → FAIL.
- [ ] **Step 3: Implement** with a small tokenizer producing upper-cased word tokens outside `'…'`, `"…"`, `` `…` `` (with `\` and doubled-quote escapes), `-- ` (dash-dash + whitespace) / `#` line comments and `/* */` comments. An executable comment `/*! … */` is read as code, not skipped. "Top level" = paren depth 0.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): conservative statement classifier`.

### Task 3: Driver streaming session

**Files:**
- Modify: `server/src/services/db/drivers/types.ts`, `server/src/services/db/drivers/mysql.ts`
- Test: `server/src/services/db/drivers/mysql.test.ts`; extend `mysql.integration.test.ts` (opt-in, `ARGUS_TEST_MYSQL_URL`)

**Interfaces:**
- Consumes: `buildMysqlConfig`, `DbResultColumn` (Task 1).
- Produces (in `drivers/types.ts`):
```ts
export interface DbRowSink {
  columns(cols: DbResultColumn[]): void;
  /** Return false to stop reading; the session then kills the rest of the statement. */
  row(values: unknown[]): boolean;
}
export type DbRunOutcome = { kind: 'rows'; stopped: boolean } | { kind: 'ok'; affectedRows: number; info: string };
export interface DbSession {
  readonly threadId: number;
  serverVersion(): string;
  /** One statement. `kill(threadId)` runs KILL QUERY on another connection. Rejects with the server error. */
  run(sql: string, params: unknown[], sink: DbRowSink, kill: (threadId: number) => Promise<void>): Promise<DbRunOutcome>;
  close(): Promise<void>;
  destroy(): void;
}
// DbDriver gains:
openSession(opts: DbConnectOptions, init: { maxExecutionMs: number; readOnly: boolean }): Promise<DbSession>;
```
- In `mysql.ts`: `openMysqlSession(opts, init, create = mysql.createConnection)` (callback API from `'mysql2'`), `toResultColumn(field): DbResultColumn` (type name from inverting mysql2's exported `Types`; `primaryKey` = `flags & 2`; `numeric` for TINY/SHORT/LONG/INT24/LONGLONG/FLOAT/DOUBLE/DECIMAL/NEWDECIMAL/YEAR; `table` = `orgTable`, `schema` = `db`).

- [ ] **Step 1: Write failing tests** with a fake core connection (an `EventEmitter` whose `query()` returns an emitter you drive, plus `pause`/`resume`/`threadId`/`end`/`destroy` spies):
  - config = `buildMysqlConfig(opts)` + `rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, jsonStrings: true, multipleStatements: false`.
  - open runs `SET SESSION max_execution_time = 60000` (error code 1193 `ER_UNKNOWN_SYSTEM_VARIABLE` ignored; any other error rejects and destroys) and, when `readOnly`, `SET SESSION TRANSACTION READ ONLY` (any error rejects).
  - `stop at the sink's false, then kill`: sink returns false on the 3rd row → `pause()`, `kill(threadId)` awaited, `resume()`, later rows not passed to the sink, the query's `ER_QUERY_INTERRUPTED` (1317) error → resolves `{ kind: 'rows', stopped: true }`.
  - `kill failure destroys the connection` and the run still resolves `stopped: true`.
  - non-SELECT: a `result` event carrying a ResultSetHeader → `{ kind: 'ok', affectedRows, info }`.
  - a server error with no stop → rejects with it.
  - `duplicate column names keep both values`: fields `[id, id]`, row `[1, 2]` → sink gets `[1, 2]` and two columns named `id`.
  - Integration (opt-in): `SELECT * FROM` a 2 000-row table with a sink stopping at 501 → 501 rows seen, `stopped: true`, the same session then answers `SELECT 1`; `SELECT SLEEP(5)` killed after 200 ms resolves quickly; a read-only session refuses `CREATE TABLE`.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/drivers/mysql.test.ts` → FAIL.
- [ ] **Step 3: Implement.** `conn.on('error', () => {})` as the other paths do. `close` = `withDeadline(end, 1000)` falling back to `destroy`.
- [ ] **Step 4: Run** → PASS; integration with `ARGUS_TEST_MYSQL_URL` set if available.
- [ ] **Step 5: Commit** `feat(db): streaming console session with kill`.

### Task 4: `ConsoleService` — runs, paging, cancel, timeout

**Files:**
- Create: `server/src/services/db/ConsoleService.ts`
- Test: `server/src/services/db/ConsoleService.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3; `DbTab`; `DataSource`.
- Produces:
```ts
export interface DbResultSink { emit(e: DbResultEvent): void }
export class ConsoleService {
  constructor(deps: {
    driver: Pick<DbDriver, 'openSession'>;
    resolve: (dataSourceId: string) => DbConnectOptions | null;     // same fn ConnectionManager gets
    dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
    tab: (tabId: string) => DbTab | undefined;
    ownerOf: (tabId: string) => string | undefined;                // Task 5
    /** Table tab ORDER BY: the PK columns, [] when none. Runs on the metadata pool. */
    primaryKey: (dataSourceId: string, schema: string, table: string) => Promise<string[]>;
    kill: (dataSourceId: string, threadId: number) => Promise<void>;
    timeoutMs?: number; idleMs?: number;
  });
  /** Resolves once the run is accepted or refused; streaming continues through `sink`. */
  run(req: DbRunRequest, sink: DbResultSink): Promise<DbRunAck>;
  fetchMore(req: DbFetchMoreRequest, sink: DbResultSink): Promise<DbSimpleAck>;
  cancel(tabId: string, runId: string): Promise<void>;
  /** The sink's socket went away: cancel its runs. */
  dropSink(sink: DbResultSink): void;
  /** For export (Plan 3b): the SQL of a finished statement of the tab's last run. */
  statementOf(tabId: string, runId: string, index: number): { dataSourceId: string; sql: string; params: unknown[] } | null;
  closeTab(tabId: string): Promise<void>;
  closeForDataSource(dataSourceId: string): Promise<void>;
  closeAll(): Promise<void>;
}
```
Run rules, in order: unknown tab → `Tab not found.`; console tab owned by another window → `This console is open in another window.`; busy → `A statement is already running in this console.`; console tab needs 1–`MAX_STATEMENTS_PER_RUN` non-empty strings; read-only source with any write → `This data source is read-only, so only statements that read data can run.`; prod source with writes and no `confirmed` → `{ ok: false, confirm: { target: ds.name, statements: <the writes> } }`. Then ack `{ ok: true }` and run statements in order on the tab's session (opened lazily; a session-open failure emits `error` for index 0 with the `describeDbError` message, then `end`). Per statement: `columns` (with `sql`), `rows` chunks through `ChunkBuffer`, then `done` (`hasMore` = the 501st row arrived; it is not sent) or `ok`; a server error emits `error` and stops the script; finally `end`. A table tab runs `SELECT * FROM <quoteIdent schema>.<quoteIdent table>[ ORDER BY <pk…>] LIMIT 501 OFFSET ?`. `fetchMore` re-runs statement `index` of the tab's last run: console → same SQL, skipping `rowCount` rows; table → `OFFSET rowCount`; anything else → `This result is out of date. Run it again.` A new run discards the previous run's paging state.

- [ ] **Step 1: Write failing tests** with a fake driver/session (scripted rows and outcomes) and a recording sink:
  - event order for `['SELECT …', 'UPDATE …']`: columns, rows…, done, ok, end; `elapsedMs` present.
  - `stops at 501`: 2 000 scripted rows → 500 rows emitted, `done.hasMore === true`, session's `run` saw the sink return false.
  - `fetchMore skips loaded rows`: second page has offset 500 and rows 501–1000; `fetchMore` with an old `runId` → out-of-date error.
  - table tab SQL: `` SELECT * FROM `we``ird`.`t` ORDER BY `id` LIMIT 501 OFFSET ? `` with params `[0]`, then `[500]` on fetchMore; no PK → no ORDER BY.
  - refusals: read-only + write (no session opened); prod + write → confirm listing only the writes; prod + write + `confirmed` → runs; busy; other owner; 0 or 101 statements.
  - `cancel kills the running statement`: emits `error` `Cancelled.` then `end { cancelled: true }`; remaining statements not run; next run reuses the session.
  - `timeout stops the statement` (`timeoutMs: 20`): kill called, `error` `Stopped after 60 s (console timeout).` (text uses the configured seconds), end `cancelled: false`.
  - `dropSink cancels its runs` and emits nothing more to it.
  - error mid-script stops it; a session-open failure message has no password.
  - `closeForDataSource` closes only that source's sessions; `closeTab` closes and forgets paging; idle close after `idleMs`, never while a run is active.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/ConsoleService.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Kill failures inside cancel/timeout destroy the session and drop it from the map. Idle timers `unref()`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): console runs with paging, cancel and timeout`.

### Task 5: Console text, ownership, full cell value, lifecycle in routes

**Files:**
- Create: `server/src/persistence/DbConsoleStore.ts`, `server/src/services/db/ConsoleTextService.ts`, `server/src/services/db/cellValue.ts`
- Modify: `server/src/routes/databases.ts`
- Test: `server/src/persistence/DbConsoleStore.test.ts`, `server/src/services/db/ConsoleTextService.test.ts`, `server/src/services/db/cellValue.test.ts`, `server/src/routes/databases.test.ts`

**Interfaces:**
- Produces:
  - `DbConsoleStore { constructor(filePath); load(): Promise<Record<string, string>>; save(texts: Record<string, string>): Promise<void> }` — same pattern as `DbTabStore` (drop non-string / over-cap entries, `.bak` on bad file, `atomicWrite`).
  - `ConsoleTextService { constructor(deps: { store: DbConsoleStore; onChange?: () => void }); ready(): Promise<void>; get(tabId: string): DbConsoleState; save(tabId: string, windowId: string, text: string): Promise<{ ok: true } | { ok: false; status: 409 | 413; error: string }>; claim(tabId: string, windowId: string): void; ownerOf(tabId: string): string | undefined; owners(): Record<string, string>; remove(tabId: string): Promise<void> }` — `save` with no owner claims; another owner → 409 `This console is open in another window.`; over `CONSOLE_TEXT_MAX_CHARS` → 413 `This console is too long to save (256 KB at most).`; `claim`/ownership changes fire `onChange`; writes serialized.
  - `fetchCellValue(pool: DbPool, req: DbCellRequest, primaryKey: string[]): Promise<DbCellValue | 'not-found' | 'no-key' | 'too-large'>` — `SELECT <col>, OCTET_LENGTH(<col>) FROM <s>.<t> WHERE <pk1> = ? AND … LIMIT 2` via `quoteIdent`; `'no-key'` unless `Object.keys(req.key)` equals the PK set; 0 or 2 rows → `'not-found'`; length over `FULL_VALUE_MAX_BYTES` → `'too-large'` (checked before the value is used: select `OCTET_LENGTH` first, then the value).
- Routes (under the existing gates; static paths before `/:id…`; `DatabaseRouteDeps` gains `consoleText: Pick<ConsoleTextService, 'ready' | 'get' | 'save' | 'claim' | 'owners' | 'remove'>` and `consoles: Pick<ConsoleService, 'closeTab' | 'closeForDataSource'>`):
  - `GET /consoles/:tabId` → `DbConsoleState`; 404 unless a console tab.
  - `PUT /consoles/:tabId` body `{ windowId, text }` → 204 / 400 / 404 / 409 / 413.
  - `POST /consoles/:tabId/claim` body `{ windowId }` → 204.
  - `POST /:id/cell` body `DbCellRequest` → `DbCellValue`; 404 `Row not found.`; 409 `This value can’t be looked up: the table has no primary key in this result.`; 413 `This value is larger than 16 MB. Export it instead.`; PK from `introspect.describeTable` on the pool.
  - `GET /workspace` adds `owners`; `DELETE /tabs/:tabId` also `consoles.closeTab` + `consoleText.remove`; `PUT /:id`, `DELETE /:id`, `POST /:id/disconnect` also `consoles.closeForDataSource(id)` (and `DELETE /:id` removes each removed tab's text).
- `windowId` validation: `/^[A-Za-z0-9_-]{1,64}$/`.

- [ ] **Step 1: Write failing tests**: store round-trip and bad-entry drop; `save from a non-owner is 409`; first save claims; claim moves ownership and fires `onChange`; 413 at `CONSOLE_TEXT_MAX_CHARS + 1`; `fetchCellValue` SQL uses parameters only and quoted identifiers (odd names), `no-key` when a PK column is missing or an extra key is passed, `too-large`, `not-found` on 0 and 2 rows, binary returns hex. Routes: extend `every route refuses exposed requests` and the flag-off 404 test to the four new routes; tab close removes text and closes the session (spies); data source update/delete/disconnect call `closeForDataSource`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="console|cell|databases"` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): console text, last-window-wins ownership, full cell values`.

### Task 6: Socket events and wiring

**Files:**
- Create: `server/src/socket/dbHandler.ts`
- Modify: `server/src/socket/handler.ts` (attach in the existing `exposedRequest === false` branch), `server/src/services/db/dbWiring.ts`, `server/src/index.ts`
- Test: `server/src/socket/dbHandler.test.ts`, `server/src/socket/handler.test.ts`, `server/src/services/db/dbWiring.test.ts`

**Interfaces:**
- Produces: `interface DbSocketDeps { isEnabled(): boolean; consoles: Pick<ConsoleService, 'run' | 'fetchMore' | 'cancel' | 'dropSink'> }`; `attachDbSocketHandlers(socket: TypedSocket, deps: DbSocketDeps): void`. `setupSocketHandler` opts gain `db?: DbSocketDeps`.
- `DbWiringDeps` gains `dataSource: (id) => DataSourceView | undefined` (index.ts passes `dataSourceService.get`). `createDbWiring` additionally builds `consoleText` (store `dbconsoles.json`) and `consoles` (`kill` = `connections.use(id, p => p.query('KILL QUERY ?', [threadId], KILL_TIMEOUT_MS))`, `primaryKey` via `introspect.describeTable` on `connections.use`, `ownerOf` = `consoleText.ownerOf`, `tab` = `tabs.list().find(…)`); `applyBeta` with the beta off also `consoles.closeAll()`; ownership changes go through the gated `db:changed`. `index.ts` passes `db` to `setupSocketHandler`, the new deps to `createDatabaseRoutes`, and closes consoles in `shutdownServer`.

- [ ] **Step 1: Write failing tests**: an exposed socket gets **no** `db:run` / `db:fetch-more` / `db:cancel` listeners (`socket.listeners(…).length === 0`), a local one gets all three; beta off → ack `{ ok: false, error: 'Databases are a beta feature that is switched off.' }` and the service is not called; malformed payloads (non-string ids, `statements` not an array of strings, missing ack) never throw and never call the service; `db:result` events reach only the issuing socket (`socket.emit`, two fake sockets); `disconnect drops the socket's runs` (`dropSink` with that socket's sink). Wiring: beta off closes consoles.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="db:|dbHandler|wiring"` → FAIL.
- [ ] **Step 3: Implement.** One `DbResultSink` per socket (`{ emit: (e) => socket.emit('db:result', e) }`); a missing ack function is replaced by a no-op.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): local-only console socket events`.

### Task 7: Client — statement splitting, API, run registry

**Files:**
- Create: `client/src/app/database/sqlStatements.ts`, `client/src/app/database/runStore.ts`
- Modify: `client/src/services/api.ts` (Databases block)
- Test: `client/src/app/database/sqlStatements.test.ts`, `client/src/app/database/runStore.test.ts`, `client/src/services/api.databases.test.ts`

**Interfaces:**
- Produces:
```ts
export interface SqlSpan { start: number; end: number; sql: string }   // offsets into the text; sql trimmed, no trailing ';'
export function splitSql(text: string): SqlSpan[];
export function statementAt(text: string, offset: number): SqlSpan | null;

export interface StatementResult {
  index: number; sql: string;
  status: 'running' | 'rows' | 'ok' | 'error';
  columns: DbResultColumn[]; rows: DbCell[][];
  hasMore: boolean; loadingMore: boolean;
  affectedRows?: number; info?: string; message?: string; elapsedMs?: number;
}
export interface RunState { runId: string | null; running: boolean; cancelled: boolean; results: StatementResult[] }
export function applyResultEvent(s: RunState, e: DbResultEvent): RunState;   // pure; events of another runId ignored
export class RunStore {
  getSnapshot(): RunState; subscribe(fn: () => void): () => void;
  run(statements?: string[], confirmed?: boolean): Promise<DbRunAck>;
  fetchMore(index: number): Promise<DbSimpleAck>;
  cancel(): void;
}
export class DbRunRegistry {
  constructor(socket: Socket<ServerToClientEvents, ClientToServerEvents>, windowId: string);
  storeFor(tabId: string): RunStore;   // one per tab, kept across tab switches
  drop(tabId: string): void;
  dispose(): void;                     // removes the single 'db:result' listener
}
```
- `api.getDbConsole(tabId): Promise<DbConsoleState>`, `api.saveDbConsole(tabId, windowId, text): Promise<void>`, `api.claimDbConsole(tabId, windowId): Promise<void>`, `api.fetchDbCell(id, req: DbCellRequest): Promise<DbCellValue>` (tab ids through `encodeURIComponent`).

- [ ] **Step 1: Write failing tests**:
  - `splitSql respects quotes and comments`: `"SELECT ';'; SELECT 2"` → 2 spans; `` SELECT `a;b` `` → 1; `"SELECT 1 -- ;\n; SELECT 2"` → 2 (comment kept inside the first span's text, `;` on line 2 ends it); `"SELECT 1 --x;\nSELECT 2"` → 2 (`--x` is not a comment); `# ;` and `/* ; */` ignored; empty statements (`;;`) skipped; a last statement without `;` included; offsets map back to `text.slice(start, end)`.
  - `statementAt picks the statement before the cursor`: inside a statement → it; right after its `;` or on the blank line after it → it; before the first statement on an empty first line → the first; empty text → null.
  - `applyResultEvent`: builds results from columns/rows/done; `rows` with `offset` appends; `ok` and `error` set status; `end` clears `running` and records `cancelled`; a different `runId` is ignored; `fetchMore` sets `loadingMore` until `done`.
  - `RunStore.run` emits `db:run` with `{ tabId, windowId, runId, statements, confirmed }` and a fresh `runId`, resets results; a refusal ack (`error` or `confirm`) leaves `running: false`; the registry routes events to the right tab's store; `dispose` removes the listener.
  - api: paths and bodies of the four new calls.
- [ ] **Step 2: Run** `npm test -w client -- sqlStatements runStore api.databases` → FAIL.
- [ ] **Step 3: Implement.** `runId` via `crypto.randomUUID()`. Rows append without copying earlier pages more than once per event.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): client statement splitting and run registry`.

### Task 8: `ResultGrid` and cell viewer

**Files:**
- Create: `client/src/app/database/ResultGrid.tsx`, `client/src/app/database/gridSort.ts`, `client/src/app/database/CellViewer.tsx`
- Modify: `client/src/index.css` (`.argus-db-grid*`, `.argus-db-null`, `.argus-db-cellviewer`)
- Test: `client/src/app/database/gridSort.test.ts`, `client/src/app/database/ResultGrid.test.tsx`, `client/src/app/database/CellViewer.test.tsx`

**Interfaces:**
- Produces:
```ts
export type SortDir = 'asc' | 'desc';
export function sortOrder(rows: DbCell[][], col: number, dir: SortDir, numeric: boolean): number[];  // row indexes
export function cellText(c: DbCell): string | null;   // null for SQL NULL; preview for DbCellLong
<ResultGrid columns rows hasMore loadingMore onLoadMore() onOpenCell(rowIndex: number, colIndex: number) />  // rowIndex = index in `rows` (unsorted)
<CellViewer column: DbResultColumn cell: DbCell canFetchFull: boolean onFetchFull(): Promise<DbCellValue> onClose() />
```
UI decisions: rows virtualized with `useVirtualizer` (row height from the density row variable); a sticky header row and a row-number gutter; columns keyed by **index**; header click cycles asc → desc → none on the loaded rows (an arrow shows the direction; NULLs first ascending, last descending; numeric columns compare as numbers, others with `Intl.Collator(undefined, { numeric: true })`); NULL renders as muted italic `NULL`, the empty string as an empty cell; a `DbCellLong` shows its preview on one line with a trailing `…` marker when truncated; binary shows the `0x…` preview. Arrow keys / Home / End move the active cell, Enter or double-click opens the viewer (Plan 4 takes double-click for editing). Footer: `500 rows · more available` + `Load 500 more` button (disabled while `loadingMore`), or `N rows`. Empty rowset: `EmptyState` "No rows". The viewer is a side panel in the results area: column name and type, the value wrapped (JSON pretty-printed when the column type is `JSON` or it parses as an object/array; binary as hex), `NULL` shown as such, and "Show full value" while truncated — enabled only with `canFetchFull`, otherwise a muted note `This value can’t be loaded in full: the result has no primary key for its table.`

- [ ] **Step 1: Write failing tests**: `sortOrder` (numeric strings `'10'` > `'9'`, NULL placement both ways, stable for ties); `columns are keyed by index` (two columns named `id` render two headers and both values); NULL vs empty string render differently (`.argus-db-null` only for NULL); truncated cell shows the marker; Load more calls `onLoadMore`; only visible rows are in the DOM for 5 000 rows (mock the virtualizer's measurements as other virtualized lists' tests do); Enter on the active cell calls `onOpenCell` with the unsorted index after sorting. Viewer: pretty-prints JSON; "Show full value" replaces the preview with the fetched value and shows `InlineErrorState` on failure; disabled note when `canFetchFull` is false.
- [ ] **Step 2: Run** `npm test -w client -- gridSort ResultGrid CellViewer` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run lint -w client` → PASS.
- [ ] **Step 5: Commit** `feat(db): virtualized read-only result grid and cell viewer`.

### Task 9: Console tab — SQL editor, running, persistence, ownership

**Files:**
- Create: `client/src/app/database/SqlEditor.tsx`, `client/src/app/database/ConsoleTab.tsx`, `client/src/app/database/ResultsPanel.tsx`, `client/src/app/database/useConsoleText.ts`
- Modify: `client/src/index.css`
- Test: `client/src/app/database/useConsoleText.test.ts`, `client/src/app/database/ConsoleTab.test.tsx`, `client/src/app/database/ResultsPanel.test.tsx`

**Interfaces:**
- Consumes: `RunStore` (Task 7), `ResultGrid`/`CellViewer` (Task 8), `api.*Console*`, `api.fetchDbCell`.
- Produces:
```ts
function useConsoleText(tabId: string, windowId: string, owner: string | null | undefined): {
  text: string; loading: boolean; error: unknown; ownedElsewhere: boolean; tooLong: boolean;
  setText(t: string): void;   // debounced save, 500 ms
  claim(): Promise<void>;     // "Show here"
  flush(): Promise<void>;
};
<SqlEditor value onChange onRun(mode: 'current' | 'all', text: string, selection: string | null, offset: number) onCancel() running />
<ResultsPanel dataSourceId store: RunStore />   // result tabs + grid/message/error + viewer
<ConsoleTab tab dataSource owner: string | undefined store: RunStore windowId />
```
UI decisions: toolbar row above the editor: `Run` (Play, tooltip `Run statement ⌘↵`), `Run all` (tooltip `Run all ⌘⇧↵`), `Cancel` (Square, tooltip `Cancel ⎋`) shown only while running, and the elapsed / last timing muted at the right. Editor on top (`--db-console-editor-h`, 40 % of the tab body), results below. `SqlEditor` wraps `@monaco-editor/react` with `language="sql"`, `theme={monacoThemeName(...)}`, Monaco commands `CtrlCmd+Enter` (selection if non-empty, else `statementAt`; no statement → toast `Put the cursor in a statement to run it.`), `CtrlCmd+Shift+Enter` (all spans of `splitSql`), and `Escape` under a context key `argusDbRunning && !suggestWidgetVisible && !findWidgetVisible`; it reports focus through `noteEditorFocused`/`noteEditorBlurred` like `MonacoPane`. Result tabs: one per statement, labelled `Result 1`, …, or `Error` (danger tone) / `N rows affected`; a single statement shows no tab bar. A prod confirm ack opens an `AlertSheet`: title `Run on <data source>?`, message lists up to 5 statements (then `and N more`), `confirmLabel="Run"`, `confirmDestructive`; confirm re-runs with `confirmed: true`. Other refusals → `toastError`. Ownership: when the tab becomes visible and `owner !== windowId`, it claims (last window wins); a window whose console became owned elsewhere shows `EmptyState` `Open in another window` with a `Show here` button (claim) instead of the editor, after flushing its pending save. `tooLong` shows an inline warning `This console is too long to save.` `CellViewer.canFetchFull` = the column has a `table` and the result has at least one `primaryKey` column of that table; the key sent is every such column's value in that row.

- [ ] **Step 1: Write failing tests**: `useConsoleText` — loads text, debounces saves (fake timers: two edits → one PUT with the last text), flushes on unmount, a 409 sets `ownedElsewhere`, a 413 sets `tooLong`. `ConsoleTab` (Monaco mocked to a textarea that exposes the run callbacks): ⌘↵ with the cursor in the second of two statements runs only it; with a selection runs the selection's statements; Run all sends every statement; Cancel only while running; a prod `confirm` ack shows the sheet and Confirm resends `confirmed: true`; `losing ownership shows Show here` and clicking it calls `claimDbConsole`. `ResultsPanel` — one tab per statement, an `ok` result shows `3 rows affected`, an error result shows its message, Load more calls `store.fetchMore(index)`.
- [ ] **Step 2: Run** `npm test -w client -- useConsoleText ConsoleTab ResultsPanel` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): SQL console tab with run, cancel and persisted text`.

### Task 10: Table tab and surface wiring

**Files:**
- Create: `client/src/app/database/TableTab.tsx`
- Modify: `client/src/app/database/DatabaseSurface.tsx` (tab body), `client/src/app/database/useDatabasesUi.tsx` (owns one `DbRunRegistry`; passes `owners`, the store and `myWindowId`; `drop` on tab close / data source delete; `dispose` when disabled), `client/src/hooks/useDbWorkspace.ts` (`owners`)
- Test: `client/src/app/database/TableTab.test.tsx`, `client/src/app/database/DatabaseSurface.test.tsx`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Consumes: everything above. `useDbWorkspace` returns `owners: Record<string, string>` too (EMPTY gains `owners: {}`).
- Produces: `<TableTab tab dataSource store: RunStore />`; `DatabaseSurface` props gain `store: RunStore`, `owner: string | undefined`, `windowId: string`.

UI decisions: a table tab runs `store.run()` on first show when the store has no result (and on its `Refresh` toolbar button, tooltip `Reload rows`), and renders `ResultsPanel`'s single-result layout (grid + viewer + footer). The tab body is keyed by `tab.id`, so switching tabs remounts only the body while results stay in the registry.

- [ ] **Step 1: Write failing tests**: `TableTab` runs once on mount, not again after remount with results present; Refresh re-runs. `DatabaseSurface` renders `ConsoleTab` for console tabs and `TableTab` for table tabs (placeholder copy gone). `useDatabasesUi`: closing a tab drops its run store; beta off disposes the registry (no `db:result` listener).
- [ ] **Step 2: Run** `npm test -w client -- TableTab DatabaseSurface useDatabasesUi` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run verify` → PASS (lint, `drift.test.ts`, `copy.test.ts`, `feedbackSurfaces.test.ts`, check:deps).
- [ ] **Step 5: Manual check** in `npm run dev`, beta on, VPN up, Rebrandly **test** source: new console → `SELECT * FROM links` (big table) returns 500 rows quickly with "more available", Load 500 more appends; `SELECT SLEEP(30)` + ⎋ cancels within a second; `SELECT SLEEP(70)` stops at 60 s with the timeout message; a two-statement script shows two result tabs; text survives an app restart; open the same console in a second window → the first shows "Open in another window"; a table tab shows its rows; a long JSON cell opens pretty-printed and "Show full value" loads it. On a source marked read-only, `UPDATE …` is refused before reaching the DB. On a prod-colored source, `UPDATE …` asks first.
- [ ] **Step 6: Commit** `feat(db): table tabs show rows; consoles in the database surface`.
