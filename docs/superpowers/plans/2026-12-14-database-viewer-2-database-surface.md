# Database viewer — Plan 2: Database surface, switch and tree

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind `betaDatabase`, the main area gains a second surface, **Database**, reached from a `Sessions | Database N` title-bar switch, ⌘⇧D, ⌘K or the sidebar: it shows a tab strip of open DB tabs, a lazily loaded schema tree (schema → tables / views → columns, indexes, foreign keys) and a placeholder body where consoles and the grid arrive in Plan 3.

**Architecture:** Server: a `ConnectionManager` keeps one small mysql2 pool per data source (lazy connect, idle close after 10 min), `introspect.ts` reads `information_schema` with parameterized, paged queries (500 per page + "show more"), a `DbTabStore` persists open tabs globally in `server/data/dbtabs.json`, and new `/api/databases` routes expose all three behind the existing exposure → beta gates. Changes are signalled with a payload-less `db:changed` socket event sent only to a `db:local` room that exposed sockets never join. Client: `useDbWorkspace` (tabs + live connections), a per-window `useDbSurface` (which surface, which tab), a `SchemaTreeStore` per data source, and the `DatabaseSurface` view layered over the still-mounted Sessions surface.

**Tech Stack:** Express, node:test (+tsx), `mysql2/promise` pools, Socket.io rooms, React + Vitest, lucide icons.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md` — sections "Opening it: the sidebar", "Switching between Sessions and Database", "Explorer tree", "Large-result protection", "Server shape". Plan 1 (`docs/superpowers/plans/2026-12-14-database-viewer-1-data-sources.md`) is done; this plan extends the code it produced.

## Global Constraints

- Everything from Plan 1's Global Constraints still holds (root deps, `import type` only from `@argus/shared` in server/electron, no secret in any response/socket payload/log, exposure 403 `{ error: 'Databases are only available on this Mac.' }` before the beta 404, `betaDatabase` off → no route, no UI, no fetch, `npm run verify` green before every code commit).
- Every new `/api/databases/*` route goes through the router's existing exposure → beta middleware (`server/src/routes/databases.ts`); none is mounted elsewhere.
- Socket: DB events go only to room `db:local`; a socket joins it only when `socket.data.exposedRequest === false`. Never `io.emit` a DB event.
- Identifiers (schema, table names) reach SQL only as `?` parameters against `information_schema`; never interpolated. Server validates them as strings of 1–64 characters.
- Metadata page size: **500**; queries fetch `LIMIT 501 OFFSET ?` and return `hasMore` (spec "Large-result protection").
- Metadata query timeout: **30000 ms** (mysql2 per-query `timeout`), plus `SET SESSION max_execution_time = 30000` on each new pool connection, ignoring the error on servers without the variable (MariaDB).
- Pool: `connectionLimit: 2` per data source; idle close after **600000 ms** (10 min) since last use; default connect timeout **10000 ms** (same as Test connection).
- Errors shown to the user never contain the password (reuse `describeDbError`).
- Surface state (`sessions` | `database`, active tab id) is **per window**, in localStorage key `argus.dbSurface.<windowId>` (swept by `clearWindowUiState`). Tabs themselves are global (server).
- Shortcut: ⌘⇧D (`mod+shift+d`, free in `keyboard/registry.ts` and `electron/src/menuShortcuts.ts`), action id `toggle-database`.
- Client conventions from Plan 1: `api`/`authFetch`, `toastError()`, `States.tsx`, layout primitives + `argus/no-raw-style-scale`, writing guide (noun "data source", "console", "tab"; sentence case), hover changes background only, `useRegisterCommands` + `drift.test.ts`.

## Decisions this plan makes (spec left them open)

- **Sessions surface stays mounted under the Database surface** (`visibility: hidden` + `inert`, native overlays suppressed with `useOverlaySuppression('all')`): unmounting or `display: none` would refit every terminal and resize its pty (the SIGWINCH reprint problem), and returning must restore the Mosaic exactly.
- **⌘⇧D is a renderer shortcut, not a native menu item:** menu items have no beta gating, so a View-menu item would show (and reach the palette) while the beta is off. Known gap: while a native terminal tile has key focus the keystroke doesn't reach the renderer; use the switch or ⌘K. Revisit when the beta graduates.
- **`Database: Open tab…` folds into "Switch to database tab…"** (picker of open tabs); opening a table by name needs a cross-schema search, which the tree already covers.
- **No per-window tab ownership yet:** Plan 2 tabs hold no editable state, so two windows may show the same tab. Plan 3 adds "last window wins" when console text exists.
- **Tables and views are separate paged folders** (`kind` query param) so "Show more" pages one list, not a mix.
- **System schemas are listed, muted, after user schemas**, rather than hidden.

## Review Focus

1. **A data source edited or deleted while connected** — its pool must close (the next tree load reconnects with the new host/password), deleting it removes its tabs, and a window showing one of those tabs falls back to a neighbouring tab or to Sessions. (Task 6 tests `update closes the pool`, `delete removes its tabs`; Task 8 test `active tab removed falls back`.)
2. **A schema with thousands of tables** — the Tables folder shows 500 and a "Show 500 more" row; clicking it appends the next page, never re-fetching or holding everything. (Task 3 test `501 rows → 500 items and hasMore`; Task 10 test `show more appends the next page`.)
3. **Expanding a source that can't connect** (VPN down, wrong password) — fails within the connect timeout, shows an inline error with Retry on the row/tree, caches nothing, and Retry reconnects. (Task 4 test `failed connect is not cached`; Task 9 test `connect failure shows retry`.)
4. **Odd identifiers** — schema/table names containing backticks, quotes, spaces, `%`, `_`, or non-ASCII must load correctly (URL-encoded on the client, parameters on the server, never LIKE). (Task 3 test `identifiers are parameters`; Task 6 test `encoded table name reaches introspection decoded`.)
5. **Two windows** — a tab opened in window A appears in window B's sidebar and tab strip via `db:changed`, and an exposed (tunnel) socket never receives `db:changed`. (Task 6 test `exposed sockets never join db:local`; Task 7 test `reloads on db:changed`.)

---

### Task 1: Keychain wording and known limitation

Carried from Plan 1's final review. Comments only, plus one spec note.

**Files:**
- Modify: `native/vault/src/vault.mm:82-86` (comment above `Has`)
- Modify: `server/src/services/db/vault.ts:6,20` (the `has` doc comments)
- Modify: `server/src/services/db/DataSourceService.ts` (the `view()` doc comment, "so no Keychain prompt")
- Modify: `electron/src/main.ts:322` (the `has` doc comment)
- Modify: `docs/superpowers/specs/2026-12-14-database-viewer-design.md` ("Constraints from the codebase" → **Keychain** bullet)

- [ ] **Step 1: Reword.** Every comment claiming the presence check "never prompts" / "no Keychain prompt" becomes "never reads the secret (no per-item ACL prompt)". In `vault.mm` keep the explanation that attributes-only means the item ACL is not consulted, and add: "A locked login keychain can still show the macOS unlock dialog: the legacy file keychain ignores kSecUseAuthenticationUIFail."
- [ ] **Step 2: Spec note.** Append to the Keychain bullet: "Known limitation: the presence check never reads a secret, but a **locked** login keychain may still show the macOS unlock dialog — the legacy file keychain ignores `kSecUseAuthenticationUIFail`, and the Data Protection keychain needs entitlements the self-signed build lacks."
- [ ] **Step 3: Verify** `grep -rn "never prompts\|no Keychain prompt" native/vault server/src electron/src` → no output; `npm run build:all` → PASS.
- [ ] **Step 4: Commit** `docs(db): presence check never reads the secret; locked-keychain limitation`.

### Task 2: Shared types and the pool driver

**Files:**
- Modify: `shared/src/types.ts` ("Databases" section; `ServerToClientEvents` gets `'db:changed': () => void`)
- Create: `server/src/services/db/connectOptions.ts` (moved out of `testConnection.ts`)
- Modify: `server/src/services/db/testConnection.ts` (use the moved helpers; behaviour unchanged)
- Modify: `server/src/services/db/drivers/types.ts`, `server/src/services/db/drivers/mysql.ts`
- Test: `server/src/services/db/drivers/mysql.test.ts`, existing `testConnection.test.ts`

**Interfaces:**
- Produces (shared, exact):
```ts
export type DbTabKind = 'table' | 'console';
export interface DbTab { id: string; dataSourceId: string; kind: DbTabKind; title: string; schema?: string; table?: string; createdAt: number }
export interface DbOpenTabRequest { dataSourceId: string; kind: DbTabKind; schema?: string; table?: string }
export interface DbConnectionState { dataSourceId: string; serverVersion: string }
export interface DbWorkspace { tabs: DbTab[]; connections: DbConnectionState[] }
export interface DbPage<T> { items: T[]; offset: number; hasMore: boolean }
export interface DbSchemaInfo { name: string; system: boolean }
export type DbObjectKind = 'table' | 'view';
export interface DbObjectInfo { name: string; kind: DbObjectKind }
export interface DbColumnInfo { name: string; type: string; nullable: boolean; primaryKey: boolean; defaultValue: string | null }
export interface DbIndexInfo { name: string; unique: boolean; columns: string[] }
export interface DbForeignKeyInfo { name: string; columns: string[]; refSchema: string; refTable: string; refColumns: string[] }
export interface DbTableDetail { columns: DbColumnInfo[]; indexes: DbIndexInfo[]; foreignKeys: DbForeignKeyInfo[] }
```
- Produces (server):
  - `connectOptionsFor(ds: DataSource, password: string | null): DbConnectOptions` (tls = `effectiveTlsMode(ds)`, `connectTimeoutMs` = `ds.options?.connectTimeoutMs ?? 10000`); `describeDbError(err: unknown, password: string | null): string`; `DEFAULT_CONNECT_TIMEOUT_MS = 10000`.
  - In `drivers/types.ts`: `interface DbPool { query<T = Record<string, unknown>>(sql: string, params: unknown[], timeoutMs: number): Promise<T[]>; serverVersion(): string; close(): Promise<void> }`; `DbDriver` gains `openPool(opts: DbConnectOptions): Promise<DbPool>`.
  - `METADATA_TIMEOUT_MS = 30000` and `openMysqlPool(opts: DbConnectOptions, create: (cfg: PoolOptions) => Pool = createPool): Promise<DbPool>` exported from `drivers/mysql.ts` (`Pool`/`PoolOptions`/`createPool` from `mysql2/promise`); `mysqlDriver.openPool = (o) => openMysqlPool(o)`.

- [ ] **Step 1: Write failing tests** in `mysql.test.ts`, calling `openMysqlPool` with a fake `create` (ESM modules can't be stubbed; the existing tests use real sockets): it passes `buildMysqlConfig(opts)` plus `connectionLimit: 2`; it checks out one connection, reads `SELECT VERSION()` and releases it (a failure there rejects and ends the pool); every new pool connection runs `SET SESSION max_execution_time = 30000` and an error from it is swallowed; `query(sql, params, ms)` calls `pool.query({ sql, values: params, timeout: ms })` and returns the rows; a pool `error` event does not throw. Existing `testConnection` tests stay green.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/drivers/mysql.test.ts src/services/db/testConnection.test.ts` → FAIL.
- [ ] **Step 3: Implement** with `mysql2/promise` `createPool`; hook `SET SESSION max_execution_time` through the underlying pool's `'connection'` event (callback API: `conn.query(sql, () => {})`). `close` = `withDeadline(pool.end(), 1000, …)`, falling back to nothing on timeout.
- [ ] **Step 4: Run** → PASS; `npm run build:all` → PASS.
- [ ] **Step 5: Commit** `feat(db): shared explorer types and pooled driver`.

### Task 3: Introspection queries

**Files:**
- Create: `server/src/services/db/introspect.ts`
- Test: `server/src/services/db/introspect.test.ts`; extend `server/src/services/db/drivers/mysql.integration.test.ts` (opt-in, `ARGUS_TEST_MYSQL_URL`)

**Interfaces:**
- Consumes: `DbPool` (Task 2).
- Produces: `METADATA_PAGE = 500`; `SYSTEM_SCHEMAS = ['information_schema', 'mysql', 'performance_schema', 'sys']`;
  `listSchemas(pool: DbPool, offset: number): Promise<DbPage<DbSchemaInfo>>`;
  `listObjects(pool: DbPool, schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>>`;
  `describeTable(pool: DbPool, schema: string, table: string): Promise<DbTableDetail | null>` (null when the table has no columns, i.e. doesn't exist).

- [ ] **Step 1: Write failing tests** with a fake `DbPool` that records `(sql, params, timeoutMs)` and returns canned rows:
  - `501 rows → 500 items and hasMore` for `listSchemas` and `listObjects`; 500 rows → `hasMore: false`; `offset` echoed.
  - `identifiers are parameters`: calling `listObjects(pool, "we\`ird 'name%_ü", 'table', 0)` puts that exact string in `params`, never in `sql`, and `sql` has no `LIKE`.
  - schemas: user schemas sort before `SYSTEM_SCHEMAS` (SQL orders by `SCHEMA_NAME IN (…)`, then name); `system` flag mapped.
  - objects: `kind: 'table'` filters `TABLE_TYPE = 'BASE TABLE'`, `'view'` filters `TABLE_TYPE = 'VIEW'`.
  - `describeTable`: columns in `ORDINAL_POSITION` order with `type` from `COLUMN_TYPE`, `primaryKey` from `COLUMN_KEY = 'PRI'`, `nullable` from `IS_NULLABLE = 'YES'`; index rows from `STATISTICS` grouped by `INDEX_NAME` in `SEQ_IN_INDEX` order, `unique` = `NON_UNIQUE = 0`; FK rows from `KEY_COLUMN_USAGE` with `REFERENCED_TABLE_NAME IS NOT NULL` grouped by `CONSTRAINT_NAME`; no column rows → `null`.
  - every query passes `METADATA_TIMEOUT_MS`.
  - Integration (opt-in): against a real MySQL, create a schema with a table (PK, unique index, FK) and a view; assert the four functions return them.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/introspect.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Read columns by alias (`SELECT COLUMN_NAME AS name …`) so MySQL 8's upper-case `information_schema` column names don't leak into the mapping. Pages use `LIMIT 501 OFFSET ?`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): information_schema introspection`.

### Task 4: `ConnectionManager`

**Files:**
- Create: `server/src/services/db/ConnectionManager.ts`
- Test: `server/src/services/db/ConnectionManager.test.ts`

**Interfaces:**
- Consumes: `DbDriver.openPool`, `DbPool` (Task 2).
- Produces:
```ts
class ConnectionManager {
  constructor(deps: {
    driver: Pick<DbDriver, 'openPool'>;
    /** null → unknown data source. Reads the Keychain only here, at connect time. */
    resolve: (id: string) => DbConnectOptions | null;
    idleMs?: number;          // default 600000
    onChange?: () => void;    // connected set changed
  });
  /** Connects if needed (concurrent callers share one attempt), resets the idle timer. Rejects with DbConnectError. */
  acquire(id: string): Promise<DbPool>;
  /** Wraps acquire + a callback; resets the idle timer again when the callback settles. */
  use<T>(id: string, fn: (pool: DbPool) => Promise<T>): Promise<T>;
  state(): DbConnectionState[];
  close(id: string): Promise<void>;
  closeAll(): Promise<void>;
}
class DbConnectError extends Error { status: 404 | 502 }
```

- [ ] **Step 1: Write failing tests** with a fake driver: `concurrent acquire shares one connect` (two `acquire` calls before it resolves → `openPool` called once); `failed connect is not cached` (first `openPool` rejects → `DbConnectError` status 502 with a message free of the password; second `acquire` calls `openPool` again); unknown id → status 404 and no `openPool`; `state()` lists `{ dataSourceId, serverVersion }` only for open pools; `onChange` fires on open and on close; idle close (`idleMs: 20`) closes the pool and fires `onChange`, while a `use` callback still running keeps it open until it settles; `close` during a pending connect closes the pool once it arrives and does not list it; `closeAll` closes every pool.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/ConnectionManager.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Idle timers `unref()`. A generation counter per id makes a `close` during connect win. Error text via `describeDbError`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): connection manager with idle close`.

