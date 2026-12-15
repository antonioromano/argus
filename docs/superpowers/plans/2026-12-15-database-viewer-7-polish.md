# Database viewer — Plan 7: statement highlight, manual transactions, DELIMITER

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind `betaDatabase`, the console tints the statement ⌘↵ would run (with a gutter bar, a stronger tint while it runs); console scripts honor `DELIMITER` so stored procedures, functions and triggers can be created; and each console tab gets Auto / Manual transaction mode with an open-transaction badge, Commit / Roll back, idle close suspended while a transaction is open, close / quit prompts, a toast when a transaction is lost, and grid Submits that go into an open transaction instead of committing it.

**Architecture:** Client: `sqlStatements.ts` becomes delimiter-aware (`parseScript`, `delimiterAt`); one Monaco helper (`statementHighlight.ts`) draws the current statement from the same `statementAt`, coalesced per animation frame. Server: the mysql2 session reports `SERVER_STATUS_IN_TRANS` / `SERVER_STATUS_AUTOCOMMIT` after every statement (`DO 0` refreshes them after an error); `ConsoleService` keeps a `DbTxState` per console tab, suspends idle close while open, reports every way a transaction can be lost through one choke point, and runs Commit / Roll back / mode changes through two new socket events. A grid Submit names its console tab; with a transaction open there it runs on that session inside `SAVEPOINT … RELEASE SAVEPOINT`. A `DbTxRegistry` per window holds the states (workspace seed + `db:tx` events, highest `seq` wins). Electron main asks before quit and window close through a pure prompt module; a small marker file turns a crash into a toast on the next launch.

**Tech Stack:** mysql2 callback session (`conn.serverStatus`), Express, Socket.io, node:test (+tsx), React + Vitest, Monaco decorations / markers, Electron `dialog.showMessageBox`.

**Spec:** `docs/superpowers/specs/2026-12-15-database-viewer-plan7-design.md` (binding), amending `docs/superpowers/specs/2026-12-14-database-viewer-design.md` ("Console", transaction bullet). Rulings G1–G18 and the Plans 1–6 rulings in `docs/superpowers/rulings/2026-12-14-database-viewer-rulings.md` are binding history (G5 close order, G17 put manual transactions here). **The code on the branch is the authority for names**; this plan was written against `feat/database-viewer-7` at `f1a80948`.

## Global Constraints

- Everything in Plans 3a–6's Global Constraints holds: root deps only (this plan adds none); server and electron `import type` only from `@argus/shared` (a value such as `MAIN_WINDOW_ID` is duplicated, never imported); no secret, SQL text or row value in any log, socket broadcast or native dialog; every new `db:*` socket event gets a refusing handler for non-renderer sockets and re-checks the beta flag (ruling G2); broadcasts go to the `db:local` room only, never `io.emit`; `npm run verify` green before **every** commit.
- The server still runs **one statement per call** (`multipleStatements: false`). A `DELIMITER` line is never sent and is not a statement.
- MySQL status bits, exact: `SERVER_STATUS_IN_TRANS = 0x0001`, `SERVER_STATUS_AUTOCOMMIT = 0x0002`. The server is the only authority on whether a transaction is open.
- Exact copy fixed by the spec: lost toast `The transaction on <data source> was rolled back because the connection closed.` (warn tone).
- Prod confirmation: `COMMIT` (typed or the Commit button) always asks on a prod-colored source; Roll back never asks; the strict transaction-control grammar of Task 5 skips the confirmation and stays `write` for the read-only refusal.
- Feedback surfaces (`docs/design/feedback-surfaces.md`): in-app questions are `AlertSheet`; native `dialog.showMessageBox` only for quit and window close; never `window.confirm`; Commit is irreversible, so no Undo toast. UI copy per `docs/design/writing-guide.md`: sentence case in the app, Title Case for native dialog buttons (matching the existing quit dialogs) and menu items; nouns "data source", "console", "transaction".
- Styles: tokens only (`client/src/tokens/tokens.css`), rules in `client/src/index.css`; no raw colors; the highlight is background only and never changes line height or layout; `argus/no-raw-style-scale` in style objects.
- Errors: `toastError()` / `describeError()` in the client, `describeDbError(err, password)` on the server.
- Agent (MCP) sessions are separate connections: nothing in this plan touches `AgentDbService`.
- Opt-in integration tests read `ARGUS_TEST_MYSQL_URL` (a throwaway MySQL 8.4); never print it or write it into a file.

## Decisions this plan makes (spec left them open)

