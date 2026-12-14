# Database viewer — Plan 4: Grid CRUD

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind `betaDatabase`, the results grid becomes editable DataGrip-style when a result comes from one table whose primary key is all in the result: double-click edits a cell, ⌥⌘N adds a row, ⌫ marks rows deleted, Set to NULL, paste fills a range; pending changes are highlighted until **Submit** (one transaction of generated `UPDATE` / `INSERT` / `DELETE` by primary key, each affecting exactly one row, else everything rolls back) or **Revert**; **Preview SQL** shows the exact statements. Table tabs also get a `WHERE …` filter box and server-side ORDER BY from the column headers (deferred from Plan 3a, preflight F16).

**Architecture:** Server: a pure `planChangeset` validates a `DbChangesetRequest` against `describeTable` (the real primary key, column types, generated columns, engine) and builds parameterized statements; a `ChangesetService` runs them on a **fresh dedicated session** inside `START TRANSACTION … COMMIT`, checks `affectedRows === 1` per statement, and answers one `POST /api/databases/:id/changes` route (preview, confirm, applied, failed). `ConsoleService` table tabs accept a `table` query (`filter`, `orderBy`) on `db:run`. Client: a pure pending-changes model and editability check, an `EditStore` per result kept in the `DbRunRegistry` (survives tab switches, drives the tab dot), grid editing in `ResultGrid`, and a `GridEditBar` with Submit / Revert / Preview SQL and the prod `AlertSheet`.

**Tech Stack:** Express, node:test (+tsx), `mysql2` callback session from Plan 3a (`format` for the preview), React + Vitest, `papaparse` (already a client dep) for paste.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — "Results grid and CRUD" (editing paragraphs: editability, double-click / add / delete / paste, pending colors, Submit / Revert / Preview SQL, one transaction, exactly one row, prod `AlertSheet`, read-only), "Explorer tree" (table tab filter box and ORDER BY by header), anti-goal "A grid edit that updates or deletes more rows than the user saw (no PK → no edit)", "Testing". Requires Plans 3a and 3b on `feat/database-viewer-3` (3b runs first). **The code on the branch is the authority over Plans 3a/3b for names**; Plan 3a Tasks 9–10 (`ConsoleTab`, `ResultsPanel`, `TableTab`, registry ownership in `useDatabasesUi`) are planned against their interfaces in the 3a plan. Plan 3a preflight rulings (`.superpowers/sdd/2026-12-14-database-viewer-3a-consoles-grid/preflight.md`) are binding history, and so are the cross-plan rulings G1–G18 (`.superpowers/sdd/xplan/preflight-3b-4-5-6.md`); this plan carries G1, G2 (through 3b Task 0), G4, G5, G7, G8, G14 and G16.

## Global Constraints

- Everything in Plan 3a's and 3b's Global Constraints holds: root deps only; server and electron `import type` only from `@argus/shared`; no secret in any response, socket payload or log; on every `/api/databases/*` route the exposure gate answers **403 before** the beta gate's **404**; `betaDatabase` off → no route, no socket effect, no UI; `npm run verify` green before **every** code commit (ruling F2).
- **Values only as `?` parameters**, never string-built. Identifiers only through `quoteIdent` (1–64 chars, backticks doubled). Every request value is `string | number (finite) | null` and nothing else: mysql2's client-side `format` expands an object into `a = b` pairs and an array into a list, so a non-scalar value is a 400, never passed on.
- **`?` inside identifiers (ruling G4):** mysql2's `?` substitution ignores quotes and backticks, so a `?` in a `quoteIdent`-built name shifts every later param — an UPDATE / DELETE could hit a **different** row and still pass the one-row check. A changeset on a table whose schema, table or any column name contains `?` is refused (409, Task 2) and the client marks it read-only (Task 4). Argus-composed table-tab SQL carries **no** params: `LIMIT 501 OFFSET <n>` is inlined with `n` a safe non-negative integer the server checked (Task 9), so a filter holding `'?'` can't consume a placeholder.
- **Renderer-only gate (3b Task 0, ruling G2):** `POST /:id/changes` and `db:run` (with `table`) sit behind the renderer secret like every DB route and event, so a local agent can't send `confirmed: true` past the prod `AlertSheet` or turn off `readOnly` by `PUT`. This plan adds no gate of its own.
- **One driver (ruling G1):** `ChangesetService` is built in `createDbWiring` from the wiring's single `driver` (the same object as `ConnectionManager`, `ConsoleService` and 3b's `ExportService`); Plan 5 wraps that driver with the tunnel.
- **The row identity is the table's real primary key** from `introspect.describeTable` on the metadata pool, checked on the server for every change: the key's column set must equal the PK set exactly. No PK → not editable (client) and 409 (server).
- **Dates, DECIMAL, BIGINT and JSON are literal strings end to end:** the grid already holds them as strings (session `dateStrings` / `bigNumberStrings` / `jsonStrings`); edited values are typed text (`string | null`); the server never parses or converts them.
- **Truncated (64 KB) cells are fetched in full (`api.fetchDbCell`) before they can be edited**; a cell that can't be fetched is not editable. **Binary columns are not editable** (no edit, no Set to NULL, no paste) in v1.
- Changesets never run on the metadata pool or on a tab's console session: each Submit opens its own session (`openSession(opts, { maxExecutionMs: CONSOLE_TIMEOUT_MS, readOnly: false })`) and closes it after.
- **Close order (ruling G5):** beta off and `shutdownServer` close consoles, connections, `exports.closeAll()` (3b), then `changes.closeAll()`. Plans 6 and 5 append `agent.closeAll()` and, last, `tunnels.closeAll()`.
- **Clipboard and delete through DOM events (ruling G7):** the Edit menu `paste` / `delete` roles own ⌘V / ⌫ in Electron, so paste is handled in the grid's `paste` event, and ⌫ through keydown **and** the `delete` role's effect; both verified in real Electron over CDP.
- **Added rows are never copied or exported** (ruling G14): 3b's copy and selection export read loaded rows only. With `serverSort`, the grid reports the identity order (`onSortChange(null)`).
- Errors pass `describeDbError(err, password)` with the password from `resolve`.
- Read-only data source → 409 on the server, editing disabled in the client. Prod-colored → the server requires `confirmed: true` (stateless flag, same ruling as Plan 3a T4 review), the client asks with an `AlertSheet` first. A DB write is irreversible: **no Undo toast for Submit**, never `window.confirm`.
- New constants in `server/src/services/db/limits.ts`: `MAX_CHANGES_PER_SUBMIT = 5000`, `CHANGESET_BODY_LIMIT = '32mb'`, `CHANGESET_TIMEOUT_MS = 60000`, `LOCK_WAIT_TIMEOUT_S = 15`, `FILTER_MAX_CHARS = 4096`.
- Client conventions: `api` / `authFetch`, `toastError()`, `States.tsx`, layout primitives + `argus/no-raw-style-scale`, writing guide (sentence case in the app, **Title Case in context menus**, nouns "data source", "result", "row", "change"), hover changes background only, `copy.test.ts`, `feedbackSurfaces.test.ts`, palette `drift.test.ts`.