### Task 5: `DbTabStore` and tab service

**Files:**
- Create: `server/src/persistence/DbTabStore.ts`
- Create: `server/src/services/db/DbTabService.ts`
- Test: `server/src/persistence/DbTabStore.test.ts`, `server/src/services/db/DbTabService.test.ts`

**Interfaces:**
- Produces:
  - `class DbTabStore { constructor(filePath: string); load(): Promise<DbTab[]>; save(tabs: DbTab[]): Promise<void> }` — same shape as `DataSourceStore` (validation filter, `.bak` on `SyntaxError`, `atomicWrite`).
  - `class DbTabService { constructor(deps: { store: DbTabStore; newId?: () => string; now?: () => number; onChange?: () => void }); ready(): Promise<void>; list(): DbTab[]; open(req: DbOpenTabRequest, dataSourceExists: boolean): Promise<{ ok: true; tab: DbTab; created: boolean } | { ok: false; status: 400 | 404; error: string }>; close(tabId: string): Promise<boolean>; removeForDataSource(dataSourceId: string): Promise<void> }`

- [ ] **Step 1: Write failing tests**: store round-trips; drops invalid entries (bad id, unknown kind, table tab missing `schema`/`table`, names longer than 64); `corrupt file is backed up and loads empty`. Service: opening the same table twice returns the existing tab with `created: false`; console tabs are titled `Console 1`, `Console 2`, … per data source, reusing the lowest free number; table tabs are titled with the table name; unknown data source → 404; table request without `schema`/`table` → 400; `close` unknown → false; `removeForDataSource` drops only that source's tabs; `onChange` fires after each persisted change.
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/persistence/DbTabStore.test.ts src/services/db/DbTabService.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Serialize writes with a promise chain as `DataSourceService` does.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): persisted database tabs`.

### Task 6: Explorer and tab routes, `db:local` room, wiring

**Files:**
- Modify: `server/src/routes/databases.ts`
- Modify: `server/src/socket/rooms.ts` (`export const DB_LOCAL_ROOM = 'db:local'`)
- Modify: `server/src/socket/handler.ts` (join `DB_LOCAL_ROOM` on connection when not exposed)
- Modify: `server/src/index.ts` (construct `ConnectionManager`, `DbTabService` with `new DbTabStore(path.join(dataDir, 'dbtabs.json'))`; `onChange` of both → `io.to('db:local').emit('db:changed')` only while the beta is on; `closeAll()` in `shutdownServer`)
- Test: `server/src/routes/databases.test.ts`, `server/src/socket/handler.test.ts`

**Interfaces:**
- Consumes: Tasks 3–5. `DatabaseRouteDeps` gains `connections: Pick<ConnectionManager, 'acquire' | 'use' | 'state' | 'close'>` and `tabs: Pick<DbTabService, 'ready' | 'list' | 'open' | 'close' | 'removeForDataSource'>`.
- Routes (all under the existing gate middleware; static paths registered before `/:id…`):
  - `GET /workspace` → `DbWorkspace`
  - `POST /tabs` (body `DbOpenTabRequest`) → 201 `DbTab` when created, 200 when it already existed
  - `DELETE /tabs/:tabId` → 204, 404 unknown
  - `POST /:id/connect` → `DbConnectionState`; 404 unknown; 502 `{ error }` on failure
  - `POST /:id/disconnect` → 204
  - `GET /:id/schemas?offset=` → `DbPage<DbSchemaInfo>`
  - `GET /:id/schemas/:schema/objects?kind=table|view&offset=` → `DbPage<DbObjectInfo>`
  - `GET /:id/schemas/:schema/objects/:name` → `DbTableDetail`; 404 `{ error: 'Table not found.' }` when null
  - `PUT /:id` and `DELETE /:id` additionally `connections.close(id)` after success; `DELETE /:id` also `tabs.removeForDataSource(id)`.
- Validation: `offset` a non-negative integer (default 0, else 400); `kind` in `table|view` (else 400); `schema` / `name` 1–64 chars (else 400). Connect failures (`DbConnectError`) → their `status` + `{ error: message }`.

- [ ] **Step 1: Write failing tests**: extend `every route refuses exposed requests` and the flag-off 404 test to the eight new routes; `update closes the pool` and `delete removes its tabs` (spies on the fakes); `encoded table name reaches introspection decoded` (`GET /ds1/schemas/a%20b/objects/we%60ird` → fake `describeTable` receives `'a b'`, ``'we`ird'``); bad `offset` / `kind` → 400; connect failure → 502 with the message and no password in the body; `POST /tabs` twice for one table → 201 then 200 with the same id. Handler: `exposed sockets never join db:local` (a socket with `exposedRequest: true` is not in the room; a local one is).
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="databases|db:local"` → FAIL.
- [ ] **Step 3: Implement.** In `index.ts` the `resolve` passed to `ConnectionManager` is `id => { const ds = service.get(id); return ds ? connectOptionsFor(ds, service.resolveSecrets(id).password) : null }` (strip `hasPassword`/`hasSshPassphrase` first, as the `/:id/test` route does).
- [ ] **Step 4: Run** → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): explorer, tab and connection routes`.