- Ruling: Run all with a refused `DELIMITER` line runs nothing; ⌘↵ on a statement above the line still runs — a half-run script on prod is worse than none — cost if wrong: the user fixes the line (or runs statements one by one) before running earlier statements together.
- Ruling: `DELIMITER` alone, and any text after the delimiter word on its line, are refused like a quote is (`Line N: …` copy in Task 1) — silently ignoring text there could hide a statement — cost if wrong: a trailing comment must move to its own line.
- Ruling: the delimiter is matched exactly (case-sensitive) and before comment starts, outside quotes and block comments, as the `mysql` CLI does — cost if wrong: `DELIMITER #` turns off `#` comments until `DELIMITER ;`.
- Ruling: a selection run starts with the delimiter in effect at the selection's start (`SqlEditor` reports the selection's start offset) — selecting a procedure under `DELIMITER $$` runs it as one statement — cost if wrong: an `onRun` / `onCursor` signature change.
- Ruling: a refused `DELIMITER` line is shown inline only — a Monaco error marker on the line and a warn caption in the console toolbar; Run / Run all of refused statements do nothing more (no toast) — feedback surfaces: an error tied to visible text stays inline — cost if wrong: a Run that does nothing relies on the visible caption.
- Ruling: highlight tokens — tint `--accent-bg`, in-flight tint `--accent-glow`, gutter bar `--accent`; Monaco's line-decorations gutter keeps its default width at all times so the bar never shifts layout — cost if wrong: a CSS tweak.
- Ruling: the server reads the flags from mysql2's `conn.serverStatus`, which both OK packets and result-set EOF packets update (verified on MySQL 8.4 at 127.0.0.1:33306: `BEGIN` → 0x4003, a `SELECT` inside → 0x23, `COMMIT` → 0x4002, DDL inside `BEGIN` → IN_TRANS cleared). After a failed or stopped statement no status arrives (a duplicate-key error left 0x03 untouched), so the session runs `DO 0`: it touches no table, so with `autocommit = 0` it still opens no transaction (verified: 0x00) — cost if wrong: one round trip after each error.
- Ruling: the reported mode follows the session's AUTOCOMMIT flag, so a typed `SET autocommit = 0` / `= 1` moves the switch (and `= 1` commits, which the flags then show) — one authority — cost if wrong: none.
- Ruling: the mode lives in server memory per console tab and is re-applied when the tab's session reopens; it is not persisted (app restart → Auto) — matches the session's lifetime, no workspace file change — cost if wrong: the user switches to Manual again after a restart.
- Ruling: in Manual mode a statement that reads a table opens a transaction (MySQL sets IN_TRANS; verified) and the badge shows it, so idle close stops until Commit / Roll back, as DataGrip does — cost if wrong: a forgotten Manual console holds its session and snapshot until closed.
- Ruling: Commit / Roll back / mode changes are their own socket events (`db:tx-end`, `db:tx-mode`), not a `db:run`, so they never replace the console's results — cost if wrong: two more events.
- Ruling: a Submit into an open transaction runs `SAVEPOINT argus_grid_submit`, its statements (each exactly one row), then `RELEASE SAVEPOINT argus_grid_submit`; any failure runs `ROLLBACK TO SAVEPOINT argus_grid_submit` — all-or-nothing holds without touching the user's own work — cost if wrong: a user savepoint with that exact name is replaced.
- Ruling: console results always send their `tabId` with a Submit; the server decides (open transaction on that tab → into it; else its own transaction as today) and says which in `applied.inTransaction` — cost if wrong: none.
- Ruling: a Submit into an open transaction on prod still asks first (Plan 4's rule unchanged) — cost if wrong: one sheet for changes not yet committed.
- Ruling: in the tab-close sheet, **Commit and close** counts as the prod confirmation (the sheet names the data source) — cost if wrong: one sheet instead of two on prod.
- Ruling: closing a window does not end its transactions (console sessions live on the server); the window-close dialog lists the transactions of consoles that window owns and offers Cancel / Close Window as a reminder — see "Spec conflicts" — cost if wrong: an extra dialog.
- Ruling: the quit dialog offers Cancel (default) / Roll Back and Quit, no "Commit all" — a prod commit needs its own confirmation — cost if wrong: the user cancels and commits first.
- Ruling: quit asks about transactions before the existing stop-all / direct-session dialogs — cost if wrong: up to two dialogs.
- Ruling: the lost toast shows only in the console's owner window (`DbTxLost.windowId`; unowned → the main window) — cost if wrong: a loss while that window reloads is not toasted (residual).
- Ruling: open transactions are recorded in `<dataDir>/dbtx.json`; markers left at startup (a crash or a kill) become one lost toast each on the first workspace load — the spec lists an app crash — cost if wrong: a small store and one write per open / close.
- Ruling: quit and beta off roll back without a toast (quit already asked; beta off is a residual) — cost if wrong: turning the beta off loses an open transaction silently.
- Ruling: Disconnect, a data source edit that reconnects, and a delete don't ask; they roll back and toast — the spec lists prompts only for tab close, window close and quit — cost if wrong: a stray Disconnect loses a transaction (with a toast).
- Ruling: transaction-control statements are dropped from the prod confirm sheet's list when mixed with writes (only statements that need asking are listed); `BEGIN WORK`, `ROLLBACK AND CHAIN`, `ROLLBACK RELEASE` and anything else outside the grammar ask as before; `START TRANSACTION` takes a comma-separated list of the three characteristics, as MySQL's grammar does — cost if wrong: none.
- Ruling: the button says **Roll back** (a verb, writing guide), not "Rollback" — cost if wrong: none.
- Ruling: `DbTxState.seq` grows per tab on every change; the renderer keeps the highest — a workspace fetch racing an event can't resurrect an old state — cost if wrong: none.
- Ruling: the badge reads `Transaction open · m:ss` (`h:mm:ss` past an hour) from the server's `since`, the start of the statement that opened it; tooltip `Open since HH:MM. Commit or roll back to end it.` — cost if wrong: none.
- Ruling: the driver reports a dropped connection at once through `DbSessionInit.onGone` (not at the next run), so the badge and the toast don't lag — cost if wrong: one more init callback.
- Ruling: a Submit into an open transaction is bounded by `CHANGESET_TIMEOUT_MS` through the console's own stop path (KILL QUERY, else destroy → lost toast) — cost if wrong: none.

## Spec conflicts found

- Main spec ("Console"): "closing the console, the window or the app asks Commit / Rollback". The Plan 7 addendum says window / quit "asks first" with a native dialog listing how many. The addendum governs: quit offers Roll Back and Quit (no commit), the tab-close sheet offers both.
- Addendum: "closing a window … with any open transaction asks first" assumes a window close ends them. It doesn't: sessions are per tab on the server and survive the window (another window shows "Open in another window" → Show here). The dialog is kept as a reminder (ruling above); the user may want it dropped.

## Review Focus

1. **Typing while a ⌘↵ run is in flight** — the strong tint follows the text (a sticky decoration, not stale offsets) and clears when the run ends even though the text changed. (Task 2 test `the running tint follows edits and clears at the end`.)
2. **A hand-typed `COMMIT`, DDL (implicit commit) or `SET autocommit = 1` in Manual mode** — the badge goes, the switch shows Auto after `SET autocommit = 1`, idle close resumes. (Task 4 integration `DDL inside a transaction clears IN_TRANS`; Task 6 test `typed SET autocommit flips the reported mode`.)
3. **A renderer reload or a second window while a transaction is open** — the badge returns with the original `since`, and a workspace fetch older than a `db:tx` event never overwrites it. (Task 9 test `a stale workspace never overwrites a newer event`.)
4. **The server rolls back the user's transaction during a Submit into it** (deadlock, lock-wait abort) — the savepoint is gone, so Argus must say the transaction was rolled back and clear the badge, never "Saved". (Task 8 test `a server-side rollback during the submit is reported`.)
5. **`DELIMITER $$` with Windows line endings, or indented** — `\r` ends the word, leading spaces are allowed, `$$` still ends the block. (Task 1 test `CRLF and indentation`.)

---

### Task 1: Delimiter-aware splitter (client, pure)

*Independent of Tasks 2, 4, 5.*

**Files:**
- Modify: `client/src/app/database/sqlStatements.ts`
- Test: `client/src/app/database/sqlStatements.test.ts`

**Interfaces:**
- Produces:
```ts
/** The refused DELIMITER line: offsets into the text, 1-based line, the inline copy. */
export interface DelimiterProblem { start: number; end: number; line: number; message: string }
export interface SqlScript { spans: SqlSpan[]; problem: DelimiterProblem | null }
/** `delimiter`: the terminator in effect at the start of `text` (default ';'). Spans after a refused line are dropped. */
export function parseScript(text: string, delimiter?: string): SqlScript;
export function splitSql(text: string, delimiter?: string): SqlSpan[];          // parseScript(text, delimiter).spans
export function statementAt(text: string, offset: number): SqlSpan | null;     // same pick rule as today; null at or after a refused line
/** The terminator in effect at `offset` (after every DELIMITER line before it); null at or after a refused line. */
export function delimiterAt(text: string, offset: number): string | null;
```
Rules: a `DELIMITER` command is recognized only where a statement may start (the segment so far holds only whitespace and comments) and only when nothing but spaces / tabs precedes it on its line; the keyword is case-insensitive and must be followed by whitespace or the end; the delimiter is the next run of characters `> ' '` (so `\r` ends it); the command ends at the newline. It runs in both quote readings (the existing backslash / NO_BACKSLASH_ESCAPES fallback). Problem copy (exact): a quote, backtick or backslash in the word → `Line N: a delimiter can’t contain a quote, backtick or backslash.`; no word → `Line N: DELIMITER needs a delimiter after it, such as $$.`; anything but whitespace after the word → `Line N: put nothing after the delimiter on its line.`

- [ ] **Step 1: Write failing tests** (`sqls(text)` helper as today):
  - `DELIMITER $$ makes a procedure one statement`: `'DELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND$$\nDELIMITER ;\nCALL p();'` → `['CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND', 'CALL p()']`; `delimiter //` (lower case) works the same.
  - `CRLF and indentation`: `'  DELIMITER $$\r\nSELECT 1$$\r\nSELECT 2$$'` → `['SELECT 1', 'SELECT 2']`.
  - not a command: mid-statement `'SELECT 1\nDELIMITER $$'` → `['SELECT 1\nDELIMITER $$']`; inside a string `"SELECT '\nDELIMITER $$\n'; SELECT 2"` and inside `/* … */` → split on `;` as before; `'SELECT 1; DELIMITER $$'` on one line → `['SELECT 1', 'DELIMITER $$']`.
  - `$$` inside a quote or a comment doesn't end a statement; `;` doesn't split under `$$`; the delimiter wins over `#`: `'DELIMITER #\nSELECT 1#SELECT 2#'` → `['SELECT 1', 'SELECT 2']`.
  - refusals: `DELIMITER '$$'`, `` DELIMITER `x` ``, `DELIMITER a\b`, `DELIMITER`, `DELIMITER $$ -- note` each give `problem` with the exact copy, `line` and the line's offsets; `parseScript('SELECT 1;\nDELIMITER "x"\nSELECT 2;')` → spans `['SELECT 1']`.
  - `statementAt`: a cursor inside the procedure body returns the whole `CREATE …` span; a cursor after a refused line → null; the cursor on a `DELIMITER` line returns the statement before it.
  - `delimiterAt`: `$$` inside the block, `;` after `DELIMITER ;`, `;` at 0, null after a refused line.
  - `splitSql('SELECT 1$$ SELECT 2$$', '$$')` → `['SELECT 1', 'SELECT 2']`.
  - Every existing test passes unchanged.
- [ ] **Step 2: Run** `npm test -w client -- sqlStatements` → FAIL.
- [ ] **Step 3: Implement** inside the existing `scan` (a `delimiter` state; a match check before the comment checks); update the file's header comment.
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): DELIMITER-aware statement splitting`.

### Task 2: Current statement highlight

*Independent of Tasks 1, 4, 5.*

**Files:**
- Create: `client/src/app/database/statementHighlight.ts`
- Modify: `client/src/app/database/SqlEditor.tsx` (attach the helper; `runningRange` prop), `client/src/app/database/ConsoleTab.tsx` (remember the ⌘↵ span), `client/src/index.css`
- Test: `client/src/app/database/statementHighlight.test.ts`, `client/src/app/database/SqlEditor.test.tsx`, `client/src/app/database/ConsoleTab.test.tsx`

**Interfaces:**
- Consumes: `statementAt` (today's signature; Task 1 makes it delimiter-aware without changing it).
- Produces:
```ts
export interface TextRange { start: number; end: number }
/** What ⌘↵ would run, or null (no statement, or a non-empty selection). */
export function currentStatementRange(text: string, offset: number, selectionEmpty: boolean): TextRange | null;
export interface StatementHighlight { setRunning(range: TextRange | null): void; dispose(): void }
export function attachStatementHighlight(editor: monaco.editor.IStandaloneCodeEditor, m: typeof monaco): StatementHighlight;
// SqlEditor gains: runningRange?: TextRange | null
```
Two `createDecorationsCollection()`s: current (`className: 'argus-db-stmt'`, `linesDecorationsClassName: 'argus-db-stmt-gutter'`) and running (`className: 'argus-db-stmt-running'`, `stickiness: NeverGrowsWhenTypingAtEdges`, set once from offsets when the run starts, so Monaco moves it with edits). Shown whether or not the editor has focus. Content and cursor-selection changes schedule at most one `requestAnimationFrame`; the frame reads the model's text and the cursor offset and calls `currentStatementRange`. CSS: `.argus-db-stmt { background: var(--accent-bg) }`, `.argus-db-stmt-running { background: var(--accent-glow) }`, `.argus-db-stmt-gutter` a 2px `var(--accent)` left border inside the default gutter width. ConsoleTab keeps the span it sent for a ⌘↵ / Run (current mode, no selection) and passes it as `runningRange` while `state.running`; it clears it when running ends, on Run all / a selection run, and when the discard guard or the prod sheet is dismissed.

- [ ] **Step 1: Write failing tests**:
  - `currentStatementRange`: the span of `statementAt`; null with a selection; null for empty text.
  - `one recompute per frame` (rAF faked, `statementAt` counted through `vi.mock('./sqlStatements.js')`): 50 cursor events before a frame → one `statementAt` call and one `set` on the current collection.
  - a non-empty selection clears the current decoration; an empty one brings it back; `dispose` cancels a pending frame and clears both collections.
  - `the running tint follows edits and clears at the end`: `setRunning({start,end})` sets the running collection once; a content change doesn't re-set it from offsets; `setRunning(null)` clears it.
  - SqlEditor: the fake editor gets `createDecorationsCollection`; changing `runningRange` calls `setRunning`.
  - ConsoleTab: ⌘↵ passes the statement's range to `SqlEditor` while running and null after `end`; Run all passes null; a run the discard guard cancelled leaves null on a later Run all.
- [ ] **Step 2: Run** `npm test -w client -- statementHighlight SqlEditor ConsoleTab` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Manual check** in real Electron (`npm run dev`, beta on, a local MySQL source), over CDP 9222 as in memory "Live renderer debugging": the tint and gutter bar cover exactly the statement ⌘↵ runs, in dark and light themes; line height doesn't change; a selection hides it; ⌘↵ on `SELECT SLEEP(3)` shows the stronger tint for the run.
- [ ] **Step 6: Commit** `feat(db): highlight the statement the console would run`.

### Task 3: DELIMITER in the console

*Needs Tasks 1 and 2 (same files as Task 2).*

**Files:**
- Modify: `client/src/app/database/SqlEditor.tsx` (selection start; `problem` marker), `client/src/app/database/ConsoleTab.tsx`
- Test: `client/src/app/database/SqlEditor.test.tsx`, `client/src/app/database/ConsoleTab.test.tsx`

**Interfaces:**
- Consumes: `parseScript`, `splitSql`, `statementAt`, `delimiterAt` (Task 1).
- Produces:
```ts
export interface SqlSelection { text: string; start: number }
// SqlEditor: onRun(mode: SqlRunMode, text: string, selection: SqlSelection | null, offset: number): void
//            onCursor?(selection: SqlSelection | null, offset: number): void
//            problem?: DelimiterProblem | null   → m.editor.setModelMarkers(model, 'argus-db-delimiter', [Error marker over the line, message])
```
ConsoleTab: `problem = parseScript(useDeferredValue(text)).problem`, shown as `<Text size="caption" tone="warn" role="status">` in the toolbar and passed to `SqlEditor`. Run all with a problem runs nothing. A selection runs `splitSql(sel.text, delimiterAt(all, sel.start))`; a null delimiter or a problem inside the selection runs nothing. ⌘↵ at or after the refused line runs nothing (the existing `Put the cursor in a statement to run it.` toast only when there is no problem).

- [ ] **Step 1: Write failing tests**: ConsoleTab — Run all of a procedure script sends `['CREATE PROCEDURE p() BEGIN SELECT 1; END', 'CALL p()']` (no `DELIMITER`, no `$$`); a selection of the procedure under `DELIMITER $$` sends it as one statement; with `DELIMITER "x"` on line 3: the caption reads `Line 3: a delimiter can’t contain a quote, backtick or backslash.`, Run all sends nothing and shows no toast, ⌘↵ on line 1 runs line 1's statement; SqlEditor — `problem` sets one Error marker on its line and null clears it; `onRun` receives `{ text, start }` for a selection.
- [ ] **Step 2: Run** `npm test -w client -- SqlEditor ConsoleTab` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): run DELIMITER scripts from the console`.