## Decisions this plan makes (spec left them open)

- **Optimistic concurrency: `WHERE` = the whole PK, plus — for UPDATE only — the original value of each column being changed, compared with NULL-safe `<=>`.** Why: the targets are shared databases; without it a Submit silently overwrites a value someone changed after the page loaded (lost update). Only the *edited* columns are compared so unrelated churn (an `ON UPDATE CURRENT_TIMESTAMP` column, a counter) doesn't block the edit. Columns where equality is unreliable are left out of the check: `FLOAT` / `DOUBLE` / `REAL` (float round-trip), `JSON` (server normalizes text), binary and spatial types. DELETE uses the PK only (deleting a row someone edited is still what the user asked). A mismatch is "0 rows affected" → rollback with `This row changed or was deleted since it loaded, so nothing was saved. Reload and try again.`
- **Statement order in the transaction: DELETEs, then UPDATEs, then INSERTs**, so a deleted row frees its unique keys before an insert reuses them. A row may appear in **one** change only (the client merges edits; the server rejects duplicates with 400).
- **Only transactional engines are editable** (`InnoDB`, `ndbcluster`; `engine` from `information_schema.TABLES`). A MyISAM table can't roll back a failed Submit, so it is read-only with a banner saying why.
- **Generated columns are read-only cells; auto-increment and defaulted columns may be left empty in a new row** (omitted from the INSERT, so the DB fills them). `describeTable` gains `generated`, `autoIncrement` and `engine`.
- **⌥⌘N adds a row**, not the spec's ⌘N: ⌘N is the rebindable `new-session` menu accelerator (`electron/src/menuShortcuts.ts`), which fires before the renderer sees the key. ⌫ / Delete marks rows deleted. **Set to NULL** is a context-menu item and a button in the cell viewer's edit mode (no free, unambiguous shortcut). ⌘S in the focused grid submits.
- **Long or multi-line values** (a newline, or over 1 000 chars, or a JSON column) edit in the cell viewer's edit mode (textarea, `Apply`, `Set to NULL`, `Cancel`); others edit inline.
- **Preview SQL comes from the server** (`dryRun: true`), rendered with mysql2's `format` — the same escaping mysql2 applies when it sends the statement — so the preview is exactly what runs. The client never builds SQL.
- **After a successful Submit the result reloads**: a table tab re-runs its page query (same filter / order); a console result re-runs **its own statement** alone (`store.run([result.sql])`), which replaces the console's other result tabs. Toast `Saved N changes.` (no Undo).
- **A failed Submit keeps every pending change**, highlights the failing row (danger tint) and shows the message in the edit bar: `Row N: <message> Nothing was saved.` (`N` = 1-based view position; an added row is `New row N`).
- **Discarding pending changes asks first** (`AlertSheet` `Discard N changes?`, confirm `Discard changes`) when Run, Refresh, a filter, a server sort or closing the tab would replace the rows. **Revert all** acts at once and offers **Undo** (snapshot restore, `offerUndo`, 10 s), per `docs/design/feedback-surfaces.md` (reversible → no confirm). Load more keeps pending changes (rows only append).
- **Paste** parses the clipboard as TSV (papaparse, delimiter `\t`); a single value fills every selected cell, a block fills from the top-left of the selection (or the active cell), clipped to loaded rows; non-editable cells are skipped and counted (toast `N cells were skipped because they can’t be edited.`). The text `NULL` is pasted as text.
- **Table tab filter**: the text is user SQL placed as `WHERE (\n<filter>\n)` (newlines end a `--` comment); the composed statement must classify as `read` (else `The filter can only read data.`); `multipleStatements: false` makes `; DELETE …` a syntax error. **ORDER BY**: one column, `asc` / `desc`, validated against the table's columns, with the PK appended as tiebreak so OFFSET paging is stable. Console results keep client-side sorting.
- **A console result edited after the console ran `SET time_zone`** (ruling G16, accepted): its TIMESTAMP strings were read in the console session's zone, but the changeset session reads and writes in the server's zone, so an edit can shift a TIMESTAMP and the `<=>` original-value check fails safe (0 rows → rolled back with the concurrency copy). Accepted for v1 and documented here; table tabs are unaffected (their session never runs user `SET`). No test pins it beyond Task 3's `a row changed since it loaded rolls everything back`, which is the fail-safe path it takes.
- **Submit timeout** `CHANGESET_TIMEOUT_MS`: the session is destroyed (the server rolls back on disconnect) → `Stopped after 60 s, so nothing was saved.`; if it fires after `COMMIT` was sent, or the connection drops during `COMMIT`: `The connection dropped while saving. Reload to see what was saved.` The session sets `innodb_lock_wait_timeout = 15` (errors ignored), because `max_execution_time` only bounds SELECTs.

## Review Focus

1. **A value that looks unchanged**: editing a cell back to its loaded value, an INT cell (a JS number) re-typed as the same digits, `''` vs NULL vs the text `NULL` — no spurious change, NULL and empty stay distinct. (Task 4 tests `editing back to the original drops the edit`, `empty string is not NULL`.)
2. **The row changed or vanished between load and Submit** — 0 rows affected → the whole transaction rolls back, earlier statements undone, the row flagged, pending kept. (Task 3 tests `a row changed since it loaded rolls everything back`, integration `concurrent change is detected`.)
3. **Hostile or odd payloads**: an object / array / boolean value, a key that isn't exactly the PK (missing, extra, `__proto__`), a column with backticks, a generated or binary column in `set`, the same row in two changes. (Task 2 test `values are only strings, numbers or NULL` and the refusal table.)
4. **Rows replaced while changes are pending** (Run, Refresh, filter, server sort, closing the tab) asks before discarding; Load more and switching tabs keep them; Revert all can be undone. (Task 8 tests `rerun with pending changes asks first`, `load more keeps pending changes`.)
5. **An UPDATE that sets a value equal to the stored one, or changes the PK itself** — affects exactly one row (mysql2 sends `FOUND_ROWS`, so matched rows count) and the WHERE uses the old key. (Task 3 integration `same-value update and PK change affect one row`.)
6. **A `?` in a table or column name, or in a table-tab filter** — never shifts a param: the changeset is refused and the grid is read-only; the filter pages with an inlined OFFSET. (Task 2 test `a ? in a name is refused`; Task 4 test `a ? in a name is read-only`; Task 9 test `a ? in the filter keeps paging`.)
7. **Paste and delete in the real app** — the Edit menu roles own ⌘V and ⌫; the grid acts on the `paste` event and the `delete` role. (Task 6 tests `paste uses the DOM paste event`; Task 6 Step 4 CDP check.)