### Task 7: Client API, `useDbWorkspace`, `useDataSources` fixes

**Files:**
- Modify: `client/src/services/api.ts` (Databases block)
- Create: `client/src/hooks/useDbWorkspace.ts`
- Modify: `client/src/hooks/useDataSources.ts`
- Test: `client/src/hooks/useDbWorkspace.test.ts`, `client/src/hooks/useDataSources.test.ts`

**Interfaces:**
- Produces: `api.getDbWorkspace(): Promise<DbWorkspace>`, `api.openDbTab(r: DbOpenTabRequest): Promise<DbTab>`, `api.closeDbTab(tabId: string): Promise<void>`, `api.connectDataSource(id: string): Promise<DbConnectionState>`, `api.disconnectDataSource(id: string): Promise<void>`, `api.listDbSchemas(id: string, offset: number): Promise<DbPage<DbSchemaInfo>>`, `api.listDbObjects(id: string, schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>>`, `api.describeDbTable(id: string, schema: string, table: string): Promise<DbTableDetail>` — every path segment through `encodeURIComponent`.
- `useDbWorkspace(enabled: boolean, socket: Socket<ServerToClientEvents, ClientToServerEvents>): { tabs: DbTab[]; connections: DbConnectionState[]; loading: boolean; error: unknown; reload(): Promise<void>; openTab(r: DbOpenTabRequest): Promise<DbTab>; closeTab(tabId: string): Promise<void>; connect(id: string): Promise<DbConnectionState> }` — `openTab`/`closeTab`/`connect` apply their result locally and the `db:changed` reload reconciles.