### Task 4: Protocol types and session transaction flags

*Independent of Tasks 1, 2, 5.*

**Files:**
- Modify: `shared/src/types.ts` ("Databases" section and the two event maps), `server/src/services/db/drivers/types.ts`, `server/src/services/db/drivers/mysql.ts`
- Modify (fixtures, so `build:all` passes): every fake `DbSession` / `DbRunOutcome` in server tests (`grep -rln "canKill" server/src --include=*.test.ts`) and every `DbWorkspace` fixture in client tests
- Test: `server/src/services/db/drivers/mysql.test.ts`, `server/src/services/db/drivers/mysql.integration.test.ts` (opt-in)

**Interfaces:**
- Produces (shared, exact):
```ts
/** A console tab's transaction as its session last reported it. `since`: when it opened (ms epoch), null when closed. `manual`: autocommit off. `seq` grows on every change; keep the highest. */
export interface DbTxState { open: boolean; since: number | null; manual: boolean; seq: number }
export interface DbTxModeRequest { tabId: string; windowId: string; manual: boolean }
export interface DbTxEndRequest { tabId: string; windowId: string; action: 'commit' | 'rollback'; confirmed?: boolean }
export type DbTxAck = { ok: true; state: DbTxState } | { ok: false; error: string } | { ok: false; confirm: { target: string } };
export interface DbTxEvent { tabId: string; state: DbTxState }
/** Rolled back because its connection closed. `windowId`: the console's owner, null when none. */
export interface DbTxLost { tabId: string; dataSourceName: string; windowId: string | null }
// DbWorkspace gains: transactions: Record<string, DbTxState>; lostTransactions?: string[]   (data source names, Task 14)
// DbChangesetRequest gains: tabId?: string        (console results; Task 8)
// DbChangesetResponse 'applied' gains: inTransaction?: true
// ClientToServerEvents: 'db:tx-mode': (req: DbTxModeRequest, ack: (a: DbTxAck) => void) => void;
//                       'db:tx-end': (req: DbTxEndRequest, ack: (a: DbTxAck) => void) => void;
// ServerToClientEvents: 'db:tx': (e: DbTxEvent) => void;  'db:tx-lost': (e: DbTxLost) => void;   (room db:local only)
```
- Produces (server):
```ts
export interface DbTxFlags { inTransaction: boolean; autocommit: boolean }
export type DbRunOutcome =
  | { kind: 'rows'; stopped: boolean; tx: DbTxFlags | null }        // null when stopped
  | { kind: 'ok'; affectedRows: number; info: string; tx: DbTxFlags };
// DbSessionInit gains: autocommit?: boolean (default true; false → `SET autocommit = 0` during init)
//                      onGone?: () => void   (once, when the connection ends or errors fatally without close()/destroy())
// DbSession gains: probeTx(): Promise<DbTxFlags>   // runs `DO 0`, then reads the flags; rejects when closed
// mysql.ts: export const SERVER_STATUS_IN_TRANS = 0x0001; export const SERVER_STATUS_AUTOCOMMIT = 0x0002;
//           export function txFlags(serverStatus: number): DbTxFlags;
```
Read the status as `(conn as unknown as { serverStatus?: number }).serverStatus ?? 0` at the statement's `end` (mysql2 has no typing for it).