---

### Task 1: Shared types, limits, `describeTable` extras

**Files:**
- Modify: `shared/src/types.ts` ("Databases" section), `server/src/services/db/limits.ts`, `server/src/services/db/introspect.ts`
- Modify (fixtures so `build:all` passes, ruling F1): every client/server test fixture typed `DbColumnInfo` / `DbTableDetail` (`grep -rln "DbTableDetail\|primaryKey:" client/src server/src --include=*.test.*`)
- Test: `server/src/services/db/introspect.test.ts`

**Interfaces:**
- Produces (shared, exact):
```ts
// DbColumnInfo gains: generated: boolean; autoIncrement: boolean
// DbTableDetail gains: engine: string | null
export type DbEditValue = string | null;
export type DbKeyValue = string | number | null;
export type DbRowChange =
  | { op: 'update'; key: Record<string, DbKeyValue>; set: Record<string, DbEditValue>; original: Record<string, DbKeyValue> }
  | { op: 'insert'; values: Record<string, DbEditValue> }
  | { op: 'delete'; key: Record<string, DbKeyValue> };
export interface DbChangesetRequest { schema: string; table: string; changes: DbRowChange[]; dryRun?: boolean; confirmed?: boolean }
export type DbChangesetResponse =
  | { kind: 'preview'; statements: string[] }
  | { kind: 'confirm'; target: string; updates: number; inserts: number; deletes: number }
  | { kind: 'applied'; updated: number; inserted: number; deleted: number }
  /** Rolled back. `change` = index into the request's `changes`, null when no single change failed (timeout, COMMIT). */
  | { kind: 'failed'; change: number | null; error: string };
export interface DbTableQuery { filter?: string; orderBy?: { column: string; dir: 'asc' | 'desc' } }
// DbRunRequest gains: table?: DbTableQuery   (table tabs only; ignored for consoles)
```
- Produces (server): the five constants in Global Constraints.

- [ ] **Step 1: Write failing tests** (`introspect.test.ts`, fake pool as today): the column query selects `EXTRA AS extra`; `extra: 'auto_increment'` → `autoIncrement: true`; `'VIRTUAL GENERATED'` and `'STORED GENERATED'` → `generated: true`; `'DEFAULT_GENERATED'` and `'DEFAULT_GENERATED on update CURRENT_TIMESTAMP'` → `generated: false` (an expression default, not a generated column); a fourth query on `information_schema.TABLES` (`?` params only) gives `engine: 'InnoDB'`, and `null` when it returns no row.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/introspect.test.ts` → FAIL.
- [ ] **Step 3: Implement**; update fixtures to the widened types.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): changeset protocol types; column generated/auto-increment and table engine`.

### Task 2: `planChangeset` — validation and statement building

**Files:**
- Create: `server/src/services/db/changeset.ts`
- Test: `server/src/services/db/changeset.test.ts`

**Interfaces:**
- Consumes: `DbChangesetRequest`, `DbTableDetail` (Task 1), `quoteIdent`, `isBinaryType` (`cellValue.ts`), limits.
- Produces:
```ts
export interface PlannedChange { change: number; op: 'update' | 'insert' | 'delete'; sql: string; params: DbKeyValue[] }
export type ChangesetPlan =
  | { ok: true; statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } }
  | { ok: false; status: 400 | 409; error: string };
/** Shape only (types, sizes, names 1–64); null → 400 `Couldn’t read the changes. Reload the window and try again.` */
export function parseChangeset(body: unknown): DbChangesetRequest | null;
export function planChangeset(req: DbChangesetRequest, detail: DbTableDetail): ChangesetPlan;
/** The statement as mysql2 will send it (`format` from 'mysql2'). */
export function displaySql(p: PlannedChange): string;
export const isTransactionalEngine: (engine: string | null) => boolean;   // InnoDB, ndbcluster (case-insensitive)
```
SQL shapes (`T` = `` `schema`.`table` `` via `quoteIdent`): `UPDATE T SET `c` = ?, … WHERE `pk1` = ? AND … [AND `c` <=> ? …]`; `INSERT INTO T (`c`, …) VALUES (?, …)` or `INSERT INTO T () VALUES ()`; `DELETE FROM T WHERE `pk1` = ? AND …`. Order: deletes, updates, inserts; `change` keeps the request index. Columns in the order of `detail.columns`, never of the request object.

Refusals (`planChangeset`, first match wins):
| Condition | Status | Message |
|---|---|---|
| no PK column | 409 | `This table has no primary key, so its rows can’t be edited.` |
| a PK column is binary | 409 | `This table’s primary key is binary, so its rows can’t be edited here.` |
| the schema, the table or any column of `detail.columns` has a name containing `?` (G4) | 409 | `This table’s name or one of its column names holds “?”, so its rows can’t be edited here.` |
| `!isTransactionalEngine(detail.engine)` | 409 | `This table’s engine (<engine or unknown>) can’t roll back a failed submit, so its rows can’t be edited here.` |
| `changes` empty / over `MAX_CHANGES_PER_SUBMIT` | 400 | `There are no changes to submit.` / `A submit can hold at most 5000 changes.` |
| key columns ≠ PK set, or a key value NULL | 400 | `Each change must name its row by the whole primary key.` |
| unknown column | 400 | `Unknown column: <name>.` |
| generated column in `set` / `values` | 400 | `<name> is a generated column, so it can’t be set.` |
| binary column in `set` / `values` | 400 | `<name> holds binary data, which can’t be edited here.` |
| update with empty `set`, or `original` keys ≠ `set` keys | 400 | `Couldn’t read the changes. Reload the window and try again.` |
| two changes name the same key | 400 | `A row appears in more than one change.` |

