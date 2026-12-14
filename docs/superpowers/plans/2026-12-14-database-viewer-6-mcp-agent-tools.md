# Database viewer — Plan 6: MCP agent tools

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude sessions spawned by Argus with the MCP config can list, describe, read and (where allowed) write the data sources the user opened to agents, through four new tools on the Argus MCP server (`db_list`, `db_describe`, `db_query`, `db_execute`), with a per-data-source **Agent access** of Off / Read only / Read and write that the server enforces on every call. Each agent write to a prod-colored source waits for approval on an Argus card.

**Architecture:** A new `AgentDbService` (server) does the work. It checks access on every call, classifies with the existing fail-closed `classifyStatement`, and opens **one dedicated `DbSession` per call** (never a console's session, never pooled). Read calls always open that session `READ ONLY`. Rows stream into a capped collector (200 rows, 1 KB cells, 64 KB of text), and every statement goes to a new per-data-source history store. The MCP tools in `services/mcp/dbTools.ts` are thin adapters, listed only while `betaDatabase` is on. A prod write asks Electron main through `setMcpDbWriteHook`, the same way `start_session` reaches the launch gate. `electron/src/dbWriteGate.ts` holds the pending cards. The renderer shows them in the existing `LaunchCardStack` and approves over IPC, which only a focused Argus window can use.

**Out of scope (Plan 7, polish; ruling G17):** Manual transaction mode (Commit / Rollback and the close prompts), SQL completion from the schema cache, and console history with its searchable UI (this plan's history store is what that UI will read).

**Tech Stack:** Express + the hand-rolled MCP protocol (`services/mcp/protocol.ts`), mysql2 sessions from Plan 3a, node:test (+tsx), Electron IPC, React + Vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — "Agent access (Argus MCP server)", "Large-result protection" (items 1–3 apply to `db_query`), "Server shape" (the MCP bullet), "Testing" (agent access levels, READ ONLY backstop, prod approval wait), "Anti-goals". Plans 1–5 are on `feat/database-viewer-3` (order 3b → 4 → 5 → 6). The **branch code is the authority** for existing names. Cross-plan rulings G1–G18 (`.superpowers/sdd/xplan/preflight-3b-4-5-6.md`) are binding; this plan carries G1, G2 (by relying on 3b Task 0), G5, G13, G15, G17 and G18. **It depends on Plan 5 (ruling G1):** on an SSH source the per-call agent sessions must go through the tunnel, so `AgentDbService` gets the wiring's single tunnel-wrapped driver and Plan 5's `each service is tunneled` test gains an `agent` row. **It relies on 3b Task 0 (ruling G2)** for the renderer-only gate on `/api/databases*` and `db:*`; it adds no gate of its own.

## Global Constraints

- Everything from Plans 1–5 Global Constraints holds. Root deps only (this plan adds none). Server and electron code only ever `import type` from `@argus/shared`. No secret in any response, tool result, tool error, socket payload or log. Exposure 403 comes before the beta 404 on every `/api/databases/*` route. `betaDatabase` off → no route, no tool listed, no UI. `npm run verify` is green before every code commit.
- Every error text that may hold driver output passes `describeDbError(err, password)`, with the password from the same `resolve` call that opened the session.
- `multipleStatements` stays false. The user's or agent's SQL is never rewritten (no LIMIT added).
- The MCP gate stays as it is: loopback socket + Host, no Origin, no `X-Forwarded-For`, a per-session HMAC token, `mcpServerEnabled` (off → 404). Tools see only `McpCaller { sessionId, name, signal }`.
- **Renderer-only gate (3b Task 0, ruling G2):** an agent can't reach `/api/databases*` or `db:*` around the MCP tools: without the per-launch renderer secret (never in a session's env) `PUT /:id` (raising `agentAccess`, turning off `readOnly`, changing `color`), `POST /:id/changes` with `confirmed: true`, `db:run` and `GET /:id/history` all answer 403 / refuse. This is what makes stricter-wins and the prod card hold. `/mcp` keeps its own HMAC token and is not behind that gate. This plan relies on Task 0 and does not add the gate again.
- **One driver (ruling G1):** `AgentDbService` is built in `createDbWiring` from the wiring's single tunnel-wrapped `driver` (Plan 5), never from `mysqlDriver` in `index.ts`.
- **Close order (ruling G5):** beta off and shutdown close consoles, connections, exports, changes, then `agent.closeAll()`, then `tunnels.closeAll()` last.
- Agent SQL runs with `params: []` (ruling G4: no `?` substitution on text Argus didn't compose).
- New constants in `server/src/services/db/limits.ts`: `AGENT_ROW_CAP = 200`, `AGENT_CELL_CAP_BYTES = 1024`, `AGENT_MIN_CELL_BYTES = 64`, `AGENT_RESULT_CAP_BYTES = 65536`, `AGENT_MAX_SQL_CHARS = 50000`, `AGENT_MAX_CONCURRENT_PER_SOURCE = 4`, `AGENT_TIMEOUT_MS = CONSOLE_TIMEOUT_MS` (60000), `DB_HISTORY_MAX_PER_SOURCE = 500`, `DB_HISTORY_SQL_MAX_CHARS = 10000`. Electron: `DB_WRITE_LIMITS = { maxPending: 3, expiryMs: 600_000 }`.
- UI copy follows `docs/design/writing-guide.md` (noun "data source", "session"; sentence case). DB writes are irreversible: the card is the only confirmation, with no Undo and never `window.confirm`.

## Decisions this plan makes

- **Effective access = the stricter of the two settings.** `effectiveAgentAccess(ds)` returns `'off'` when `agentAccess` is missing or `'off'`, returns `'read'` when `ds.readOnly` (even if Read and write is chosen), and otherwise returns `agentAccess`. It is checked on every call, and again after an approval wait. The spec says read-only "overrides Agent access".
- **Off hides the source completely.** `db_list` omits it. The other tools answer an Off source with the same message as an unknown id, so an agent can't probe which sources exist.
- **Read-only enforcement is two layers.** `db_query` refuses anything `classifyStatement` doesn't call `read`, and its session always opens with `SET SESSION TRANSACTION READ ONLY`, whatever the access level. `db_execute` opens a writable session only when effective access is `readwrite` and the statement classifies as `write`. A `read` sent to `db_execute` also runs READ ONLY.
- **Prod writes wait for a card in Electron main, not a REST approve route.** A local agent can reach Argus's local HTTP port, and a REST approve route would let it approve its own write; 3b Task 0's renderer secret closes the DB routes to it, and an approve route would still be one more surface to get wrong. The launch gate's IPC path accepts only a focused Argus window's main frame. The DB write gate is a sibling of `launchGate.ts` with the same shape: a 10 min expiry, the caller's abort withdraws the card, at most 3 pending. It has no "don't ask again": every prod write is approved on its own. Without an attached gate (`dev:web`, no window), a prod write is refused. Non-prod writes run directly, as the spec says.
- **One session per call.** It opens, runs one statement and closes. That costs a MySQL handshake per call (the SSH tunnel stays warm for 30 s after release, Plan 5 `TUNNEL_IDLE_MS`, ruling G18, so an SSH source doesn't pay an SSH handshake per call too). In return no state is shared with consoles (the spec says "never a user console's pinned transaction"), nothing goes stale when settings change, and there is no idle bookkeeping. A data source runs at most 4 agent statements at once, so a runaway agent can't flood the shared prod reader.
- **Agent result caps are separate from the UI's.** The spec sets 200 rows. Cells are cut at 1 KB (the grid cuts at 64 KB). The whole text answer is cut at 64 KB: per-cell cap = `min(1024, max(64, floor(65536 / columns)))`, and rows stop being read once the budget is spent. Reading stops at the cap, and the driver kills the rest, as at 501 for consoles. The answer is tab-separated text with a header row, and says what was cut.
- **Timeout is 60 s**, the spec's console timeout. It is set as the session's `max_execution_time` and backed by a client timer. The approval wait is not part of it. The timer starts when the statement starts.
- **History is a new store.** No history exists yet: Plan 3a deferred it. `server/data/dbhistory.json` keeps the last 500 entries per data source, each tagged `source: 'agent'` with the session id and name. It is served at `GET /api/databases/:id/history`, so the later history UI (polish phase) reads the same store and adds `'console'` entries. Refusals that never reach the DB are not recorded. Denied approvals are. The SQL is stored verbatim (user data, which the spec's history mandates; ruling G15) **except** that `IDENTIFIED BY '…'` / `IDENTIFIED BY "…"` and `PASSWORD('…')` literals are replaced with `'***'`, best effort, before the entry is written.
- **Visibility.** An agent write that ran shows a toast in every local window: `<session> changed N rows in <data source>`. It goes out as a payload-light `db:agent-activity` event to the local-only DB room. Reads are not toasted (too noisy). They go to history only.
- **`db_describe` uses the metadata pool** (`connections.use`, which only runs Argus-built `information_schema` SELECTs) and the existing `introspect.ts` functions, first page only (500 items), with a "more exist" note.

## Review Focus

1. **The data source changes while an agent write waits for approval.** The user lowers Agent access, turns on Read only, or deletes the source, then clicks Run on the stale card. Nothing runs, and the agent is told why. (Task 4 test `settings changed during the approval wait: nothing runs`.)
2. **The agent's call is cancelled** (⎋ in the session, client timeout) while its card is up or its statement runs. The card disappears, the statement gets KILL QUERY or its session is destroyed, the session is closed, and history records no `ok`. (Task 6 test `abort withdraws the card`; Task 4 test `abort during a run stops and closes the session`.)
3. **A huge or wide result**: `SELECT *` on a 10M-row table, 600 columns, 1 MB JSON cells. Reading stops at 200 rows or at the 64 KB budget, memory stays bounded, and the footer says what was cut. (Task 2 tests `stops at 200 rows`, `wide rows shrink the per-cell cap`, `budget stops reading`.)
4. **A write disguised as a read** sent to `db_query` on a source that is not read-only (`SELECT … INTO OUTFILE`, `/*! DELETE … */`, a stored function with side effects, which the classifier accepts as read per F19). The classifier refuses what it can see, and the READ ONLY session refuses the rest. (Task 4 tests `db_query refuses non-reads` and `db_query sessions always open READ ONLY`; the opt-in integration test `READ ONLY backstop`.)
5. **A driver error that echoes the password**, from a session open or a statement. The tool error shows `***`, never the value. (Task 4 test `errors are redacted on every path`.)
6. **An agent going around the tools**: `curl` from its session to `PUT /api/databases/:id` with `agentAccess: 'readwrite'` / `readOnly: false`, or `db:run` with `confirmed: true`. Refused by 3b Task 0's renderer gate before anything runs. (3b Task 0 tests; Task 3 `GET /:id/history` joins `ROUTES`.)
7. **An agent call on an SSH data source** goes through the tunnel, and beta off destroys an agent session that is still running before the tunnel closes. (Task 4 tests `agent is tunneled`, `closeAll destroys running agent sessions`, `beta off closes agent before tunnels`.)

---

### Task 1: Agent access in the data model, shared types and limits

**Files:**
- Modify: `shared/src/types.ts` ("Databases" section, `ServerToClientEvents`)
- Modify: `server/src/persistence/DataSourceStore.ts` (`validateDataSource`, `strip`)
- Create: `server/src/services/db/agentAccess.ts`
- Modify: `server/src/services/db/limits.ts`
- Test: `server/src/persistence/DataSourceStore.test.ts`, `server/src/services/db/agentAccess.test.ts`, `server/src/routes/databases.test.ts`

**Interfaces:**
- Produces (shared, exact):
```ts
export type DbAgentAccess = 'off' | 'read' | 'readwrite';
// DataSource gains:  agentAccess?: DbAgentAccess;   // missing = 'off'
export interface DbWriteApprovalRequest {
  dataSourceId: string; dataSourceName: string;
  /** `name (host[/database])` as shown on the card. */
  target: string;
  statement: string;
  requester: { sessionId: string; name: string };
}
export type DbWriteDecision = { ok: true } | { ok: false; error: string };
export interface PendingDbWriteView {
  id: string; dataSourceName: string; target: string; statement: string; requestedBy: string; receivedAt: number;
}
export type DbHistoryOutcome = 'ok' | 'error' | 'denied';
export interface DbHistoryEntry {
  id: string; dataSourceId: string; at: number;
  /** Only 'agent' in this plan; the history UI plan adds 'console'. */
  source: 'agent';
  sessionId: string; sessionName: string;
  sql: string; kind: 'read' | 'write'; outcome: DbHistoryOutcome;
  rowCount?: number; affectedRows?: number; error?: string;
}
export interface DbHistoryResponse { entries: DbHistoryEntry[] }
export interface DbAgentActivity { dataSourceName: string; sessionName: string; affectedRows: number }
// ServerToClientEvents gains:  'db:agent-activity': (a: DbAgentActivity) => void;
```
- Produces (server): `effectiveAgentAccess(ds: Pick<DataSource, 'agentAccess' | 'readOnly'>): DbAgentAccess` in `agentAccess.ts`; the limits listed in Global Constraints.

- [ ] **Step 1: Write the failing tests**

`agentAccess.test.ts`: `effective access is the stricter setting` — table of `{agentAccess, readOnly} → result`: `undefined,false → 'off'`; `'off',false → 'off'`; `'read',false → 'read'`; `'readwrite',false → 'readwrite'`; `'readwrite',true → 'read'`; `'read',true → 'read'`; `'off',true → 'off'`.

`databases.test.ts`: `changing agent access keeps sessions open` (ruling G13, 3b's `needsReconnect`) — a `PUT /:id` changing only `agentAccess` calls neither `connections.close`, `consoles.closeForDataSource` nor `exports.closeForDataSource`, and emits `db:changed`.

`DataSourceStore.test.ts`: `agentAccess round-trips and is validated`. Saving and loading `{ …valid, agentAccess: 'readwrite' }` keeps it. `validateDataSource({ …valid, agentAccess: 'admin' })` returns `'Invalid agent access.'`. A file entry without `agentAccess` loads without the key (no migration, missing = Off).

- [ ] **Step 2: Run the tests and see them fail**

Run: `npm test -w server -- --test-name-pattern="agent access"`
Expected: FAIL (module not found / assertion).

- [ ] **Step 3: Implement**

Add the shared types. `validateDataSource` gets one rule: `d.agentAccess !== undefined` and not one of the three values → `'Invalid agent access.'`. `strip` copies `agentAccess` when defined. `DataSourceService.save` needs no change: it already spreads the input through `validateDataSource`. Add the limits.

- [ ] **Step 4: Run `npm run verify`** — Expected: green.

- [ ] **Step 5: Commit**

```bash
git add shared/src/types.ts server/src/persistence/DataSourceStore.ts server/src/persistence/DataSourceStore.test.ts server/src/services/db/agentAccess.ts server/src/services/db/agentAccess.test.ts server/src/services/db/limits.ts
git commit -m "feat(db): agent access setting on data sources"
```

---

### Task 2: Capped agent result collector

**Files:**
- Modify: `server/src/services/db/resultEncoding.ts`
- Create: `server/src/services/db/agentResult.ts`
- Test: `server/src/services/db/agentResult.test.ts`, `server/src/services/db/resultEncoding.test.ts`

**Interfaces:**
- Consumes: `DbRowSink` (`drivers/types.ts`), `DbCell`, `DbResultColumn`, limits from Task 1.
- Produces:
```ts
// resultEncoding.ts — encodeCell(v) becomes encodeCellCapped(v, CELL_CAP_BYTES)
export function encodeCellCapped(v: unknown, capBytes: number): DbCell;
// agentResult.ts
export interface AgentRows { columns: string[]; rows: string[][]; rowCount: number; more: boolean; cutCells: number; cellCapBytes: number }
export function cellText(c: DbCell): string;
export class AgentResultCollector implements DbRowSink {
  constructor(caps?: { rows: number; cellBytes: number; totalBytes: number; minCellBytes: number });
  columns(cols: DbResultColumn[]): void;
  row(values: unknown[]): boolean;
  result(): AgentRows;
}
export function formatAgentRows(r: AgentRows): string;
```

- [ ] **Step 1: Write the failing tests**

- `encodeCellCapped cuts at the given cap` — `encodeCellCapped('é'.repeat(600), 1024)` → `{ kind: 'text', bytes: 1200, truncated: true }` with a preview of 512 `é`. `encodeCell` output is unchanged for an existing 70 KB case.
- `cellText renders every cell kind` — `null → 'NULL'`, `12.5 → '12.5'`, `'a\tb\nc\\'` → `'a\\tb\\nc\\\\'`, a truncated text cell → `preview + '… [1200 bytes, cut]'`, a binary cell `0x00ff` untruncated → `'0x00ff'`.
- `stops at 200 rows` — feed 250 rows. `row()` returns true for the first 200 and false for the 201st. `result()` gives `rowCount 200, more true`.
- `wide rows shrink the per-cell cap` — 600 columns → `cellCapBytes === 109` (`floor(65536/600)`). 2000 columns → `64` (the minimum).
- `budget stops reading` — 10 columns of 1 KB text: rows stop being accepted before the escaped TSV text passes 65536 bytes. `more` is true and `cutCells > 0`.
- `formatAgentRows` — header line, then `\t`-joined rows, then a footer: `2 rows.` / `First 200 rows shown; the result has more. Add a LIMIT or a WHERE to narrow it.` / plus `N long values were cut to M bytes.` when `cutCells > 0`. An empty rowset gives `No rows.` after the header.

- [ ] **Step 2: Run the tests and see them fail** — `npm test -w server -- --test-name-pattern="agent|encodeCellCapped|cellText"` → FAIL.

- [ ] **Step 3: Implement**

`encodeCellCapped` is today's `encodeCell` body with the cap as a parameter. `columns()` computes `cellBytes = min(caps.cellBytes, max(caps.minCellBytes, floor(caps.totalBytes / cols.length)))`. `row()` encodes each value with that cap and renders `cellText`. It adds `Buffer.byteLength(line) + 1` to the running total. A row that would pass `totalBytes` is dropped, sets `more`, and returns false. Rows past `caps.rows` set `more` and return false. Defaults come from the limits.

- [ ] **Step 4: Run `npm run verify`** — green.

- [ ] **Step 5: Commit** — `git commit -m "feat(db): capped text results for agents"` (the four files above).

---

### Task 3: History store, service and route

**Files:**
- Create: `server/src/persistence/DbHistoryStore.ts`, `server/src/services/db/DbHistoryService.ts`
- Modify: `server/src/services/db/dbWiring.ts` (`historyStore` dep → `history`), `server/src/routes/databases.ts` (`history` dep, `GET /:id/history`, `DELETE /:id` cleanup), `server/src/index.ts` (pass `new DbHistoryStore(path.join(dataDir, 'dbhistory.json'))` and `dbWiring.history`)
- Test: `server/src/persistence/DbHistoryStore.test.ts`, `server/src/services/db/DbHistoryService.test.ts`, `server/src/routes/databases.test.ts`

**Interfaces:**
- Consumes: `DbHistoryEntry`, `DbHistoryResponse`, `atomicWrite`, limits.
- Produces:
```ts
export class DbHistoryStore { constructor(filePath: string); load(): Promise<DbHistoryEntry[]>; save(entries: DbHistoryEntry[]): Promise<void> }
export class DbHistoryService {
  constructor(deps: { store: DbHistoryStore; now?: () => number; newId?: () => string });
  ready(): Promise<void>;
  append(e: Omit<DbHistoryEntry, 'id' | 'at'>): Promise<void>;
  /** Newest first. */
  list(dataSourceId: string, limit?: number): DbHistoryEntry[];
  removeForDataSource(dataSourceId: string): Promise<void>;
}
```
- `DatabaseRouteDeps` gains `history: Pick<DbHistoryService, 'ready' | 'list' | 'removeForDataSource'>`. `createDbWiring` deps gain `historyStore: DbHistoryStore`, and the result gains `history: DbHistoryService`.

- [ ] **Step 1: Write the failing tests**

- Store: `invalid entries are dropped and the file is backed up`, the same pattern as `DbTabStore.test.ts`.
- Service: `append caps per data source`. With 502 appends to A and 1 to B, `list(A)` has 500 entries, newest first, and `list(B)` has 1. `append truncates sql and error` cuts sql to 10000 chars and error to 1000. `append redacts password literals` (G15): `CREATE USER u IDENTIFIED BY 'p4ss'`, `ALTER USER u IDENTIFIED BY "p4ss"` and `SET PASSWORD = PASSWORD('p4ss')` are stored with `'***'`, the file never contains `p4ss`, and other quoted strings are untouched. `appends are serialized`: 20 concurrent appends all persist. `removeForDataSource` drops only that source.
- Route: `GET /:id/history` → 200 `{ entries }` for a known source, 404 for an unknown one, 403 when exposed (exposure before beta), 403 without the renderer secret (3b Task 0), and 404 with the beta off; it joins `ROUTES` so the shared tests enumerate it. `DELETE /:id` calls `history.removeForDataSource(id)`. The existing exposure policy test enumerates the new route without edits. If it lists routes by hand, add the route there.

- [ ] **Step 2: Run the tests and see them fail.**

- [ ] **Step 3: Implement.** The service writes through a promise chain (like `DataSourceService.locked`). Each append redacts (`redactSqlSecrets(sql)`: `/IDENTIFIED\s+(WITH\s+\S+\s+)?BY\s+('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/gi` and `/PASSWORD\s*\(\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\)/gi` → the literal becomes `'***'`), then truncates, then rewrites the file with `atomicWrite`. `list` default limit: 200.

- [ ] **Step 4: Run `npm run verify`** — green.

- [ ] **Step 5: Commit** — `git commit -m "feat(db): per-data-source statement history store"`.

---

### Task 4: AgentDbService — access, sessions, approval, history

**Files:**
- Create: `server/src/services/db/AgentDbService.ts`
- Modify: `server/src/services/db/dbWiring.ts` (build it from the wiring's single tunnel-wrapped `driver`, G1; reuse the one `kill` const 3b hoisted, shared by `ConsoleService`, `ExportService` and `AgentDbService`; `agent.closeAll()` in `applyBeta`), `server/src/index.ts` (`setMcpDbWriteHook` export, wiring deps, `agent.closeAll()` in `closeDbConnections` before the tunnels)
- Test: `server/src/services/db/AgentDbService.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/services/db/AgentDbService.integration.test.ts` (opt-in, `ARGUS_TEST_MYSQL_URL`)

**Interfaces:**
- Consumes: Task 1 (`effectiveAgentAccess`, shared types, limits), Task 2 (`AgentResultCollector`, `AgentRows`), Task 3 (`DbHistoryService.append`), `classifyStatement`, `describeDbError`, `withDeadline`, `introspect.listSchemas/listObjects/describeTable`, `DbDriver.openSession`, `ConnectionManager.use`.
- Produces:
```ts
export interface AgentCaller { sessionId: string; name: string; signal?: AbortSignal }
export interface AgentDataSource { id: string; name: string; engine: DbEngine; color: DataSourceColor; access: 'read' | 'readwrite'; writesNeedApproval: boolean }
export type AgentDescribe =
  | { level: 'schemas'; schemas: DbPage<DbSchemaInfo> }
  | { level: 'objects'; schema: string; tables: DbPage<DbObjectInfo>; views: DbPage<DbObjectInfo> }
  | { level: 'table'; schema: string; table: string; detail: DbTableDetail };
export type AgentRunResult =
  | ({ kind: 'rows'; elapsedMs: number } & AgentRows)
  | { kind: 'ok'; affectedRows: number; info: string; elapsedMs: number };
/** Message is safe to show the agent (no secret, no internals). */
export class AgentDbError extends Error {}
export const AGENT_MESSAGES: {
  disabled: 'Databases are turned off in Argus.';
  notFound: 'No data source with that id is open to agents. Call db_list to see the ones you can use.';
  readOnlyAccess: (name: string) => string;   // `Agent access to "${name}" is read only.`
  readOnlySource: (name: string) => string;   // `"${name}" is a read-only data source, so nothing can change it.`
  notRead: 'db_query only runs statements that read data. Use db_execute to change data.';
  sqlRequired: 'sql is required.';
  sqlTooLong: string;                          // `sql is longer than 50000 characters.`
  badName: 'schema and table must be 1 to 64 characters.';
  tableNeedsSchema: 'table needs schema.';
  busy: 'Too many agent statements are running on this data source. Try again when one finishes.';
  noApprovalUi: 'Argus can’t show an approval card right now, so this write to a prod data source can’t run.';
  changedWhileWaiting: (name: string) => string; // `Agent access to "${name}" changed while the statement waited for approval. Nothing ran.`
  timeout: 'Stopped after 60 s (agent statement timeout).';
  cancelled: 'Cancelled.';
  secretUnavailable: "Couldn't read this data source's password from the Keychain.";
};
export interface AgentDbDeps {
  isEnabled: () => boolean;
  dataSources: () => DataSource[];
  resolve: (id: string) => DbConnectOptions | null;      // may throw (Keychain); carries `ssh` for an SSH source
  /** The wiring's single tunnel-wrapped driver (G1), never mysqlDriver directly. */
  driver: Pick<DbDriver, 'openSession'>;
  connections: Pick<ConnectionManager, 'use'>;
  kill: (dataSourceId: string, threadId: number) => Promise<void>;
  history: Pick<DbHistoryService, 'append'>;
  /** Electron's DB write gate; undefined when no approval UI is attached. Read at call time. */
  requestWrite: () => ((req: DbWriteApprovalRequest, signal?: AbortSignal) => Promise<DbWriteDecision>) | undefined;
  onWrite: (a: DbAgentActivity) => void;
  introspect?: Pick<typeof introspect, 'listSchemas' | 'listObjects' | 'describeTable'>;
  timeoutMs?: number; killTimeoutMs?: number;
}
export class AgentDbService {
  constructor(deps: AgentDbDeps);
  list(): AgentDataSource[];
  describe(caller: AgentCaller, dataSourceId: string, schema?: string, table?: string): Promise<AgentDescribe>;
  query(caller: AgentCaller, dataSourceId: string, sql: string): Promise<AgentRunResult>;
  execute(caller: AgentCaller, dataSourceId: string, sql: string): Promise<AgentRunResult>;
  /** Beta off and shutdown (G5): destroys every in-flight agent session (the server rolls back), withdraws
   *  waiting approvals through their abort, and resolves when all are closed. Calls keep refusing with
   *  `disabled` while the beta is off. */
  closeAll(): Promise<void>;
}
```
- `index.ts` exports `setMcpDbWriteHook(fn: (req: DbWriteApprovalRequest, signal?: AbortSignal) => Promise<DbWriteDecision>): void`, stored in a module `let` like `mcpLaunchHook`. `createDbWiring` deps gain `requestWrite`, `onAgentWrite` and `dataSources: () => DataSource[]`. Index wires `onAgentWrite` to `io.to(DB_LOCAL_ROOM).emit('db:agent-activity', a)`, emitted only while the beta is on. The wiring result gains `agent: AgentDbService`. `applyBeta` (beta off) and `closeDbConnections` close consoles, connections, exports, changes, then `agent.closeAll()`, then `tunnels.closeAll()` last (G5).

Behaviour the tests pin (fake driver: `openSession` records `init` and returns a scripted session; fake gate; fake history):

- [ ] **Step 1: Write the failing unit tests**

- `list shows only sources open to agents` — Off and missing are omitted. A read-only source with `readwrite` lists `access: 'read'`. Prod + readwrite has `writesNeedApproval: true`. Nothing in the result has `host`, `user`, `password` or `ssh` keys.
- `off and unknown ids get the same answer` — `query`, `execute` and `describe` on an Off id and on a random id both reject with `AgentDbError(AGENT_MESSAGES.notFound)`. No session is opened.
- `beta off refuses everything` — `disabled`, for every method.
- `db_query refuses non-reads` — `DELETE FROM t`, `SELECT 1 INTO OUTFILE '/x'` and `/*!50000 DELETE FROM t */` are rejected with `notRead` before any session opens.
- `db_query sessions always open READ ONLY` — for a `readwrite`, not-read-only source, `openSession` gets `{ maxExecutionMs: 60000, readOnly: true }`.
- `db_execute needs readwrite` — a `read` source → `readOnlyAccess(name)`. A read-only source with `readwrite` → `readOnlySource(name)`. A write on non-prod `readwrite` runs with `readOnly: false` and no gate call. A `SELECT` sent to `db_execute` runs with `readOnly: true`.
- `prod writes wait for approval` — the gate gets `{ dataSourceId, dataSourceName, target: 'Prod (db.example.com/app)', statement, requester: { sessionId, name } }`. If it resolves `{ ok: false, error: 'The user denied this statement in Argus.' }`, the call rejects with that text, no session opens, and history gets `outcome: 'denied'`. If it resolves `{ ok: true }`, the statement runs. `requestWrite()` returning undefined → `noApprovalUi`, and nothing is recorded. A prod `SELECT` through `db_execute` never asks.
- `settings changed during the approval wait: nothing runs` — three cases: the gate resolves ok after `agentAccess` becomes `'read'`, after `readOnly` becomes true, or after the source is deleted. Each rejects with `changedWhileWaiting(name)` (deleted → `notFound`), and no session opens.
- `results are capped and recorded` — a scripted 250-row result gives `{ kind: 'rows', rowCount: 200, more: true }`. The kill fn passed to `session.run` is the deps `kill` under `withDeadline`. History gets `{ source: 'agent', kind: 'read', outcome: 'ok', rowCount: 200, sessionId, sessionName }`.
- `writes report affected rows and toast` — an `ok` outcome with 3 rows → `{ kind: 'ok', affectedRows: 3 }`, `onWrite({ dataSourceName, sessionName, affectedRows: 3 })`, history `kind: 'write', affectedRows: 3`.
- `errors are redacted on every path` — `resolve` gives password `s3cret`. `openSession` rejecting with `Access denied … s3cret`, and `session.run` rejecting with a message containing `s3cret`, both reject with text containing `***` and not `s3cret`. The history `error` is redacted too. `resolve` throwing → `secretUnavailable`.
- `timeout and errno 3024 read the same` — a run that outlives `timeoutMs` (use 50 ms) stops the session (kill when `canKill`, else `destroy`) and rejects with `AGENT_MESSAGES.timeout`. A run rejecting with `{ errno: 3024 }` gives the same text.
- `abort during a run stops and closes the session` — aborting `caller.signal` mid-run → `cancelled`. The session gets `close()` or `destroy()`, and history records `outcome: 'error', error: 'Cancelled.'`.
- `at most 4 statements per data source` — with 4 runs held open, a 5th rejects with `busy`. Another source is unaffected. After one finishes, the next call runs.
- `the session is always closed` — after success, error and stop, each opened session ends closed or destroyed.
- `closeAll destroys running agent sessions` (G5) — with one statement running and one call waiting for approval, `closeAll()` destroys the running session (its call rejects `cancelled`), aborts the wait (the gate's signal fires, nothing runs), and resolves after both; history records no `ok`.
- `sql goes with no params` (G4) — `session.run` gets `params: []` for `SELECT '?'`.
- `describe levels` — no schema → `listSchemas(pool, 0)`. A schema → `listObjects` for `'table'` and `'view'`. Schema + table → `describeTable`, and `null` → `AgentDbError('No table "s"."t".')`. Names over 64 chars → `badName`. `table` without `schema` → `tableNeedsSchema`. All go through `connections.use(id, …)`.
- `bad sql input` — empty or whitespace → `sqlRequired`. 50001 chars → `sqlTooLong`. A non-string → `sqlRequired`.

- Wiring (`dbWiring.test.ts`):
  - `agent is tunneled` (G1) — add the `agent` row to Plan 5's `each service is tunneled` table: an agent `query` on an SSH source reaches the base `openSession` with a `stream` and the real DB host.
  - `beta off closes agent before tunnels` (G5) — extend Plan 5's order test: consoles, connections, exports, changes, agent, tunnels.

- [ ] **Step 2: Run them and see them fail** — `npm test -w server -- --test-name-pattern="AgentDb|agent|wiring"` → FAIL.

- [ ] **Step 3: Implement `AgentDbService`.**

Order inside `query`/`execute` (each in-flight call registers its session and abort controller so `closeAll` can reach it): enabled → source lookup + effective access → sql shape → classify → access-vs-kind → (prod write) approval → re-check access on a fresh `dataSources()` read → concurrency slot → `resolve` → `openSession(opts, { maxExecutionMs: timeoutMs, readOnly })` → `run` → close → history → `onWrite`. The concurrency count is a `Map<dataSourceId, number>` released in `finally`. The stop logic copies `ConsoleService.stop`'s rule (KILL QUERY via `deps.kill` under `withDeadline(killTimeoutMs)` when `session.canKill && session.isOpen()`, else `destroy()`, and a failed kill → `destroy()`), without its tab bookkeeping. Remove the abort listener in `finally`. `target` = `` `${name} (${host}${database ? '/' + database : ''})` ``.

- [ ] **Step 4: Write the opt-in integration test** (`{ skip: !process.env.ARGUS_TEST_MYSQL_URL }`, same URL parsing as `ConsoleService.integration.test.ts`)

`agent integration: caps, READ ONLY backstop, writes`. The setup creates a table with 300 rows and a function `bump()` that runs `INSERT` (with `log_bin_trust_function_creators` set, or skip that sub-case when the server refuses `CREATE FUNCTION`). Then:
- `query('SELECT * FROM t')` → 200 rows, `more`.
- `query('SELECT bump()')` on a `readwrite` source → rejects with a server error (READ ONLY transaction), and the table is unchanged.
- `execute('UPDATE t SET v = v + 1 WHERE id = 1')` on non-prod `readwrite` → `affectedRows: 1`.
- `query('SELECT SLEEP(5)')` with `timeoutMs: 1000` → `timeout`, and no stray thread in `SHOW PROCESSLIST` after 2 s.

- [ ] **Step 5: Run `npm run verify`** (and the integration test with `ARGUS_TEST_MYSQL_URL` when the controller's MySQL is up) — green.

- [ ] **Step 6: Commit** — `git commit -m "feat(db): agent database service with access checks and prod approval"`.

---

### Task 5: MCP tools `db_list` / `db_describe` / `db_query` / `db_execute`

**Files:**
- Modify: `server/src/services/mcp/protocol.ts` (`ToolDef.enabled?`, list/call filtering, `instructions`)
- Create: `server/src/services/mcp/dbTools.ts`
- Modify: `server/src/index.ts` (`tools: [...createMcpTools(…), ...createDbMcpTools(() => dbWiring.agent, () => isDatabaseEnabled())]`)
- Test: `server/src/services/mcp/protocol.test.ts`, `server/src/services/mcp/dbTools.test.ts`, `server/src/routes/mcp.test.ts`

**Interfaces:**
- Consumes: Task 4 (`AgentDbService`, `AgentDbError`, `AgentRunResult`, `AgentDescribe`), Task 2 (`formatAgentRows`), `McpCaller`, `ToolError`, `textResult`.
- Produces:
```ts
// protocol.ts
export interface ToolDef<C> { /* … existing … */ enabled?: () => boolean }
// dbTools.ts
export function createDbMcpTools(agent: () => Pick<AgentDbService, 'list' | 'describe' | 'query' | 'execute'>, isEnabled: () => boolean): ToolDef<McpCaller>[];
```
- Tool schemas (all `additionalProperties: false`): `db_list {}`. `db_describe { dataSource: string (required), schema?: string, table?: string }`. `db_query { dataSource, sql }` and `db_execute { dataSource, sql }`, both required. `dataSource` is the id from `db_list`.
- Annotations: `db_list` / `db_describe` / `db_query` → `{ readOnlyHint: true, openWorldHint: false }`. `db_execute` → `{ readOnlyHint: false, destructiveHint: true, openWorldHint: false }`.
- Descriptions (exact):
  - `db_list`: `Data sources the user opened to agents in Argus, with your access (read or readwrite). Pass an id from here as dataSource to the other db_ tools.`
  - `db_describe`: `Schemas of a data source; with schema, its tables and views; with schema and table, its columns, indexes and foreign keys.`
  - `db_query`: `Run one SQL statement that only reads data (SELECT, SHOW, EXPLAIN…). Returns at most 200 rows as tab-separated text; long values are cut. Stops after 60 s.`
  - `db_execute`: `Run one SQL statement that changes data or schema. Needs readwrite access. On a prod data source the user must approve it in Argus first: the call waits until they run or deny it (up to 10 minutes). Stops after 60 s once it runs.`
- `initialize.instructions` gains: ` db_list, db_describe, db_query and db_execute reach the databases the user opened to agents.`

- [ ] **Step 1: Write the failing tests**

- protocol: `disabled tools are neither listed nor callable` — a tool with `enabled: () => false` is missing from `tools/list`, and `tools/call` answers `RPC.invalidParams` `Unknown tool: x`. A tool without `enabled` is unaffected.
- dbTools (fake service):
  - `db_list text and structure` — text has one line per source: `` `${id}  ${name}  ${engine}  ${color}  ${access}${writesNeedApproval ? '  (writes need approval)' : ''}` ``, or `No data sources are open to agents. The user can turn on Agent access for a data source in Argus.` when there are none. `structuredContent.dataSources` equals `list()`.
  - `db_query rows` — the text is `formatAgentRows(…)` plus `` `\n(${elapsedMs} ms)` ``. `structuredContent` is `{ columns, rowCount, more, cutCells }` with no rows, to avoid doubling the tokens.
  - `db_execute ok` — text `` `OK, ${n} rows affected.` `` + `` ` ${info}` `` when info is non-empty.
  - `AgentDbError becomes isError` — the service rejects `new AgentDbError('x')` → result `{ isError: true, content: [{ text: 'x' }] }`.
  - `argument shapes` — `dataSource` missing or not a string → ToolError `dataSource must be a data source id from db_list`. `sql` not a string → passed through for the service to reject (one source of truth for the messages).
  - `the caller and its signal reach the service` — `{ sessionId, name, signal }` arrives unchanged.
- routes/mcp: `db tools appear only with the Databases beta on` — through the real router with the existing token helper, `tools/list` includes `db_query` when `isEnabled` is true and excludes it when false.

- [ ] **Step 2: Run the tests and see them fail.**

- [ ] **Step 3: Implement.** In `handleRpc`, `tools/list` filters on `t.enabled?.() !== false`, and `tools/call` finds only among enabled tools. `dbTools.ts` maps `AgentDbError` to `ToolError` and lets other errors propagate (`handleRpc` logs them as `Internal error`; their texts are already redacted at the source). In `index.ts`, pass closures: `dbWiring` and `isDatabaseEnabled` are declared later in the file and are read only at call time.

- [ ] **Step 4: Run `npm run verify`** — green.

- [ ] **Step 5: Commit** — `git commit -m "feat(mcp): db_list, db_describe, db_query and db_execute tools"`.

---

### Task 6: Electron DB write gate (approval cards in main)

**Files:**
- Create: `electron/src/dbWriteGate.ts`
- Modify: `electron/src/main.ts` (create the gate next to `launchGate`; `setMcpDbWriteHook`; IPC `dbwrite:list` / `dbwrite:approve` / `dbwrite:deny`; `dbwrite:changed` to the window; `rehome` wherever `launchGate?.rehome` is called; tick on the existing 30 s interval), `electron/src/preload.ts` (`electronDbWrite` bridge)
- Test: `electron/src/dbWriteGate.test.ts`

**Interfaces:**
- Consumes: `DbWriteApprovalRequest`, `DbWriteDecision`, `PendingDbWriteView` (type-only), `setMcpDbWriteHook` (Task 4), `launchSender`, `UUID_RE`, `sendTo`, `getFocusedWindowId`, `postNotification`, `bringLaunchWindowToFront`.
- Produces:
```ts
export const DB_WRITE_LIMITS = { maxPending: 3, expiryMs: 600_000 } as const;
export interface DbWriteGateDeps {
  now(): number; newId(): string; targetWindow(): string;
  changed(windowId: string, reason: 'added' | 'updated'): void;
  notifyIfBackground(view: PendingDbWriteView, windowId: string): void;
}
export interface DbWriteGate {
  request(req: DbWriteApprovalRequest, signal?: AbortSignal): Promise<DbWriteDecision>;
  list(windowId: string): PendingDbWriteView[];
  approve(id: string): DbWriteDecision;
  deny(id: string): void;
  tick(): void;
  windowOf(id: string): string | undefined;
  rehome(closedWindowId: string): void;
}
export function createDbWriteGate(deps: DbWriteGateDeps): DbWriteGate;
```
- Preload: `electronDbWrite: { list(): Promise<PendingDbWriteView[]>; approve(id: string): Promise<DbWriteDecision>; deny(id: string): Promise<void>; onChanged(cb: () => void): () => void }`.
- Decision texts (exact): deny → `The user denied this statement in Argus.`; expiry → `Nobody approved this statement in time.`; abort → `Cancelled.`; over the cap → `Too many database writes are waiting for approval in Argus.`

- [ ] **Step 1: Write the failing tests** (`make()` helper like `launchGate.test.ts`)

- `a request shows a card and waits` — `list('main')` has one view with `requestedBy` = requester name. The promise is pending. `changed('main','added')` and `notifyIfBackground` are logged.
- `approve resolves ok and removes the card`, and a second `approve` on the same id → `{ ok: false, error: 'No such pending write' }`.
- `deny resolves with the denial text`.
- `abort withdraws the card` — aborting the signal removes the view and resolves `Cancelled.`. An already-aborted signal resolves at once with no card.
- `expiry` — `advance(600_001)` then `tick()` removes the card and resolves `Nobody approved this statement in time.`. `approve` after the expiry time but before `tick` also refuses and resolves the waiter.
- `no dedupe and a cap of 3` — two identical requests make two cards. The 4th live request resolves with the cap text immediately, and no card is added.
- `rehome` moves cards of a closed window to `main`.

- [ ] **Step 2: Run and see them fail** — `npm run test:electron` → FAIL.

- [ ] **Step 3: Implement the gate, then wire main/preload.**

`dbwrite:approve` uses `launchSender(e, true)` (a focused window's main frame), `UUID_RE`, and `windowOf(id) === sender`, the same as `launch:approve`. `dbwrite:deny` and `dbwrite:list` use `launchSender(e, false)`. The notification is title `Database write waiting for approval`, subtitle `view.dataSourceName`, body `` `${view.requestedBy} wants to change data` ``. It never includes the statement, which can carry row values, in Notification Center. `changed` with `'added'` brings the window to the front, as for launches.

- [ ] **Step 4: Run `npm run verify`** — green.

- [ ] **Step 5: Commit** — `git commit -m "feat(db): approval gate for agent writes to prod data sources"`.

---

### Task 7: Approval card and agent-write toast in the renderer

**Files:**
- Create: `client/src/hooks/useDbWriteApprovals.ts`, `client/src/app/ui/PendingDbWriteCard.tsx`
- Modify: `client/src/app/ui/LaunchCardStack.tsx` (render DB write cards too), `client/src/utils/platform.ts` (`ElectronDbWriteBridge`, `electronDbWrite?` on `Window`), `client/src/app/database/useDatabasesUi.tsx` (`db:agent-activity` listener while enabled)
- Test: `client/src/app/ui/PendingDbWriteCard.test.tsx`, `client/src/hooks/useDbWriteApprovals.test.ts`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Consumes: Task 6 bridge, `PendingDbWriteView`, `DbAgentActivity`, `pushToast`, `Button`, `Text`, `Row`/`Stack`.
- Produces: `useDbWriteApprovals(): { pending: PendingDbWriteView[]; approve(id: string): Promise<DbWriteDecision>; deny(id: string): Promise<void> }` (same refresh-on-hint pattern as `useLaunches`). `PendingDbWriteCard({ view, onApprove, onDeny })`.

Card content (exact copy): eyebrow `Database write` with a `PROD` tag (prod style from `DatabasesSection`); line `` `${requestedBy} wants to run this on ${target}` ``; the statement in a mono, pre-wrapped block, max height about 12 lines with its own scroll; buttons `Deny` (secondary) and `Run` (destructive). A failed approve shows the error with `toastError`. The stack's `aria-live` line for the newest DB card is `` `Database write request from ${requestedBy}` ``. Toast for `db:agent-activity`: `` `${sessionName} changed ${n === 1 ? '1 row' : `${n} rows`} in ${dataSourceName}` ``, tone `ok`.

- [ ] **Step 1: Write the failing tests**

- Card: `shows requester, target and the full statement`; `Run calls onApprove(id)`, `Deny calls onDeny(id)`; `a long statement scrolls inside the card` (the block has an overflow style and the card's height stays bounded); `a failed approve toasts the error`.
- Hook: `refreshes on the changed hint` and `no bridge → empty and approve returns Unavailable`.
- Stack: `renders DB cards even with no pending launches`, `renders nothing when both lists are empty`.
- useDatabasesUi: `agent activity toasts while enabled` (`3 rows`, `1 row`), and `no listener while the beta is off`.

- [ ] **Step 2: Run and see them fail** — `npm test -w client -- PendingDbWriteCard useDbWriteApprovals useDatabasesUi`.

- [ ] **Step 3: Implement.** Keep `LaunchCardStack`'s single fixed stack and its `SuppressUnder`, so native terminal overlays never cover a DB card. DB cards go first, ordered by `receivedAt`, and count toward the same `MAX_VISIBLE`. Styles use tokens and the layout primitives (`argus/no-raw-style-scale`).

- [ ] **Step 4: Run `npm run verify`** — green (including `copy.test.ts` and `feedbackSurfaces.test.ts`).

- [ ] **Step 5: Commit** — `git commit -m "feat(db): approval card and toast for agent writes"`.

---

### Task 8: Agent access in the data source dialog and user docs

**Files:**
- Modify: `client/src/app/database/dataSourceForm.ts` (`agentAccess` in form, `emptyForm`, `formFromView`, `toInput`, new `agentAccessNote`), `client/src/app/database/DataSourceSheet.tsx` (segmented control + note; new prop `mcpServerEnabled: boolean`), `client/src/app/database/useDatabasesUi.tsx` (options gain `mcpServerEnabled?: boolean`, passed to the sheet), `client/src/app/ArgusApp.tsx` (pass `mcpServerEnabled: config?.mcpServerEnabled === true`), `site/beta/database.md` ("Agent access" section)
- Test: `client/src/app/database/dataSourceForm.test.ts`, `client/src/app/database/DataSourceSheet.test.tsx`

**Interfaces:**
- Consumes: `DbAgentAccess`, `DataSourceForm`.
- Produces: `DataSourceForm.agentAccess: DbAgentAccess` (default `'off'`); `agentAccessNote(form: Pick<DataSourceForm, 'agentAccess' | 'readOnly' | 'color'>, mcpServerEnabled: boolean): string[]`.

Copy (exact). Group label `Agent access`. Options `Off` / `Read only` / `Read and write`. When the access is not Off, `agentAccessNote` returns these lines in this order:
1. `Claude sessions in Argus can use this data source through the Argus MCP server. Rows an agent reads become part of that session’s conversation.` (always)
2. `This data source is read-only, so agents can only read.` (`readOnly` and `readwrite`)
3. `Each agent write waits for your approval in Argus.` (`color === 'prod'`, `readwrite`, not `readOnly`)
4. `The Argus MCP server is off in Settings, so sessions can’t reach this data source yet.` (`!mcpServerEnabled`)

- [ ] **Step 1: Write the failing tests**

- Form: `agentAccess defaults to off, round-trips through formFromView/toInput`, and `a view without agentAccess reads as off`.
- `agentAccessNote` table: Off → `[]`. `read` → `[line1]`. `readwrite` + readOnly → `[line1, line2]`. `readwrite` + prod → `[line1, line3]`. Any non-Off with MCP off adds `line4` last.
- Sheet: `Agent access sits between Read only and SSH tunnel` (G13, DOM order of the group labels); `the Agent access control saves the choice` (pick Read and write → `create` is called with `agentAccess: 'readwrite'`), and `notes follow the settings` (toggling Read only shows line 2).

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.** Dialog order (ruling G13): General (… Read only), then Agent access, then SSH tunnel (Plan 5), then Test connection — the control sits under the `Read only` toggle and above the SSH tunnel group, and the notes render as caption text below it (tone muted; line 4 tone warn). Docs: add an "Agent access" section to `site/beta/database.md` covering the three levels, read-only winning, prod approval cards, the 200-row / 60 s limits, history, and the note that agents only reach Argus sessions started while the MCP server setting is on.

- [ ] **Step 4: Run `npm run verify`** — green (`check:deps` includes `check-docs-links`).

- [ ] **Step 5: Manual check** (`npm run dev`, betaDatabase + MCP server on, a throwaway MySQL): in a new Claude session, `db_list` shows only the non-Off sources. `db_query` on a Read only source refuses `DELETE`. A prod Read and write source shows the card, Deny tells the agent, and Run runs it and toasts. ⎋ in the agent while the card is up removes the card. Changing Agent access to Off while the card is up, then Run → `changed while the statement waited`. `GET /api/databases/<id>/history` lists the calls.

- [ ] **Step 6: Commit** — `git commit -m "feat(db): agent access setting in the data source dialog"`.