- [ ] **Step 1: Write failing tests** (`mysql.test.ts`, fake core connection as today): `txFlags(0x4003)` → both true, `txFlags(0)` → both false; an `ok` outcome and a non-stopped `rows` outcome carry the flags the fake's `serverStatus` holds at `end`; a stopped run → `tx: null`; `probeTx` sends `DO 0`; `autocommit: false` adds `SET autocommit = 0` to init (after `max_execution_time`, before READ ONLY); `onGone` fires once on `'end'` and on a fatal `'error'`, never after `close()` or `destroy()`.
  Integration (opt-in, skip without the URL), `transaction flags against a real server`: on one session — `SELECT 1` → not in transaction; `BEGIN` → in; a `SELECT` of a table inside → in (rows outcome); a duplicate-key `INSERT` rejects, then `probeTx()` → in; `COMMIT` → out; `DDL inside a transaction clears IN_TRANS` (`BEGIN`, `CREATE TABLE`); a session opened with `autocommit: false` → `SELECT 1` out, a table `SELECT` in, `probeTx()` after `ROLLBACK` out with `autocommit: false`. Drop the test tables.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/drivers/mysql.test.ts` → FAIL.
- [ ] **Step 3: Implement**; update fixtures.
- [ ] **Step 4: Run** → PASS; with `ARGUS_TEST_MYSQL_URL` set, `node --import tsx --test src/services/db/drivers/mysql.integration.test.ts` → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): sessions report MySQL's transaction flags`.

### Task 5: Transaction-control statements skip the prod confirmation

*Independent of Tasks 1, 2, 4.*