- [ ] **Step 1: Write failing tests**: `useDbWorkspace` — disabled → no fetch, no socket listener; enabled → loads; `reloads on db:changed`; `openTab` adds the returned tab once even if it already existed; a reload that resolves after a newer one is ignored. `useDataSources` (Plan 1 deferred minors): `reload` while disabled does nothing; an older reload resolving after a newer one doesn't overwrite it; turning the flag off then on reports `loading: true` until the new load settles (no stale list flash).
- [ ] **Step 2: Run** `npm test -w client -- useDbWorkspace useDataSources` → FAIL.
- [ ] **Step 3: Implement.** Both hooks guard with a request-sequence ref and an `enabledRef`; the enable effect resets `settled` before loading.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): workspace hook; data source hook ignores stale and disabled loads`.

### Task 8: Surface state, title-bar switch, ⌘⇧D and commands

**Files:**
- Create: `client/src/app/database/useDbSurface.ts`
- Create: `client/src/app/ui/SurfaceSwitch.tsx` (+ CSS in `client/src/index.css` reusing the `.argus-viewctl` segment look)
- Modify: `client/src/app/state/windowUiState.ts` (`dbSurfaceKey = (windowId) => \`argus.dbSurface.${windowId}\``)
- Modify: `client/src/keyboard/registry.ts` (`toggle-database`, label `Switch between Sessions and Database`, category `Navigation`, `defaultCombo: 'mod+shift+d'`)
- Modify: `client/src/commands/sources/shortcuts.ts` + `client/src/commands/sources/context.ts` (`shortcut:toggle-database`, `when: ctx.databaseAvailable`)
- Test: `client/src/app/database/useDbSurface.test.ts`, `client/src/app/ui/SurfaceSwitch.test.tsx`