- [ ] **Step 1: Write failing tests**:
  - `values are only strings, numbers or NULL`: `parseChangeset` returns null for an object, array, boolean, `NaN`, `Infinity` in `set`, `values`, `key` or `original`; for `op` not one of the three; for a non-array `changes`; for names of 0 or 65 chars. `set` / `values` accept only `string | null` (a number is null → 400). A `__proto__` key stays an own data property (built with `Object.fromEntries`) and then fails the PK check, never touches prototypes.
  - each row of the refusal table, including `a ? in a name is refused` (a table `` a?b ``, a schema `` s?``, and a column `` c?`` that the request doesn't even touch → 409 with the `?` copy, no statements).
  - shapes: composite PK `(a, b)` with a `` we`ird `` column → `` UPDATE `s`.`t` SET `we``ird` = ? WHERE `a` = ? AND `b` = ? AND `we``ird` <=> ? `` and params `[new, a, b, orig]`; a `FLOAT`, a `DOUBLE`, a `JSON` and a `datetime` column edited together → `<=>` only for the datetime; the PK column itself edited → `SET `id` = ?` with `WHERE `id` = ?` taking the **old** key; empty insert → `INSERT INTO `s`.`t` () VALUES ()`; an insert omitting the auto-increment PK is accepted; order deletes → updates → inserts with original `change` indexes.
  - literal strings: `'9007199254740993'`, `'0.10'`, `'2024-01-02 03:04:05.123'`, `'{"a": 1}'` reach `params` unchanged.
  - `displaySql` of an update with `O'Brien`, a backslash and NULL equals mysql2 `format(sql, params)` output (`'O\'Brien'`, `NULL`).
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/changeset.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Type families for the `<=>` exclusion by `COLUMN_TYPE` prefix: `float|double|real|json` plus `isBinaryType`.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): validate and build grid changesets by primary key`.

### Task 3: `ChangesetService`, wiring and the `/changes` route

**Files:**
- Create: `server/src/services/db/ChangesetService.ts`
- Modify: `server/src/services/db/dbWiring.ts`, `server/src/routes/databases.ts`, `server/src/middleware/bodyParsers.ts` (`SELF_PARSED` entry with the `pattern` field Plan 3b added: `{ method: 'POST', pattern: /^\/api\/databases\/[A-Za-z0-9-]{1,64}\/changes$/ }`), `server/src/index.ts` (route deps, `changes.closeAll()` in `shutdownServer`)
- Test: `server/src/services/db/ChangesetService.test.ts`, `server/src/routes/databases.test.ts`, `server/src/middleware/bodyParsers.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/services/db/drivers/mysql.integration.test.ts` (opt-in, `ARGUS_TEST_MYSQL_URL`)

**Interfaces:**
- Consumes: Task 2; `DbSession` / `openSession`; `describeDbError`; `withDeadline`.
- Produces:
```ts
export type ChangesetOutcome = { status: 200; body: DbChangesetResponse } | { status: 400 | 404 | 409; error: string };
export class ChangesetService {
  constructor(deps: {
    /** The wiring's single driver (G1): Plan 5 wraps it with the tunnel. */
    driver: Pick<DbDriver, 'openSession'>;
    resolve: (dataSourceId: string) => DbConnectOptions | null;
    dataSource: (id: string) => Pick<DataSource, 'id' | 'name' | 'color' | 'readOnly'> | undefined;
    /** describeTable on the metadata pool (connections.use). */
    describe: (dataSourceId: string, schema: string, table: string) => Promise<DbTableDetail | null>;
    timeoutMs?: number;
  });
  submit(dataSourceId: string, req: DbChangesetRequest): Promise<ChangesetOutcome>;
  /** Destroys in-flight submit sessions (the server rolls them back). Beta off and shutdown. */
  closeAll(): Promise<void>;
}
```
`submit` order: unknown data source → 404 `Data source not found.`; `readOnly` → 409 `This data source is read-only, so its rows can’t be edited.`; `describe` null → 404 `Table not found.`; plan refusal → its status; `dryRun` → `preview` (`displaySql` of each); prod without `confirmed` → `confirm` with the counts; then open the session, `SET SESSION innodb_lock_wait_timeout = 15` (error ignored), `START TRANSACTION`, each statement through `session.run(sql, params, noRowsSink, rejectKill)`; `affectedRows !== 1` → `ROLLBACK` and `failed` (`change` = that index; update/delete message is the concurrency copy from Decisions, insert `The row wasn’t inserted, so nothing was saved.`); a DB error → `ROLLBACK`, `failed` with `describeDbError(err, password)`; `COMMIT` → `applied`; session always closed (destroyed on timeout or fatal). Session-open failure → `failed { change: null }` with the redacted message.
- `DbWiringDeps` unchanged; `createDbWiring` builds `changes` from its single `deps.driver` (the object `ConnectionManager`, `ConsoleService` and `ExportService` get, ruling G1) and returns it (`describe` = `connections.use(id, (pool) => describeTable(pool, schema, table))`); `applyBeta` with the beta off and `shutdownServer` close consoles, connections, `exports.closeAll()`, then `changes.closeAll()` (ruling G5). `DatabaseRouteDeps` gains `changes: Pick<ChangesetService, 'submit'>`.
- Route `POST /:id/changes` (after the existing gates, own JSON parser `express.json({ limit: CHANGESET_BODY_LIMIT })`): `!ID_RE` or unknown → 404; `parseChangeset` null → 400; else the outcome's status and body (`{ error }` for non-200). `DbConnectError` from `describe` → `sendDbError`.

- [ ] **Step 1: Write failing tests** (fake session recording `run` calls and scripted outcomes):
  - happy path: statements in order wrapped by `START TRANSACTION` / `COMMIT`; `applied` counts; session closed; opened with `{ maxExecutionMs: 60000, readOnly: false }`.
  - `a row changed since it loaded rolls everything back`: second of three statements reports `affectedRows: 0` → `ROLLBACK`, no third statement, `failed { change: <its request index> }` with the concurrency copy; `affectedRows: 2` the same.
  - DB error mid-way → `ROLLBACK`, message has no password (password `hunter2` in the fake error text → redacted).
  - timeout (`timeoutMs: 20`, a statement that never settles) → session destroyed, `Stopped after 60 s, so nothing was saved.`; a `COMMIT` that never settles → `The connection dropped while saving. Reload to see what was saved.`
  - read-only → 409 and no session opened; prod without `confirmed` → `confirm` and no session; `dryRun` on prod → `preview`, no session.
  - `closeAll` destroys an in-flight session and its submit resolves `failed`.
  - Routes: `POST /:id/changes` joins `ROUTES`, so the existing `every route refuses exposed requests` (403), 3b Task 0's `every route refuses a request without the renderer secret` (403, even from loopback with no password and with `confirmed: true` in the body) and flag-off (404) tests cover it; 400 on a bad body; a 2 MB body accepted on this route while other routes keep 1 MB (`bodyParsers.test.ts`).
  - Wiring: `beta off closes consoles, connections, exports, then changes` (call order recorded, extending 3b's order test); `changes uses the wiring's driver` (the fake driver passed to `createDbWiring` is the one whose `openSession` a submit calls).
  - Integration (opt-in, live MySQL): InnoDB table `(id INT PK AUTO_INCREMENT, name VARCHAR(20) UNIQUE, n DECIMAL(10,2), d DATETIME(3), j JSON)`: `same-value update and PK change affect one row`; `concurrent change is detected` (another connection updates `name` between load and submit → `failed`, and an earlier delete in the same submit is rolled back); a delete + insert reusing the same unique `name` in one submit succeeds (order); DECIMAL `'0.10'` and DATETIME `'2024-01-02 03:04:05.123'` read back identical; a MyISAM table → 409.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="changeset|Changeset|databases|bodyParsers|wiring"` → FAIL.
- [ ] **Step 3: Implement.** Each `run` races the remaining time to `CHANGESET_TIMEOUT_MS` via `withDeadline`; track whether `COMMIT` was sent to pick the timeout message.
- [ ] **Step 4: Run** → PASS; integration with `ARGUS_TEST_MYSQL_URL` if set; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): submit grid changes in one transaction, one row each`.

### Task 4: Client pending-changes model and editability

**Files:**
- Create: `client/src/app/database/editModel.ts`, `client/src/app/database/editability.ts`
- Test: `client/src/app/database/editModel.test.ts`, `client/src/app/database/editability.test.ts`

**Interfaces:**
- Produces:
```ts
// editability.ts
export type Editability =
  | { editable: true; schema: string; table: string;
      /** Result column indexes of the PK columns, in PK order. */ keyCols: number[];
      /** Per result column: may this cell be edited. */ cellEditable: boolean[];
      /** Per result column: the table column it edits (orgName), or null. */ target: (string | null)[];
      /** The table as describeTable returned it (types, generated, auto-increment). */ detail: DbTableDetail }
  | { editable: false; reason: string };
/** The single source table of a result, or null (no table column, or several tables). */
export function sourceTable(columns: DbResultColumn[]): { schema: string; table: string } | null;
export function resultEditability(columns: DbResultColumn[], detail: DbTableDetail | null, ds: Pick<DataSourceView, 'readOnly'>): Editability;

// editModel.ts
export interface AddedRow { id: string; values: ReadonlyMap<number, DbEditValue> }
export interface PendingEdits {
  updates: ReadonlyMap<number, ReadonlyMap<number, DbEditValue>>;   // data row index → column index → new value
  deleted: ReadonlySet<number>;
  added: readonly AddedRow[];
  /** Full values fetched for truncated cells before editing ("row:col" → value); used as the original. */
  full: ReadonlyMap<string, string>;
}
export const NO_EDITS: PendingEdits;
export function setCell(p: PendingEdits, row: number, col: number, value: DbEditValue, loaded: DbCell): PendingEdits;
export function setAddedCell(p: PendingEdits, id: string, col: number, value: DbEditValue): PendingEdits;
export function addRow(p: PendingEdits, id: string): PendingEdits;
export function deleteRows(p: PendingEdits, rows: number[], addedIds: string[]): PendingEdits;   // added rows are removed, loaded rows marked
export function revertRows(p: PendingEdits, rows: number[], addedIds: string[]): PendingEdits;
export function rememberFull(p: PendingEdits, row: number, col: number, value: string): PendingEdits;
export function pendingCount(p: PendingEdits): number;   // rows touched: updated + deleted + added
export function pasteTargets(matrix: string[][], block: { rows: number[]; cols: number[] }): { row: number; col: number; value: string }[];
export function toChangeset(p: PendingEdits, rows: DbCell[][], e: Extract<Editability, { editable: true }>): DbRowChange[];
/** For the failure banner: the view label of `changes[i]` built by toChangeset ("Row 12" / "New row 2"). */
export function changeTarget(p: PendingEdits, rows: DbCell[][], change: number): { kind: 'row'; row: number } | { kind: 'added'; id: string } | null;
```
Editability reasons, in order (banner copy): `ds.readOnly` → `Read-only: this data source is read-only.`; `sourceTable` null → `Read-only: this result doesn’t come from a single table.`; detail null → `Read-only: the table can’t be found.`; no PK → `Read-only: the table has no primary key.`; binary PK → `Read-only: the table’s primary key is binary.`; a `?` in the schema, table or any column name (mirrors Task 2, G4) → `Read-only: the table’s name or one of its column names holds “?”.`; engine → `Read-only: the table’s engine (<engine>) can’t roll back a failed submit.`; PK columns missing → `Read-only: add the primary key (<names>) to the query to edit rows.`. A cell is editable when its column belongs to the source table, its `orgName` is a table column that is not generated and not binary, and no other result column has the same `orgName`. A PK cell that is a `DbCellLong` makes the row's key unusable → treat the result as not editable (`Read-only: the table’s primary key is binary.` covers binary; a truncated text PK can't exist: max key length is 3072 bytes).

`setCell` rules: a value equal to the loaded cell drops the edit (`null` equals only `null`; a number equals its `String(n)`; a `DbCellLong` equals the remembered full value); editing a deleted row is refused (returns `p`). `toChangeset`: one change per touched row (all of a row's edits in one UPDATE); keys from `keyCols` (the loaded values, numbers kept as numbers); `original` = each edited column's loaded value (`full` for truncated cells); added rows send only the columns given a value.

- [ ] **Step 1: Write failing tests**: `editing back to the original drops the edit` (string, number `42` vs `'42'`, NULL); `empty string is not NULL` (`''` on a NULL cell is a change and vice versa); two edits to one row → one UPDATE with both columns; delete then edit is a no-op; deleting an added row removes it; `revertRows`; `pendingCount`; `pasteTargets` single value fills the block, a 2×2 matrix into a 3×3 block fills 2×2, a matrix bigger than the block fills from the top-left over the matrix size; `toChangeset` keys for a composite PK, `original` from `full` for a truncated cell. Editability: each reason in order, including `a ? in a name is read-only` (table `` a?b ``; a column `` c?`` of the table that the result doesn't select); a join (two tables) → not editable; `SELECT id, name, UPPER(name) AS u` → editable with `u` read-only; `SELECT id AS x, name` → editable (orgName `id`); `SELECT id, name, name` → both `name` cells read-only; generated and binary cells read-only.
- [ ] **Step 2: Run** `npm test -w client -- editModel editability` → FAIL.
- [ ] **Step 3: Implement** (pure, immutable updates; maps copied on write).
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): pending grid changes and editability`.

### Task 5: `EditStore` in the registry, API call, tab dots

**Files:**
- Create: `client/src/app/database/editStore.ts`
- Modify: `client/src/app/database/runStore.ts` (`DbRunRegistry`), `client/src/services/api.ts` (Databases block), `client/src/app/database/DbTabStrip.tsx`, `client/src/app/database/DatabasesSection.tsx`, the component that renders them (`DatabaseSurface` / `useDatabasesUi`), `client/src/index.css`
- Test: `client/src/app/database/editStore.test.ts`, `client/src/app/database/runStore.test.ts`, `client/src/services/api.databases.test.ts`, `client/src/app/database/DbTabStrip.test.tsx` (create if absent), `client/src/app/database/DatabasesSection.test.tsx`

**Interfaces:**
- Produces:
```ts
export interface EditFailure { change: number | null; message: string }
export interface EditState { pending: PendingEdits; submitting: boolean; failure: EditFailure | null }
export class EditStore {
  getSnapshot(): EditState; subscribe(fn: () => void): () => void;
  update(fn: (p: PendingEdits) => PendingEdits): void;   // clears `failure`
  setSubmitting(b: boolean): void; setFailure(f: EditFailure | null): void;
  reset(): void;                                          // NO_EDITS, not submitting, no failure
}
// DbRunRegistry gains:
editsFor(tabId: string, runId: string, index: number): EditStore;   // one per result; a new runId for the tab drops the old run's stores
pendingTabs(): ReadonlySet<string>;                                 // tabs with any pendingCount > 0
subscribePending(fn: () => void): () => void;                       // for useSyncExternalStore
// drop(tabId) and dispose() also drop the tab's edit stores.
api.submitDbChanges(id: string, req: DbChangesetRequest): Promise<DbChangesetResponse>;   // POST /databases/:id/changes; non-200 → ApiError
```
UI decisions: `DbTabStrip` and the sidebar tab rows take `pendingTabIds: ReadonlySet<string>` and show a dot (`aria-label="Unsaved changes"`, `.argus-db-tab-dot`) after the title; hover changes background only (the dot's space is reserved, so rows never reflow).

- [ ] **Step 1: Write failing tests**: `EditStore.update` notifies and clears `failure`; `editsFor` returns the same store for the same `(tab, runId, index)`, and a new `runId` for the tab drops the old ones (and their pending) — the guard that asks first is Task 8's; `pendingTabs` changes when a store becomes non-empty / empty and `subscribePending` fires; `drop(tabId)` clears it. api: path, method, body. Tab strip / section: the dot shows only for ids in `pendingTabIds`.
- [ ] **Step 2: Run** `npm test -w client -- editStore runStore api.databases DbTabStrip DatabasesSection` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): edit stores per result and unsaved-changes dots`.

### Task 6: Editing in `ResultGrid` and the cell viewer

**Files:**
- Modify: `client/src/app/database/ResultGrid.tsx`, `client/src/app/database/CellViewer.tsx`, `client/src/index.css` (`.argus-db-cell[data-edit="modified"|"added"|"deleted"|"failed"]`, `.argus-db-cell-editor`)
- Create: `client/src/app/database/CellEditor.tsx`
- Test: `client/src/app/database/ResultGrid.test.tsx`, `client/src/app/database/CellViewer.test.tsx`, `client/src/app/database/CellEditor.test.tsx`

**Interfaces:**
- Consumes: Task 4 (`Editability`, `PendingEdits`, `pasteTargets`), Plan 3b `GridSelection` / `selectedBlock` (3b's copy and selection export clamp to loaded rows, so added rows are never copied, G14).
- Produces — `ResultGrid` gains an optional `edit` prop (absent → read-only grid exactly as today):
```ts
interface GridEditProps {
  editability: Extract<Editability, { editable: true }>;
  pending: PendingEdits;
  /** Highlight for the failed change's row. */
  failed: { kind: 'row'; row: number } | { kind: 'added'; id: string } | null;
  onEdit(edits: { row: number; col: number; value: DbEditValue }[]): void;   // data row indexes
  onEditAdded(id: string, col: number, value: DbEditValue): void;
  onAddRow(): void;
  onDelete(rows: number[], addedIds: string[]): void;
  onRevert(rows: number[], addedIds: string[]): void;
  /** Full text of a truncated cell before editing; rejects when it can't be fetched. */
  loadFull(row: number, col: number): Promise<string>;
  /** Opens the cell viewer in edit mode (long / multi-line / JSON values). */
  onEditLong(target: { row: number; col: number } | { id: string; col: number }, value: DbEditValue): void;
  onSubmit(): void;   // ⌘S
  onPasteSkipped(count: number): void;
}
<CellEditor initial: string | null onCommit(value: DbEditValue, move: 'down' | 'right' | 'none') onCancel() />
// CellViewer gains: editing?: { onApply(value: DbEditValue): void; onCancel(): void }
```
UI decisions: added rows render after the loaded rows (gutter `+`), `rowCount` = loaded + added; a modified cell gets the `--info-bg` tint, an added row `--diff-add`, a deleted row a strike-through with muted text, the failed row `--danger-bg` (background / decoration only, never size). Enter, F2 or double-click on an editable cell edits: values with a newline, over 1 000 chars, or in a `json` column go to `onEditLong`; others open `CellEditor` (an input over the cell: Enter commits and moves down, Tab commits and moves right, Escape cancels, blur commits). A truncated cell first awaits `loadFull` (cell shows a muted `Loading…`); a rejection toasts `This value can’t be edited because it can’t be loaded in full.` A non-editable cell keeps Plan 3a's Enter → `onOpenCell`. ⌥⌘N → `onAddRow` and moves the active cell to the new row; ⌫ / Delete → `onDelete` (selection rows, else the active row) through keydown **and** the Edit menu `delete` role's effect on the focused grid (ruling G7); paste is handled in the grid's DOM **`paste` event** (the `paste` role owns ⌘V in Electron): `clipboardData.getData('text/plain')` → papaparse TSV → `pasteTargets` over editable cells → `onEdit` + `onPasteSkipped`, `preventDefault()` always; ⌘S → `onSubmit`. Copying a selection that covers added rows copies only the loaded rows in it (3b, G14). Context menu (Title Case) on a cell: `Edit`, `Set to NULL`, `Add Row`, `Delete Row` / `Delete Rows`, `Revert Row` / `Revert Rows`, disabled where they don't apply; binary cells offer none of the edit items. `CellViewer` edit mode: textarea with the value, buttons `Apply`, `Set to NULL`, `Cancel`.

- [ ] **Step 1: Write failing tests**: without `edit` the grid renders as before (existing tests untouched); double-click an editable cell → input with its text, Enter → `onEdit([{ row, col, value }])` with the **data** row index under a sort; Escape → no call; a NULL cell opens empty and committing empty text sends `''` (not null); a multi-line value calls `onEditLong`; a truncated cell awaits `loadFull` then edits the full text; a rejected `loadFull` toasts and opens nothing; generated / binary / computed cells don't edit; `data-edit` attributes for modified / added / deleted / failed; ⌥⌘N, ⌫ with a two-row selection, ⌘S call their props; `paste uses the DOM paste event` — a dispatched `ClipboardEvent('paste')` carrying `"a\tb\nc\td"` over a selection with one read-only column → `onEdit` gets the editable cells, `onPasteSkipped(1+)`, and the event is `defaultPrevented` (no keydown needed); a selection over two loaded rows and one added row copies two rows (G14); context menu items and their disabled states. `CellEditor` commit / cancel / Tab. `CellViewer` edit mode Apply / Set to NULL / Cancel.
- [ ] **Step 2: Run** `npm test -w client -- ResultGrid CellViewer CellEditor` → FAIL.
- [ ] **Step 3: Implement.** The editor input reports focus like Monaco does (`noteEditorFocused` / `noteEditorBlurred`) so global shortcuts don't steal typing. While the `CellEditor` input has focus, the grid's `paste` / `copy` handlers stand aside (the input gets native behaviour).
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS. **Manual check in real Electron over CDP** (`npm run dev`, port 9222, memory: live renderer debugging): ⌘V and Edit ▸ Paste fill the selection; ⌫ and Edit ▸ Delete mark the selected rows deleted; ⌥⌘N adds a row. jsdom can't see menu accelerators, so this step is required.
- [ ] **Step 5: Commit** `feat(db): edit cells, add, delete and paste rows in the grid`.

### Task 7: Edit bar — Submit, Revert, Preview SQL, prod confirm, failures

**Files:**
- Create: `client/src/app/database/useGridEdits.ts`, `client/src/app/database/GridEditBar.tsx`, `client/src/app/database/PreviewSqlSheet.tsx`
- Modify: `client/src/app/database/ResultsPanel.tsx` (passes `edit` to `ResultGrid`, renders the bar or the read-only banner; reads the `dataSource: DataSourceView` prop that 3b Task 5 introduced, ruling G8), `client/src/index.css`
- Test: `client/src/app/database/useGridEdits.test.ts`, `client/src/app/database/GridEditBar.test.tsx`, `client/src/app/database/ResultsPanel.test.tsx`

**Interfaces:**
- Consumes: Tasks 4–6; `api.describeDbTable`, `api.fetchDbCell`, `api.submitDbChanges`; `offerUndo`; `AlertSheet`; `toastError`.
- Produces:
```ts
function useGridEdits(args: {
  dataSource: DataSourceView; result: StatementResult; store: EditStore;
  /** Reloads the result after a successful Submit (table tab: page query; console: this statement alone). */
  reload(): void;
}): {
  editability: Editability | null;          // null while the table detail loads
  state: EditState;
  grid: GridEditProps | undefined;           // undefined unless editable
  submit(): Promise<void>; preview(): Promise<string[]>; revertAll(): void;
  confirm: { target: string; updates: number; inserts: number; deletes: number } | null;
  confirmSubmit(): Promise<void>; dismissConfirm(): void;
};
<GridEditBar count submitting failure: string | null onSubmit onRevert onPreview />
<PreviewSqlSheet isOpen statements: string[] | null loading error onClose onSubmit />
```
Flow: the table detail is fetched once per `(dataSource, schema, table)` with `describeDbTable` (failure → `InlineErrorState` in place of the bar, grid read-only). `submit`: nothing pending → no-op; prod source → `confirm` set (no request yet); else `api.submitDbChanges({ schema, table, changes: toChangeset(...) })`. `confirmSubmit` sends `confirmed: true`; a server `confirm` answer (prod set elsewhere meanwhile) opens the same sheet. `applied` → `store.reset()`, toast `Saved N changes.`, `reload()`. `failed` → `store.setFailure`; the bar shows `<target label>: <error> Nothing was saved.` (target from `changeTarget`; a loaded row's label is its 1-based **view** position through the grid's `onSortChange` order, an added row `New row N`), grid gets `failed`. ApiError (400 / 404 / 409) → `toastError`. `revertAll` → snapshot, `reset()`, `offerUndo({ message: 'Reverted N changes.', undo: restore snapshot })`.

UI decisions: the bar sits above the grid only while the result is editable: left `N changes` (muted when 0), right `Preview SQL…`, `Revert`, `Submit` (primary; disabled at 0 or while submitting; tooltip `Submit ⌘S`). Not editable → a muted banner with the editability reason (no bar). Prod `AlertSheet`: title `Submit N changes to <data source>?`, message `<u> updates, <i> inserts and <d> deletes in <schema>.<table>. This can’t be undone.` (counts of 0 left out of the sentence), `confirmLabel="Submit changes"`, `confirmDestructive`. Preview sheet: statements in a read-only code block (syntax via `HighlightedCode` `sql`), `Copy` and `Submit` buttons; on prod its Submit goes through the same `AlertSheet`.

- [ ] **Step 1: Write failing tests** (api mocked): a non-prod Submit sends the changeset and on `applied` resets, toasts and calls `reload`; prod → sheet first, nothing sent until Confirm, then `confirmed: true`; `failed { change: 1 }` keeps pending, sets the failure text `Row 3: … Nothing was saved.` for the right row under a sort; a `confirm` response opens the sheet; Revert all resets and its Undo restores the exact pending state; preview calls `dryRun: true` and lists the statements; read-only data source → banner `Read-only: this data source is read-only.`, no bar, grid without `edit`; detail fetch failure → inline error; editing a truncated cell goes through `fetchDbCell` and `rememberFull`.
- [ ] **Step 2: Run** `npm test -w client -- useGridEdits GridEditBar ResultsPanel` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS (`copy.test.ts`, `feedbackSurfaces.test.ts`).
- [ ] **Step 5: Commit** `feat(db): submit, revert and preview grid changes`.

### Task 8: Guard pending changes; console wiring

**Files:**
- Create: `client/src/app/database/useDiscardGuard.ts`
- Modify: `client/src/app/database/ConsoleTab.tsx` (Run / Run all through the guard; `reload` = `store.run([result.sql])`), `client/src/app/database/TableTab.tsx` (Refresh through the guard; `reload` = re-run with the current query), `client/src/app/database/useDatabasesUi.tsx` (closing a tab or deleting its data source with pending changes asks first)
- Test: `client/src/app/database/useDiscardGuard.test.ts`, `client/src/app/database/ConsoleTab.test.tsx`, `client/src/app/database/TableTab.test.tsx`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Produces: `useDiscardGuard(count: () => number): { guard(action: () => void): void; sheet: ReactNode }` — runs `action` at once when `count() === 0`, else shows the `AlertSheet` (title `Discard N changes?`, message `The rows will be replaced, so these changes will be lost.` — for closing a tab: `Closing the tab loses these changes.`, `confirmLabel="Discard changes"`, `confirmDestructive`) and runs it on confirm.

- [ ] **Step 1: Write failing tests**: `rerun with pending changes asks first` (console ⌘↵ with a pending edit shows the sheet; Cancel keeps rows and pending; Discard runs and the old run's edit stores are dropped); no pending → no sheet; `load more keeps pending changes`; switching DB tabs and back keeps pending (registry); closing a tab with pending asks, without pending closes at once; a successful console Submit re-runs only that statement.
- [ ] **Step 2: Run** `npm test -w client -- useDiscardGuard ConsoleTab TableTab useDatabasesUi` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): ask before replacing rows with unsaved changes`.

### Task 9: Table tab filter and server-side ORDER BY

**Files:**
- Modify (server): `server/src/services/db/ConsoleService.ts` (dep `primaryKey` → `describe`), `server/src/services/db/dbWiring.ts`, `server/src/socket/dbHandler.ts` (`parseRun` validates `table`)
- Modify (client): `client/src/app/database/runStore.ts` (`runTable`), `client/src/app/database/TableTab.tsx`, `client/src/app/database/ResultGrid.tsx` (`serverSort` prop), `client/src/index.css`
- Test: `server/src/services/db/ConsoleService.test.ts`, `server/src/socket/dbHandler.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/services/db/ConsoleService.integration.test.ts` (opt-in), `client/src/app/database/runStore.test.ts`, `client/src/app/database/TableTab.test.tsx`, `client/src/app/database/ResultGrid.test.tsx`

**Interfaces:**
- Consumes: `DbTableQuery` (Task 1), `classifyStatement`, `quoteIdent`.
- Produces:
  - `ConsoleServiceDeps.primaryKey` is replaced by `describe: (dataSourceId: string, schema: string, table: string) => Promise<DbTableDetail | null>` (wiring passes the same `describeTable` it gives `ChangesetService`).
  - Table tab SQL: `base = SELECT * FROM T[ WHERE (\n<filter>\n)][ ORDER BY `c` ASC|DESC[, `pk…`]]` — with no `orderBy`, PK order as today; with one, the PK columns other than `c` follow as tiebreak; page = `` `${base} LIMIT 501 OFFSET ${n}` `` with **`params: []`** (ruling G4: replaces 3a's `OFFSET ?` / `params: [0]`), where `n` is the loaded row count, checked `Number.isSafeInteger(n) && n >= 0` before it is inlined (else the run is refused as invalid). `statementOf` returns `base` (filter and order included) with `params: []`. `servable` classifies `base` again for table tabs.
  - Run refusals (ack `{ ok: false, error }`): `classifyStatement(base) === 'write'` → `The filter can only read data.`; `orderBy.column` not a table column → `Can’t sort by <name>: it isn’t a column of this table.`; detail null → `Table not found.`
  - `parseRun`: `table` absent, or an object with optional `filter` (string, ≤ `FILTER_MAX_CHARS`; whitespace-only treated as absent) and optional `orderBy { column: 1–64 chars, dir: 'asc' | 'desc' }`; anything else → the existing invalid-request ack.
  - `RunStore.runTable(query: DbTableQuery): Promise<DbRunAck>` (sends `table`; same busy / disposed rules as `run`); the store remembers the last query (`lastTable(): DbTableQuery`) so Refresh and `reload` reuse it.
  - `ResultGrid` gains `serverSort?: { column: string | null; dir: SortDir | null; onSort(column: string, dir: SortDir | null): void }`: when set, header click cycles asc → desc → none through `onSort` (no local sort) and the arrow shows the server order, and the grid reports `onSortChange(null)` (identity) so 3b's copy and Task 7's row labels map view rows 1:1 (ruling G14).

UI decisions: the table tab toolbar gets a filter field labelled `WHERE` (monospace input, placeholder `id > 100 AND status = 'active'`, Enter applies, Escape clears and applies when it had applied text), plus the existing `Refresh`. An applied filter shows a `Clear filter` icon button. Filter, sort and Refresh go through `useDiscardGuard` (Task 8). A refused or failing filter shows the error result as any statement error does.

- [ ] **Step 1: Write failing tests**: server — filter composes `` SELECT * FROM `s`.`t` WHERE (\nid > 1\n) ORDER BY `id` LIMIT 501 OFFSET 0 `` with `params: []`; `a ? in the filter keeps paging` — filter `name = '?'` gives `params: []` and Load more sends `OFFSET 500` inlined; a table named `` a?b `` pages the same way; a non-integer or negative offset never reaches the SQL; `orderBy { column: 'name', dir: 'desc' }` → `` ORDER BY `name` DESC, `id` ``; composite PK tiebreak skips the sort column; a filter `1 INTO OUTFILE '/tmp/x'` or `1 FOR UPDATE` is refused before a session opens; an unknown sort column is refused; Load more keeps filter and order (`OFFSET 500`); `statementOf` returns the filtered, ordered base; a filter ending in `-- x` still pages (newline). `parseRun` rejects a non-object `table`, a 4097-char filter, a bad `dir`. Integration (opt-in): `1); DELETE FROM t WHERE (1` fails with a syntax error and the table keeps its rows. Client — `runTable` sends `table`; Refresh reuses the last query; header click with `serverSort` calls `onSort`, does not reorder locally, and reports `onSortChange(null)`; the filter field applies on Enter and clears on Escape.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="ConsoleService|db:|dbHandler|wiring"` and `npm test -w client -- runStore TableTab ResultGrid` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Manual check** in `npm run dev`, beta on, VPN up, Rebrandly **test** source (never prod for writes): open a table tab → filter `id < 100`, sort by a column both ways, Load more keeps the order; edit two cells, add a row (⌥⌘N, leave the auto-increment id empty), delete a row, Preview SQL shows `UPDATE … <=>`, `INSERT`, `DELETE` with values; Submit → `Saved 4 changes.` and the page reloads with the new id; change a row in another client, edit it here, Submit → rolled back with the row highlighted and nothing saved (check with a SELECT); paste a 2×2 block from Numbers; Revert all then Undo; a console `SELECT id, name FROM t` is editable, a join shows the banner; a source marked read-only shows the banner; a prod-colored throwaway source asks before Submit; the tab shows the dot while changes are pending and closing it asks first.
- [ ] **Step 6: Commit** `feat(db): table tab filter and server-side sort`.