**Files:**
- Modify: `server/src/services/db/classify.ts`, `server/src/services/db/ConsoleService.ts` (`run`: the prod check only)
- Test: `server/src/services/db/classify.test.ts`, `server/src/services/db/ConsoleService.test.ts`

**Interfaces:**
- Produces: `export function isTransactionControl(sql: string): boolean` — true only when every reading `classifyStatement` lexes cleanly (same readings and executable-comment masks; a reject, a control byte, or no clean reading → false) gives exactly one non-empty `;`-segment matching:
  `BEGIN` | `START TRANSACTION [c {, c}]` with c ∈ {`READ WRITE`, `READ ONLY`, `WITH CONSISTENT SNAPSHOT`} | `ROLLBACK [WORK]` | `ROLLBACK [WORK] TO [SAVEPOINT] name` | `SAVEPOINT name` | `RELEASE SAVEPOINT name`, where `name` is one word or one backtick identifier.
- `ConsoleService.run`: `writes` stays as today for the read-only refusal; the prod confirmation uses `writes.filter((s) => !isTransactionControl(s))` and lists only those.

- [ ] **Step 1: Write failing tests**: true for `BEGIN`, `begin`, `START TRANSACTION`, `START TRANSACTION READ ONLY`, `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ WRITE`, `ROLLBACK`, `ROLLBACK WORK`, `ROLLBACK TO sp1`, ``ROLLBACK WORK TO SAVEPOINT `my sp` ``, `SAVEPOINT sp1`, `RELEASE SAVEPOINT sp1`, `/* c */ BEGIN -- x`; false for `COMMIT`, `BEGIN WORK`, `BEGIN; DELETE FROM t`, `ROLLBACK AND CHAIN`, `ROLLBACK RELEASE`, `START TRANSACTION READ ONLY READ WRITE`, `SAVEPOINT`, `SAVEPOINT a b`, `RELEASE SAVEPOINT`, `XA START 'x'`, `/*!50000 DELETE FROM t */ BEGIN`, `BEGIN\u0000`. ConsoleService: prod + `['BEGIN', 'ROLLBACK']` runs without `confirm`; prod + `['BEGIN', 'UPDATE t SET a = 1']` asks with `statements: ['UPDATE t SET a = 1']`; prod + `['COMMIT']` asks; read-only + `['BEGIN']` → the read-only refusal.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/classify.test.ts src/services/db/ConsoleService.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): BEGIN, ROLLBACK and savepoints run on prod without asking`.

### Task 6: Console transaction state in `ConsoleService`

*Needs Tasks 4 and 5.*

**Files:**
- Modify: `server/src/services/db/ConsoleService.ts`
- Test: `server/src/services/db/ConsoleService.test.ts`, `server/src/services/db/ConsoleService.integration.test.ts` (opt-in)

**Interfaces:**
- Consumes: `DbTxFlags`, `DbRunOutcome.tx`, `probeTx`, `DbSessionInit.autocommit` / `onGone` (Task 4); `DbTxState`, `DbTxModeRequest`, `DbTxEndRequest`, `DbTxAck` (Task 4).
- Produces:
```ts
// ConsoleServiceDeps gains:
onTxState?: (tabId: string, state: DbTxState) => void;      // every change (seq bumped)
onTxLost?: (tabId: string, dataSourceId: string) => void;   // a session with an open transaction went away
// ConsoleService gains:
txState(tabId: string): DbTxState;                               // no session yet: { open: false, since: null, manual: <the tab's mode>, seq }
transactions(): Record<string, DbTxState>;                       // console tabs with a session or Manual mode
openTransactions(): { tabId: string; dataSourceId: string; since: number }[];
setTxMode(req: DbTxModeRequest): Promise<DbTxAck>;
endTx(req: DbTxEndRequest): Promise<DbTxAck>;
closeAll(opts?: { quiet?: boolean }): Promise<void>;             // quiet: no onTxLost (quit)
// MESSAGES gains:
txReadOnly: 'This data source is read-only, so it has no transactions to manage.',
txOpen: 'Commit or roll back the open transaction first.',
```
Behavior:
- Console tabs only (table tabs never track). After each statement: `flags = outcome.tx ?? (session.isOpen() ? await session.probeTx().catch(() => null) : null)`; with flags, `open` and `manual = !flags.autocommit` update; opening sets `since` to the statement's start (`t0`); a change bumps `seq` and calls `onTxState`. The mode per tab is kept in a map that outlives the session; `sessionFor` opens with `autocommit: !manual` and an `onGone` that retires the entry.
- Idle close: `arm` never arms while the tab's transaction is open; it re-arms when it closes.
- **One choke point** for every path that forgets a session (`dropSession`, `closeSession`, `sessionFor` replacing an entry, `onGone`): when its transaction was open, reset the state (open false, seq bumped, `onTxState`) and call `onTxLost(tabId, dataSourceId)` unless the close is `quiet`.
- `setTxMode`: same tab / owner / busy / data-source checks as `run` (`MESSAGES.tabNotFound`, `otherWindow`, `busy`); read-only source → `txReadOnly`; Manual → Auto while open → `txOpen`; with an open session runs `SET autocommit = 0|1` on it (held busy like a run, never classified); without one only records the mode. Ack `{ ok: true, state }`.
- `endTx`: same checks; no open transaction → `{ ok: true, state }` and no statement; `commit` on a prod-colored source without `confirmed: true` → `{ ok: false, confirm: { target: ds.name } }`; else runs `COMMIT` / `ROLLBACK` under the console timeout and stop path; the flags it returns update the state. An error → `describeDbError` text.

- [ ] **Step 1: Write failing tests** (fake driver whose sessions return scripted flags):
  - `BEGIN` → state open with `since` = the run's start and `onTxState` called; `COMMIT` → closed; `seq` grows each time.
  - a rejected statement → `probeTx` called once, its flags used; a stopped result (`tx: null`) → probe too; a session gone → no probe.
  - `typed SET autocommit flips the reported mode`: flags `autocommit: false` → `manual: true`.
  - idle close suspended while open (`idleMs: 10`, wait 40 ms, session not closed); closes after `COMMIT` + idle.
  - lost: a cancel on a session with `canKill: false` while open → `onTxLost(tab, ds)` and state closed; `onGone` while open → same; `closeTab`, `closeForDataSource` while open → same; `closeAll({ quiet: true })` → no `onTxLost`; nothing reported when no transaction was open.
  - mode: Manual with no session → next run opens with `autocommit: false`; Manual on an open session sends `SET autocommit = 0`; Manual → Auto while open → `txOpen`; read-only → `txReadOnly`; busy, other window and unknown tab refused; Manual survives an idle close (the reopened session gets `autocommit: false`).
  - `endTx`: commit on prod → `confirm` with the source name, then with `confirmed: true` runs `COMMIT`; rollback on prod runs at once; no transaction → ok, no statement; busy refused.
  - `transactions()` and `openTransactions()` list console tabs only.
  Integration (opt-in): Manual mode, `INSERT` into a scratch table → `txState` open; a second connection doesn't see the row; `endTx rollback` → closed and the row is gone; Auto + typed `BEGIN` → open.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/ConsoleService.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS (integration too, with the URL); `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): track console transactions on the server`.

### Task 7: Transaction events, wiring and workspace

*Needs Task 6.*

**Files:**
- Modify: `server/src/socket/dbHandler.ts`, `server/src/services/db/dbWiring.ts`, `server/src/routes/databases.ts` (workspace), `server/src/index.ts` (emitters)
- Test: `server/src/socket/dbHandler.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/routes/databases.test.ts`

**Interfaces:**
- Consumes: Task 6's service API.
- Produces:
  - `DbSocketDeps.consoles` adds `'setTxMode' | 'endTx'`. Handlers `db:tx-mode` / `db:tx-end`: renderer and beta checks as `db:run`; parse to fresh objects (`isId` for `tabId`, `isWindowId` for `windowId`, `manual` boolean, `action` exactly `'commit' | 'rollback'`, `confirmed` only a literal `true`); malformed → the existing `INVALID` copy; a throw → `Couldn’t update the transaction. Try again.` Non-renderer sockets get refusing handlers (`RENDERER_ONLY`).
  - `DbWiringDeps` gains `emitTx: (e: DbTxEvent) => void` and `emitTxLost: (e: DbTxLost) => void`; the wiring passes `onTxState` / `onTxLost` to `ConsoleService`, builds `DbTxLost` with the data source's name and `consoleText.ownerOf(tabId) ?? null`, and emits only while the beta is on. `quit` calls `consoles.closeAll({ quiet: true })`.
  - Workspace: `transactions: consoles.transactions()` filtered to listed console tabs.
  - `index.ts`: both emitters go to `DB_LOCAL_ROOM`.

- [ ] **Step 1: Write failing tests**: dbHandler — a valid `db:tx-mode` / `db:tx-end` reaches the service with a fresh object; `confirmed: 'yes'` → not confirmed; bad `action` → invalid; beta off → `BETA_OFF`; a non-renderer socket → `RENDERER_ONLY` and the service is never called. Wiring — `onTxLost` emits `{ tabId, dataSourceName, windowId }` with the owner; beta off → nothing emitted; quit closes consoles quietly. Route — the workspace carries `transactions` for listed consoles only.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="dbHandler|wiring|workspace"` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): transaction events and workspace state`.

### Task 8: Grid Submit into an open transaction (server)

*Needs Task 7.*

**Files:**
- Modify: `server/src/services/db/changeset.ts` (`parseChangeset` reads `tabId`), `server/src/services/db/ChangesetService.ts`, `server/src/services/db/ConsoleService.ts`, `server/src/services/db/dbWiring.ts`
- Test: `server/src/services/db/changeset.test.ts`, `server/src/services/db/ChangesetService.test.ts`, `server/src/services/db/ConsoleService.test.ts`, `server/src/services/db/ConsoleService.integration.test.ts` (opt-in)

**Interfaces:**
- Consumes: `planChangeset`, `PlannedChange`, Task 6 state.
- Produces:
```ts
// ChangesetService.ts
/** Each statement must affect exactly one row; null when all did, else the failing change and its message. */
export async function applyPlanned(exec: (sql: string, params: unknown[]) => Promise<DbRunOutcome>, statements: PlannedChange[], redact: (err: unknown) => string): Promise<{ change: number; error: string } | null>;
CHANGESET_MESSAGES.txRolledBack = 'The server rolled back the open transaction.';
// ChangesetServiceDeps gains:
intoTransaction?: (tabId: string, dataSourceId: string, plan: { statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } }) => Promise<DbChangesetResponse | null>;
// ConsoleService
export const GRID_SAVEPOINT = 'argus_grid_submit';
applyInTransaction(tabId: string, dataSourceId: string, plan: { statements: PlannedChange[]; counts: { updates: number; inserts: number; deletes: number } }): Promise<DbChangesetResponse | null>;
```
`parseChangeset`: `tabId` optional, `/^[A-Za-z0-9-]{1,64}$/`, else null (400). `submit`: after the read-only, plan, preview and prod checks and the per-table `saving` lock, `req.tabId && deps.intoTransaction` → a non-null answer is returned as is; null → today's own transaction. `applyInTransaction` returns null unless the tab is a console of that data source with an open transaction; else holds the tab busy (busy → `{ kind: 'failed', change: null, error: MESSAGES.busy }`), runs `SAVEPOINT argus_grid_submit`, `applyPlanned`, then `RELEASE SAVEPOINT argus_grid_submit` → `{ kind: 'applied', …counts, inTransaction: true }`; a failure runs `ROLLBACK TO SAVEPOINT argus_grid_submit` → `failed`. When the flags (or a failed `ROLLBACK TO SAVEPOINT`, errno 1305) show the transaction is gone, the error ends with ` ` + `txRolledBack`. Bounded by `CHANGESET_TIMEOUT_MS` through the console stop path (`CHANGESET_MESSAGES.timeout` after a KILL; a destroyed session → `CHANGESET_MESSAGES.closed` and the lost path of Task 6). The state updates from the flags like any statement.

- [ ] **Step 1: Write failing tests**: `parseChangeset` keeps a valid `tabId`, rejects `'../x'`; submit with `tabId` and an open transaction runs `SAVEPOINT`, the statements, `RELEASE` on the console session (no `START TRANSACTION`, no `COMMIT`, no new session) and answers `inTransaction: true`; with no open transaction it opens its own session as before; a 0-row update → `ROLLBACK TO SAVEPOINT`, `failed` with the change index, transaction still open; `a server-side rollback during the submit is reported` — the statement rejects with errno 1213 and `ROLLBACK TO SAVEPOINT` with 1305 → `failed` whose error ends `The server rolled back the open transaction.` and the state is closed; a busy tab → busy failure; prod without `confirmed` still answers `confirm`.
  Integration (opt-in): console `BEGIN` + `INSERT` row 1; Submit an update of row 2 with `tabId` → applied in transaction; a second connection sees neither; a stale-original update → rolled back to the savepoint while row 1's insert is still pending; console `ROLLBACK` → both gone.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/changeset.test.ts src/services/db/ChangesetService.test.ts src/services/db/ConsoleService.test.ts` → FAIL.