**Interfaces:**
- Consumes: `DbTab` list from `useDbWorkspace` (Task 7).
- Produces:
```ts
type DbSurface = 'sessions' | 'database';
function useDbSurface(enabled: boolean, tabs: DbTab[]): {
  surface: DbSurface;              // always 'sessions' while disabled
  activeTabId: string | null;      // remembered while on Sessions
  showSessions(): void;
  showDatabase(tabId?: string): void;  // no tab id → the remembered one, else the first tab; no tabs → stays on Sessions
  toggle(): void;
};
<SurfaceSwitch surface tabCount onSessions() onDatabase() />
```
- `CommandContext` gains `databaseAvailable: boolean` and `toggleDatabase(): void`.

- [ ] **Step 1: Write failing tests**: `useDbSurface` — disabled → `'sessions'` whatever is stored; `showDatabase('t2')` then reload (re-render a fresh hook) restores `database`/`t2` from `argus.dbSurface.<windowId>`; `active tab removed falls back` (to the tab after it, else before it; none left → `sessions`, `activeTabId: null`); `toggle` with no tabs stays on Sessions. `SurfaceSwitch` — renders `Sessions` and `Database` with the count; Database is `disabled` with tooltip `Open a table or console first` when `tabCount` is 0; `aria-pressed` follows `surface`. Drift test passes with the new shortcut.
- [ ] **Step 2: Run** `npm test -w client -- useDbSurface SurfaceSwitch drift` → FAIL.
- [ ] **Step 3: Implement.** The shortcut palette row: title `Switch to Database` / `Switch to Sessions` by current surface, category `View`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): sessions/database surface switch and ⌘⇧D`.

### Task 9: Sidebar — expandable data sources with their tabs

**Files:**
- Modify: `client/src/app/database/DatabasesSection.tsx`, `client/src/index.css` (`.argus-db-*`)
- Test: `client/src/app/database/DatabasesSection.test.tsx`

**Interfaces:**
- Produces (props added; existing ones kept):
```ts
connections: DbConnectionState[];
tabs: DbTab[];
activeTabId: string | null;           // highlighted only while the surface is Database
expanded: ReadonlySet<string>;
connectErrors: Readonly<Record<string, unknown>>;
onToggleExpand(ds: DataSourceView): void;   // expanding a disconnected source connects it (caller does it)
onOpenTab(tab: DbTab): void;
onCloseTab(tab: DbTab): void;
onNewConsole(ds: DataSourceView): void;
```

UI decisions: a row click now toggles expansion (chevron before the engine badge); Edit… stays in the context menu, which also gains New console and Disconnect (only when connected). The status dot is green (`--ok`) when the source is in `connections`, else the idle dot. Under an expanded source: one row per tab (lucide `Table2` for table, `SquareTerminal` for console; title), active tab highlighted; a close × that fades in on hover in reserved space; then a "New console" row with ＋. While connecting: a muted "Connecting…" row; on failure `InlineErrorState` (fallback title "Couldn’t connect") with Retry → `onToggleExpand` again.

- [ ] **Step 1: Write failing tests**: clicking a row calls `onToggleExpand`; an expanded source lists only its own tabs plus "New console"; clicking a tab row calls `onOpenTab`, its × calls `onCloseTab` (and not `onOpenTab`); the dot has `data-connected` only for connected sources; `connect failure shows retry` (error in `connectErrors` → Retry calls `onToggleExpand`); context menu has Edit…, Test Connection, New console, Delete, and Disconnect only when connected.
- [ ] **Step 2: Run** `npm test -w client -- DatabasesSection` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): data source rows expand to their tabs`.