- [ ] **Step 3: Implement** (`ChangesetService.execute` uses `applyPlanned` too).
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): grid changes go into an open console transaction`.

### Task 9: Transaction state in the renderer

*Needs Task 7.*

**Files:**
- Create: `client/src/app/database/txStore.ts`
- Modify: `client/src/app/database/useDatabasesUi.tsx` (one registry per window while enabled; seeds it from each workspace load), `client/src/hooks/useDbWorkspace.ts` (`EMPTY.transactions = {}`)
- Test: `client/src/app/database/txStore.test.ts`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Consumes: `DbTxState`, `DbTxAck`, `DbTxEvent`, `DbTxLost`, socket events (Task 4 / 7).
- Produces:
```ts
export const NO_TX: DbTxState;                                         // { open: false, since: null, manual: false, seq: 0 }
export class DbTxRegistry {
  constructor(socket: Socket<ServerToClientEvents, ClientToServerEvents>, windowId: string);
  seed(transactions: Record<string, DbTxState>): void;                 // per tab, keeps the higher seq
  get(tabId: string): DbTxState;
  subscribe(fn: () => void): () => void;
  setMode(tabId: string, manual: boolean): Promise<DbTxAck>;           // db:tx-mode; an ok ack's state is applied (seq rule)
  end(tabId: string, action: 'commit' | 'rollback', confirmed?: boolean): Promise<DbTxAck>;   // db:tx-end
  dispose(): void;
}
export function useTx(registry: DbTxRegistry | null, tabId: string): DbTxState;
export function txLostMessage(dataSourceName: string): string;        // spec copy, exact
export function formatTxAge(ms: number): string;                       // 0:05, 12:34, 1:02:03
```
`db:tx-lost` toasts `txLostMessage` (warn) only when `e.windowId === windowId`, or `e.windowId === null` and this is `MAIN_WINDOW_ID`. Acks while disconnected answer `{ ok: false, error }` as `RunStore` does.

- [ ] **Step 1: Write failing tests**: `a stale workspace never overwrites a newer event` (event seq 5 then seed seq 4 → 5 kept; seed seq 6 → 6); `get` of an unknown tab is `NO_TX`; subscribers fire on change only; the lost toast shows in the owner window, in main for `null`, nowhere else; `formatTxAge(5000)` `0:05`, `754000` `12:34`, `3723000` `1:02:03`; `dispose` removes the listeners; useDatabasesUi seeds the registry from the workspace's `transactions`.
- [ ] **Step 2: Run** `npm test -w client -- txStore useDatabasesUi` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): console transaction state in the window`.

### Task 10: Transaction controls in the console toolbar

*Needs Tasks 3 and 9. Independent of Tasks 12–14.*

**Files:**
- Modify: `client/src/app/database/ConsoleTab.tsx`, `client/src/app/database/DatabaseSurface.tsx` (pass the registry), `client/src/index.css`
- Test: `client/src/app/database/ConsoleTab.test.tsx`

**Interfaces:**
- Consumes: `DbTxRegistry`, `useTx`, `formatTxAge` (Task 9).
- Produces: `ConsoleTab` prop `transactions?: DbTxRegistry` (absent → no controls).

UI (toolbar, after Run / Run all / Cancel): `Segmented` `Auto` / `Manual` (aria-label `Transaction mode`), hidden on a read-only source; `Auto` disabled while open, tooltip `Commit or roll back the open transaction first.`. While open: a warn `Badge` `Transaction open · <formatTxAge(now - since)>` ticking each second, tooltip `Open since HH:MM. Commit or roll back to end it.`; buttons `Commit` and `Roll back` (ghost, sm). Switch and buttons are disabled while the console is busy. Commit on a prod-colored source, or a `confirm` ack, opens `AlertSheet` title `Commit on <data source>?`, message `The transaction’s changes become permanent. This can’t be undone.`, `confirmLabel="Commit"`, `confirmDestructive`, then sends `confirmed: true`. Roll back never asks. `{ ok: false, error }` → `toastError`. Palette (visible tab only): `database:commit` `Commit transaction` and `database:rollback` `Roll back transaction`, `when` open and not busy.

- [ ] **Step 1: Write failing tests**: the switch is hidden on a read-only source; Manual calls `setMode(tab, true)`; Auto is disabled while open; the badge shows `Transaction open · 0:05` for `since` 5 s ago and ticks; Commit on a non-prod source calls `end(tab, 'commit')` at once; on prod it opens the sheet and sends `confirmed: true` only from it; a `confirm` ack opens the sheet; Roll back on prod sends at once; the palette commands exist only while open.
- [ ] **Step 2: Run** `npm test -w client -- ConsoleTab` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS (`copy.test.ts`, `feedbackSurfaces.test.ts`, palette `drift.test.ts`).
- [ ] **Step 5: Commit** `feat(db): Auto and Manual transactions with Commit and Roll back`.

### Task 11: Grid Submit into an open transaction (client)

*Needs Tasks 8 and 10.*

**Files:**
- Modify: `client/src/app/database/useGridEdits.ts`, `client/src/app/database/GridEditBar.tsx`, `client/src/app/database/ResultsPanel.tsx`, `client/src/app/database/ConsoleTab.tsx` (editing gets the tab)
- Test: `client/src/app/database/useGridEdits.test.ts`, `client/src/app/database/GridEditBar.test.tsx`

**Interfaces:**
- Consumes: `DbChangesetRequest.tabId`, `applied.inTransaction` (Task 4), `useTx` (Task 9).
- Produces: `ResultsEditing` gains `transaction?: { tabId: string; open: boolean }` (consoles only); `useGridEdits` gains `transaction?: { tabId: string; open: boolean }` and sends `tabId` on every Submit and preview of a console result; `GridEditBar` gains `inTransaction?: boolean` → a muted line `Changes go into the open transaction.` when there is no failure or notice. Toast on `applied`: with `inTransaction` → `Saved N changes in the open transaction. Commit to keep them.`, else `Saved N changes.` as today.

- [ ] **Step 1: Write failing tests**: a console result's Submit sends `tabId`; a table tab's doesn't; `inTransaction: true` → the in-transaction toast; the bar shows the line while open; a failure still wins over the line.
- [ ] **Step 2: Run** `npm test -w client -- useGridEdits GridEditBar` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): grid shows when changes go into the open transaction`.

### Task 12: Closing a console with an open transaction

*Needs Task 9. Independent of Tasks 10, 11, 13, 14.*

**Files:**
- Modify: `client/src/app/database/useDatabasesUi.tsx` (`closeDbTab`)
- Test: `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Consumes: `DbTxRegistry.get` / `end` (Task 9).
- Produces: after the pending-changes guard, a console whose transaction is open shows `AlertSheet`: title `Close “<tab title>”?`, message `A transaction on <data source> is still open. Commit it or roll it back to close the console.`, `confirmLabel="Commit and close"` (`confirmDestructive` on a prod-colored source), `altAction` `Roll back and close`, `focusCancel`. Commit sends `end(tab, 'commit', true)` (ruling: the sheet is the prod confirmation); Roll back sends `end(tab, 'rollback')`; only an ok ack closes the tab; an error → `toastError`, the tab stays.