### Task 10: Schema tree

**Files:**
- Create: `client/src/app/database/schemaTreeStore.ts` (pure, no React)
- Create: `client/src/app/database/SchemaTree.tsx`
- Test: `client/src/app/database/schemaTreeStore.test.ts`, `client/src/app/database/SchemaTree.test.tsx`

**Interfaces:**
- Consumes: the `api.listDbSchemas` / `listDbObjects` / `describeDbTable` signatures (Task 7), injected.
- Produces:
```ts
type TreeNodeKey = string; // 'schemas' | `s:${schema}` | `s:${schema}/${kind}` | `t:${schema}/${table}`
interface TreeLoad<T> { status: 'idle' | 'loading' | 'ready' | 'error'; data?: T; error?: unknown }
interface SchemaTreeState {
  expanded: ReadonlySet<TreeNodeKey>;
  schemas: TreeLoad<{ items: DbSchemaInfo[]; hasMore: boolean }>;
  objects: Readonly<Record<string, TreeLoad<{ items: DbObjectInfo[]; hasMore: boolean }>>>; // key `${schema}/${kind}`
  tables: Readonly<Record<string, TreeLoad<DbTableDetail>>>;                                // key `${schema}/${table}`
}
class SchemaTreeStore {
  constructor(fetchers: { schemas(offset: number): Promise<DbPage<DbSchemaInfo>>; objects(schema: string, kind: DbObjectKind, offset: number): Promise<DbPage<DbObjectInfo>>; table(schema: string, table: string): Promise<DbTableDetail> });
  getSnapshot(): SchemaTreeState; subscribe(fn: () => void): () => void;
  loadRoot(): Promise<void>;
  toggle(key: TreeNodeKey): void;              // expanding loads that node's data once
  loadMore(key: 'schemas' | `s:${string}/${DbObjectKind}`): Promise<void>; // appends the next page
  refresh(): Promise<void>;                    // drops all data, reloads root and every still-expanded node
}
<SchemaTree dataSource={DataSourceView} store={SchemaTreeStore} selected?: { schema: string; table?: string } onOpenTable(schema, table) onNewConsole() />
```
Tree shape: schema → **Tables** / **Views** folders → table → its columns (name, type in muted mono, key icon for PK, `NULL`-able shown by a muted `?`) then **Indexes (n)** and **Foreign keys (n)** folders, omitted when empty. System schemas render muted after the user ones. The header row has ↻ (tooltip "Refresh") and ＋ (tooltip "New console"). Double-click (or Enter) on a table or view calls `onOpenTable`. A schema equal to `dataSource.database` starts expanded. "Show more" rows read `Show 500 more`. Loading rows use `Skeleton`/muted "Loading…", errors `InlineErrorState` with Retry, empty folders a muted "None".

- [ ] **Step 1: Write failing tests** (fake fetchers): expanding a node fetches once and a second expand/collapse cycle doesn't refetch; `show more appends the next page` (offset 500, items appended, `hasMore` updated); a fetch error sets `status: 'error'` and `toggle` on a fresh expand retries; `refresh` refetches root and only the expanded nodes; a response arriving after `refresh` started for the old generation is dropped. Component: double-click on a table calls `onOpenTable('s', 't')`; the default database schema is expanded on mount; PK column shows the key icon (`aria-label="Primary key"`).
- [ ] **Step 2: Run** `npm test -w client -- schemaTree SchemaTree` → FAIL.
- [ ] **Step 3: Implement.** `useSyncExternalStore(store.subscribe, store.getSnapshot)`; rows are buttons with `role="treeitem"` inside `role="tree"`, `aria-expanded` on expandable rows.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): lazy schema tree`.

### Task 11: Database surface and app wiring

**Files:**
- Create: `client/src/app/database/DatabaseSurface.tsx`, `client/src/app/database/DbTabStrip.tsx`
- Modify: `client/src/app/database/useDatabasesUi.tsx` (owns `useDbWorkspace`, `useDbSurface`, expanded set, connect errors, one `SchemaTreeStore` per data source in a ref'd `Map` dropped on data source delete / update / `db:changed` disconnect; returns `{ section, overlays, surface, databaseView, switcher }`)
- Modify: `client/src/app/ArgusApp.tsx` (header, `<main>`, session-open paths, command context)
- Modify: `client/src/index.css`
- Test: `client/src/app/database/DatabaseSurface.test.tsx`, `client/src/app/database/useDatabasesUi.test.tsx`

**Interfaces:**
- Consumes: everything above. `useDatabasesUi(enabled: boolean, socket: Socket<ServerToClientEvents, ClientToServerEvents>)` returns `{ section: ReactNode; overlays: ReactNode; surface: ReturnType<typeof useDbSurface>; databaseView: ReactNode | null; switcher: ReactNode | null }`.
- `<DatabaseSurface tabs activeTab dataSource connection treeStore onSelectTab(tab) onCloseTab(tab) onOpenTable(schema, table) onNewConsole() />`

Layout (spec option A): a tab strip across the top (every open tab from all sources: icon, title, muted data source name; tabs of prod sources tinted red; × to close; horizontal scroll when crowded); under it a breadcrumb header `<data source> › <schema> › <table>` (console: `<data source> › Console N`), tinted red with the `PROD` tag for prod sources; then a resizable-free two-column body: the schema tree (fixed `--db-tree-w`, scrolls) and the tab body; a footer status row `user@host:port · MySQL <version> · TLS <verify|encrypt|off>` (version blank until connected). Tab body placeholder via `EmptyState`: table tab → title `Table data isn’t here yet`, body `Rows and editing arrive in a later Databases beta update.`; console tab → title `Consoles aren’t here yet`, body `Running SQL arrives in a later Databases beta update.`

App wiring:
- `switcher` (the `SurfaceSwitch`) renders in `headerLeading` right after `ViewControl`, only while the beta is on.
- Inside `<main>`: the existing Mosaic/Focus block is wrapped in a `div.argus-surface-sessions` that stays **mounted**; while the surface is Database it gets `visibility: hidden` + `inert`, and `DatabaseSurface` renders absolutely over it (`main` becomes `position: relative`). `DatabaseSurface` calls `useOverlaySuppression('all')`, so native terminal overlays hide while it is mounted and return on unmount.
- `openSessionGuarded`, `setActiveSessionGuarded` and `highlightSession` (notification click) call `surface.showSessions()` first.
- ⌘⇧D: a `case 'toggle-database'` in the global keydown switch (skip while typing in an input, like `toggle-inspector`); command context `databaseAvailable = enabled && tabs.length > 0`, `toggleDatabase = surface.toggle`.
- Opening a tab (sidebar "New console", tree double-click, `database:new-console`) awaits `openTab` then `showDatabase(tab.id)`. Expanding a sidebar source not in `connections` calls `connect`; its error goes to `connectErrors[id]`; the tree's first load does the same implicitly.
- Commands (category `Beta`, `source: 'database'`, registered only while on): `database:switch` "Switch to database tab…" (picker of open tabs, `when: tabs.length > 0`), `database:new-console` "New console…" (picker of data sources when more than one).

- [ ] **Step 1: Write failing tests**: `DatabaseSurface` — strip lists every tab, the active one `aria-selected`; prod tab and header carry `data-prod`; × calls `onCloseTab`; console tab shows the console placeholder copy; footer shows `MySQL 8.0.36` when connected. `useDatabasesUi` — closing the active tab moves to the next and the last one returns to Sessions; `database:new-console` with one source opens a console and switches to Database; while disabled `surface.surface === 'sessions'`, `switcher`/`databaseView` are null and no workspace fetch happens.
- [ ] **Step 2: Run** `npm test -w client -- database` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm run verify` → PASS (lint incl. `no-raw-style-scale`, `drift.test.ts`, `copy.test.ts`, `feedbackSurfaces.test.ts`, check:deps).
- [ ] **Step 5: Manual check** in `npm run dev` with the beta on and the VPN up: expand the Rebrandly test source in the sidebar → green dot; New console → Database surface with a `Console 1` tab and the tree; expand `rebrandly` → Tables (with "Show 500 more" if over 500) → a table → columns with PK key, indexes, FKs; double-click a table → a second tab; ⌘⇧D and the title-bar switch go back and forth and keep the Mosaic as it was (no terminal reflow); a notification click returns to Sessions; open a second window → same tabs listed; close all tabs → switch's Database segment disabled; edit the data source's host to a wrong one → next tree refresh fails with Retry.
- [ ] **Step 6: Commit** `feat(db): database surface with tab strip and schema tree`.