- [ ] **Step 1: Write failing tests**: no transaction → closes at once; open → sheet; Commit and close → `end(…, 'commit', true)` then `closeTab`; Roll back and close → rollback then close; Cancel → nothing; a failed ack keeps the tab and toasts; pending grid changes ask first, then the transaction sheet.
- [ ] **Step 2: Run** `npm test -w client -- useDatabasesUi` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): ask before closing a console with an open transaction`.

### Task 13: Quit and window close ask about open transactions

*Needs Task 7. Independent of Tasks 9–12; Task 14 also adds lines to `server/src/index.ts` (merge in order).*

**Files:**
- Create: `electron/src/dbTxPrompt.ts`
- Modify: `server/src/index.ts` (export), `electron/src/main.ts` (`before-quit`, the main and secondary close handlers)
- Test: `electron/src/dbTxPrompt.test.ts`, `server/src/services/db/dbWiring.test.ts`

**Interfaces:**
- Consumes: `ConsoleService.openTransactions()` (Task 6), `consoleText.ownerOf`.
- Produces:
```ts
// dbWiring gains: openTransactions(): { dataSourceName: string; windowId: string | null }[]   (names from dataSource(), owners from consoleText.ownerOf)
// server/src/index.ts — wraps it; [] while the beta is off
export function getOpenDbTransactions(): { dataSourceName: string; windowId: string | null }[];
// electron/src/dbTxPrompt.ts (Electron type imports only)
export interface OpenDbTx { dataSourceName: string; windowId: string | null }
export function quitTxPrompt(open: OpenDbTx[]): Electron.MessageBoxOptions | null;
/** The transactions of consoles `windowId` owns (unowned count for 'main'); null when none. */
export function windowCloseTxPrompt(open: OpenDbTx[], windowId: string): Electron.MessageBoxOptions | null;
```
Quit: `type: 'warning'`, message `Quit with N open transaction(s)?` (`1 open transaction` / `N open transactions`), detail `Quitting closes their connections, so MySQL rolls them back:\n\n• <name>\n…\n\nCancel to commit them first.` (at most 10 names, then `…and K more`), buttons `['Cancel', 'Roll Back and Quit']`, `defaultId: 0`, `cancelId: 0`. Window: message `Close this window with N open transaction(s)?`, detail `They stay open, holding their locks, until you commit or roll them back from their console:\n\n• <name>…`, buttons `['Cancel', 'Close Window']`, `defaultId: 0`, `cancelId: 0`. In `main.ts` the quit prompt runs first in `before-quit` (Cancel returns before any other dialog); the close handlers show the window prompt as a sheet on that window and go on only on the second button.

- [ ] **Step 1: Write failing tests**: `quitTxPrompt([])` null; one / three / twelve entries give the exact message, the list and `…and 2 more`; `windowCloseTxPrompt` counts only that window's (and unowned ones for `main`), null when none; wiring: `openTransactions()` maps names and owners (an unowned console → `windowId: null`); `getOpenDbTransactions` is `[]` with the beta off.
- [ ] **Step 2: Run** `npm run test:electron` and `npm test -w server -- --test-name-pattern=wiring` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS (`check:deps`: no value import from `@argus/shared` in electron or server).
- [ ] **Step 5: Manual check** (`npm run dev`, local MySQL source): open a Manual console, run an `INSERT`; ⌘Q shows the dialog, Cancel keeps the app; close a secondary window owning the console → reminder; Roll Back and Quit quits, and on relaunch nothing is toasted.
- [ ] **Step 6: Commit** `feat(db): ask before quitting or closing a window with open transactions`.

### Task 14: A crash with an open transaction is toasted on the next launch

*Needs Task 9. Independent of Tasks 10–12; see Task 13 for `index.ts`.*

**Files:**
- Create: `server/src/persistence/DbTxMarkerStore.ts`
- Modify: `server/src/services/db/dbWiring.ts`, `server/src/routes/databases.ts` (workspace), `server/src/index.ts`, `client/src/app/database/useDatabasesUi.tsx` (toast `lostTransactions`)
- Test: `server/src/persistence/DbTxMarkerStore.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/routes/databases.test.ts`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Produces:
```ts
export interface DbTxMarker { tabId: string; dataSourceName: string; since: number }
export class DbTxMarkerStore {           // <dataDir>/dbtx.json, atomic write like DbTabStore
  constructor(file: string);
  load(): DbTxMarker[];                  // missing or unreadable file → []
  save(markers: DbTxMarker[]): Promise<void>;
}
// DbWiringDeps gains: txMarkerStore: DbTxMarkerStore
// wiring: at start, leftovers = load() → names kept in memory, file cleared; open → add a marker, close (any path) → remove; quit → clear.
// wiring gains: takeLostAtStartup(): string[]   // returns the names once, then []
```
The workspace route sets `lostTransactions` from `takeLostAtStartup()` when non-empty; `useDatabasesUi` toasts `txLostMessage(name)` (warn) for each.

- [ ] **Step 1: Write failing tests**: store round-trip and a corrupt file → `[]`; wiring — a `BEGIN` adds a marker, `COMMIT` removes it, a lost path removes it, `quit` clears the file; markers present at start come back once from `takeLostAtStartup` and the file is cleared; route — the first workspace carries `lostTransactions`, the second doesn't; client — each name is toasted once.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="DbTxMarkerStore|wiring|workspace"` and `npm test -w client -- useDatabasesUi` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): report transactions lost to a crash on the next launch`.

### Task 15: User docs

*Needs Tasks 1–14.*

**Files:**
- Modify: `site/beta/database.md`

- [ ] **Step 1: Add three short sections** after "Export results", in the page's voice:
  - **Run a statement** — ⌘↵ runs the statement under the cursor; it is tinted with a bar in the gutter before you run it, more strongly while it runs; a selection runs instead (no tint); ⌘⇧↵ runs all.
  - **Transactions** — Auto (default) commits each statement; Manual keeps changes until **Commit** or **Roll back** (switch in the console toolbar; not on read-only data sources). The **Transaction open** badge and its timer show any open transaction, a typed `BEGIN` included; while one is open the connection never closes for idleness. Closing the console asks Commit or Roll back; quitting rolls back after asking; closing a window keeps it open. If the connection closes anyway, MySQL rolls back and Argus says so. On a prod data source, Commit asks first; `BEGIN`, `ROLLBACK` and savepoints don't. Grid changes submitted while a transaction is open go into it and are kept only when you commit.
  - **Stored procedures (DELIMITER)** — a `DELIMITER $$` line, as in the `mysql` client, so `CREATE PROCEDURE … END$$` runs as one statement; `DELIMITER ;` restores it; a delimiter can't contain a quote, backtick or backslash.
- [ ] **Step 2: Run** `npm run verify` → PASS (`check-docs-links`).
- [ ] **Step 3: Commit** `docs(db): statement highlight, transactions and DELIMITER`.
