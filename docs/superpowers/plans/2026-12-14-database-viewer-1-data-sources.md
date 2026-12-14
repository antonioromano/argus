# Database viewer — Plan 1: Data sources foundation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind a beta flag, the user can create, edit, delete and test MySQL data sources from a **Databases** section in the sidebar, with secrets stored in the macOS Keychain.

**Architecture:** A server-side `services/db/` module owns data source metadata (`datasources.json`, no secrets), secrets (Keychain via a small N-API addon that Electron main loads and hands to the server), and a MySQL driver used for "Test connection". REST routes under `/api/databases` refuse exposed requests and 404 while the beta flag is off. The client adds a sidebar section, a data source sheet and ⌘K commands.

**Tech Stack:** Express, node:test (+tsx), `mysql2`, N-API addon (Objective-C++, Security.framework) built with node-gyp, React + Vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md`

### Roadmap (one plan per phase; each ships working software behind `betaDatabase`)

1. **Data sources foundation** (this plan)
2. Database surface: `Sessions | Database N` switch, ⌘⇧D, tab strip, DB tabs under each sidebar connection, schema tree (introspection)
3. Consoles + read-only results grid (Monaco SQL, run / cancel / timeout, 500-row pages + load more, history, Tx modes, prod console-write confirm, read-only enforcement)
4. Grid CRUD (pending changes, Preview SQL, one-transaction Submit, PK detection, prod AlertSheet)
5. SSH bastion tunnel (`ssh2`, key file + Keychain passphrase, host-key trust, per-hop Test connection)
6. Agent access via Argus MCP (`db_list` / `db_describe` / `db_query` / `db_execute`, per-connection Off / Read only / Read and write, prod approval card)

Plans 2–6 are written when the previous one merges, against the code as it then is.

## Global Constraints

- Server runtime deps go in the **root** `package.json` (`mysql2`); `npm run check:deps` must pass.
- Server and `electron/` code may only `import type` from `@argus/shared`. `DEFAULT_CONFIG` is duplicated in `server/src/persistence/ConfigStore.ts` and pinned by `scripts/check-dep-sync.mjs`.
- No secret in `server/data/*.json`, logs, diagnostics, REST responses or socket payloads. The renderer only ever sees `hasPassword: boolean`.
- Every `/api/databases` route refuses requests where `isExposedRequest(req.headers, req.socket.remoteAddress)` is true (status **403**, body `{ error: 'Databases are only available on this Mac.' }`), checked before the beta gate.
- Beta flag: `betaDatabase` (AppConfig key, default `false`). Flag off → every route 404 and no client UI renders.
- Keychain service name: `Argus Database`; accounts `<id>:password` and `<id>:ssh-passphrase`. Never `/usr/bin/security`.
- Engines in v1: `mysql` only. Default port `3306`.
- Data source colors: `none` | `test` | `prod`.
- Client: `authFetch` / `api` only; failures through `toastError()`; loading/empty/error through `components/primitives/States.tsx`; layout primitives and the `argus/no-raw-style-scale` lint; copy per `docs/design/writing-guide.md` (noun "data source", sentence case, ellipsis only when an item opens more UI); delete is irreversible (Keychain items go too) → `AlertSheet`, no Undo toast; commands registered through `useRegisterCommands` (the `drift.test.ts` gate).
- `npm run verify` green before every commit that touches code.

## Review Focus

1. **Editing a data source without retyping the password** — an edit that leaves the password field empty must keep the stored Keychain secret; only a non-empty value replaces it, and an explicit "Clear password" removes it. (Task 5 test `update without password keeps the secret`.)
2. **Keychain unavailable** (dev:web, tests, addon failed to load) — creating a data source with a password must fail with a clear 503 "Keychain unavailable", never silently drop or store the password elsewhere. (Task 5 test `password rejected when keychain unavailable`.)
3. **Test connection against an unreachable host** — must return within the connect timeout (10 s) with a step-level failure naming the step (`connect`), not hang the request or crash the server process. (Task 6 test `unreachable host fails the connect step within timeout`.)
4. **Corrupt `datasources.json`** — load must back the file up to `.bak` and start empty rather than throw on startup. (Task 4 test `corrupt file is backed up and loads empty`.)
5. **Exposed request with the flag on** — a request with an `x-forwarded-for` header must get 403 on every route, including `test`. (Task 7 test `every route refuses exposed requests`.)

---

### Task 1: `betaDatabase` flag

**Files:**
- Modify: `shared/src/types.ts` (AppConfig field after `betaSessionChains`, `BetaFlag` union, `DEFAULT_CONFIG`)
- Modify: `server/src/persistence/ConfigStore.ts` (server `DEFAULT_CONFIG`)
- Modify: `server/src/routes/config.ts` (destructure + allowlist, same shape as `betaSessionChains`)
- Modify: `server/src/services/AppDiagnostics.ts` (`betaDatabase: 'include'`)
- Modify: `client/src/utils/betaFlags.ts` (`BETA_FEATURES` entry)
- Create: `site/beta/database.md`
- Test: `server/src/routes/config.test.ts`, `client/src/utils/betaFlags.test.ts`

**Interfaces:**
- Produces: `BetaFlag` member `'betaDatabase'`; `AppConfig.betaDatabase?: boolean`.

- [ ] **Step 1: Write failing tests** — in `config.test.ts`: `PUT /api/config { betaDatabase: true }` → GET returns `betaDatabase === true`; a non-boolean leaves it unchanged. In `betaFlags.test.ts`: `BETA_FEATURES.some(f => f.flag === 'betaDatabase' && f.docsSlug === 'database')`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern=betaDatabase` and `npm test -w client -- betaFlags` → FAIL.
- [ ] **Step 3: Implement.** BETA_FEATURES entry: `ref: 'F14'`, `label: 'Databases'`, `description: 'Browse and edit MySQL databases next to your sessions, with passwords kept in the Keychain.'`, `how: 'Sidebar → Databases → ＋'`, `caveats: [{ text: 'MySQL only' }, { text: 'This Mac only, not over the tunnel' }]`, `docsSlug: 'database'`. `site/beta/database.md` follows the front matter of `site/beta/session-chains.md`.
- [ ] **Step 4: Run** the two tests and `npm run check:deps` → PASS (DEFAULT_CONFIG pair in sync, docs link resolves).
- [ ] **Step 5: Commit** `feat(db): betaDatabase flag`.

### Task 2: Shared data source types

**Files:**
- Modify: `shared/src/types.ts` (new section "Databases")

**Interfaces:**
- Produces (exact):
```ts
export type DbEngine = 'mysql';
export type DataSourceColor = 'none' | 'test' | 'prod';
export interface DataSourceSsh { host: string; port: number; user: string; keyPath: string; hostKeyFingerprint?: string }
export interface DataSource {
  id: string; name: string; engine: DbEngine;
  host: string; port: number; user: string; database?: string;
  color: DataSourceColor; readOnly: boolean;
  ssh?: DataSourceSsh;
  options?: { tls?: boolean; connectTimeoutMs?: number };
}
/** What the renderer sees: never a secret. */
export interface DataSourceView extends DataSource { hasPassword: boolean; hasSshPassphrase: boolean }
/** Create/update body. `password`: undefined = unchanged, '' = clear, other = set. */
export interface DataSourceInput extends Omit<DataSource, 'id'> { password?: string; sshPassphrase?: string }
export type TestConnectionStepId = 'ssh' | 'connect' | 'login' | 'query';
export interface TestConnectionStep { id: TestConnectionStepId; ok: boolean; ms: number; error?: string }
export interface TestConnectionResult { ok: boolean; steps: TestConnectionStep[]; serverVersion?: string }
export interface DataSourceListResponse { dataSources: DataSourceView[] }
```
- Types only; no test step (compiled by every later task). Commit together with Task 4.

### Task 3: Keychain native addon

**Files:**
- Create: `native/vault/binding.gyp` (target `argus_vault`, source `src/vault.mm`, links `Security.framework`, `MACOSX_DEPLOYMENT_TARGET 13.0`, ARC on, `NAPI_DISABLE_CPP_EXCEPTIONS`)
- Create: `native/vault/src/vault.mm`
- Modify: `scripts/build-native.mjs` (also `node-gyp rebuild --arch=<a>` in `native/vault`, stage to `electron/resources/native-vault/<arch>/argus_vault.node`; honors `--arch=`)
- Modify: `electron-builder.config.cjs` (extraResources `electron/resources/native-vault` → `native-vault`)
- Modify: `electron/src/main.ts` (`resolveKeychainAddonPath()` mirroring `resolveNativeTerminalAddonPath()` lines 272–283; load with `nativeRequire`, on failure warn and pass nothing; call `server.setSecretBackend(addon)` before `startServer()`)
- Test: `native/vault/test/vault.manual.test.mjs` (opt-in, runs only when `ARGUS_TEST_KEYCHAIN=1`)

**Interfaces:**
- Produces: addon exports, all synchronous, strings in/out:
  `get(service: string, account: string): string | null`, `set(service: string, account: string, value: string): void`, `remove(service: string, account: string): boolean` (false when absent). Errors throw with the `OSStatus` in the message.
- Server-side type for it (used in Task 4): `interface KeychainAddon { get(s: string, a: string): string | null; set(s: string, a: string, v: string): void; remove(s: string, a: string): boolean }`.

- [ ] **Step 1: Write the opt-in test**: set → get returns value; set again overwrites; remove → true then get → null; remove again → false. Uses service `Argus Database Test`.
- [ ] **Step 2: Run** `npm run build:native -- --arch=$(node -p process.arch) && ARGUS_TEST_KEYCHAIN=1 node --test native/vault/test/vault.manual.test.mjs` → FAIL (addon missing).
- [ ] **Step 3: Implement** with `kSecClassGenericPassword`, `kSecAttrService`, `kSecAttrAccount`: `set` = `SecItemUpdate`, falling back to `SecItemAdd` on `errSecItemNotFound`; `get` = `SecItemCopyMatching` with `kSecReturnData`; `remove` = `SecItemDelete`. No custom ACL: the item's default ACL trusts the creating app (Argus), which is the point.
- [ ] **Step 4: Run** the opt-in test → PASS; `npm run build:electron` → compiles.
- [ ] **Step 5: Commit** `feat(db): Keychain addon`.

### Task 4: Secret store and `DataSourceStore`

**Files:**
- Create: `server/src/services/db/secrets.ts`
- Create: `server/src/persistence/DataSourceStore.ts`
- Modify: `server/src/index.ts` (export `setSecretBackend(addon: KeychainAddon): void`, module-level like `setMcpLaunchHook` at line 331)
- Test: `server/src/services/db/secrets.test.ts`, `server/src/persistence/DataSourceStore.test.ts`

**Interfaces:**
- Consumes: `KeychainAddon` (Task 3), `DataSource` (Task 2).
- Produces:
  - `interface SecretStore { readonly available: boolean; get(account: string): string | null; set(account: string, value: string): void; remove(account: string): void }`
  - `class KeychainSecretStore implements SecretStore` (ctor `(addon: KeychainAddon, service = 'Argus Database')`)
  - `class UnavailableSecretStore implements SecretStore` (`available = false`; `get` → null; `set` throws `SecretStoreUnavailableError`; `remove` no-op)
  - `class MemorySecretStore implements SecretStore` (tests only)
  - `class DataSourceStore { constructor(filePath: string); load(): Promise<DataSource[]>; save(list: DataSource[]): Promise<void> }` — same shape as `LauncherStore` (validation filter, `.bak` on `SyntaxError`, `atomicWrite`).

- [ ] **Step 1: Write failing tests**: `KeychainSecretStore` passes service + account through to a fake addon; `UnavailableSecretStore.set` throws `SecretStoreUnavailableError`; `DataSourceStore` round-trips; drops entries failing validation (bad id, port outside 1–65535, unknown engine/color); `corrupt file is backed up and loads empty`; `save` output contains no key named `password` or `sshPassphrase` even if an object carrying them is passed (store strips to `DataSource` fields).
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern="SecretStore|DataSourceStore"` → FAIL.
- [ ] **Step 3: Implement.** Validation: `id` matches `/^[A-Za-z0-9-]{1,64}$/`, `name` 1–80 chars, `host` non-empty, `port` integer 1–65535, `engine === 'mysql'`, `color` in the union, `readOnly` boolean, `ssh` absent or all fields typed.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): data source store and secret store` (with Task 2 types).

### Task 5: `DataSourceService`

**Files:**
- Create: `server/src/services/db/DataSourceService.ts`
- Test: `server/src/services/db/DataSourceService.test.ts`

**Interfaces:**
- Consumes: `DataSourceStore`, `SecretStore`, shared types.
- Produces:
```ts
type DataSourceResult = { ok: true; dataSource: DataSourceView } | { ok: false; status: 400 | 404 | 503; error: string };
class DataSourceService {
  constructor(deps: { store: DataSourceStore; secrets: () => SecretStore; newId?: () => string });
  ready(): Promise<void>;
  list(): DataSourceView[];
  get(id: string): DataSourceView | undefined;
  create(input: DataSourceInput): Promise<DataSourceResult>;
  update(id: string, input: DataSourceInput): Promise<DataSourceResult>; // 404 when id unknown
  remove(id: string): Promise<boolean>;
  /** Server-internal only: never routed. */
  resolveSecrets(id: string): { password: string | null; sshPassphrase: string | null };
}
```
`secrets` is a getter so `setSecretBackend` after construction takes effect.

- [ ] **Step 1: Write failing tests**: create with password → `hasPassword: true`, secret stored at `<id>:password`, `list()` JSON has no `password`; `update without password keeps the secret`; update with `password: ''` clears it (`hasPassword: false`, `remove` called); `password rejected when keychain unavailable` → `{ ok: false, status: 503, error: 'Keychain unavailable: passwords can’t be saved.' }` and nothing persisted; create without password works with an unavailable store; `remove` deletes both Keychain accounts; invalid input → 400 with the validation message.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Persist metadata first only after the secret write succeeds (secret write failure → nothing saved). Ids: `crypto.randomUUID()`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): data source service`.

### Task 6: MySQL driver and Test connection

**Files:**
- Modify: root `package.json` (`"mysql2": "^3"` in `dependencies`), then `npm install --include=dev`
- Create: `server/src/services/db/drivers/types.ts`, `server/src/services/db/drivers/mysql.ts`
- Create: `server/src/services/db/testConnection.ts`
- Test: `server/src/services/db/testConnection.test.ts`, `server/src/services/db/drivers/mysql.integration.test.ts` (skipped unless `ARGUS_TEST_MYSQL_URL` is set; CI has no Docker on macos-15)

**Interfaces:**
- Produces:
  - `interface DbDriver { connect(opts: DbConnectOptions): Promise<DbConnection> }`, `interface DbConnection { query(sql: string): Promise<unknown>; serverVersion(): string; close(): Promise<void> }`, `interface DbConnectOptions { host: string; port: number; user: string; password: string | null; database?: string; tls?: boolean; connectTimeoutMs: number }` — Plan 3 extends `DbConnection`.
  - `testConnection(ds: DataSource, secrets: { password: string | null }, driver: DbDriver): Promise<TestConnectionResult>`
- Steps reported in v1: `connect` (TCP + handshake), `login` (auth accepted), `query` (`SELECT 1`). `ssh` is added in Plan 5. Default `connectTimeoutMs`: **10000**.

- [ ] **Step 1: Write failing tests** with a fake driver: success → three ok steps + `serverVersion`; auth error (`ER_ACCESS_DENIED_ERROR`) → `connect` ok, `login` failed with the driver's message, `query` absent, `ok: false`; `unreachable host fails the connect step within timeout` (real mysql2 against `10.255.255.1`, `connectTimeoutMs: 1000`, asserts it settles under 3 s with step `connect` failed); the connection is always closed. Integration test (opt-in): real login + `SELECT 1`.
- [ ] **Step 2: Run** `npm test -w server -- --test-name-pattern=testConnection` → FAIL.
- [ ] **Step 3: Implement** `mysql.ts` with `mysql2/promise` `createConnection`; map `ECONNREFUSED`/`ETIMEDOUT`/`ENOTFOUND` to `connect`, `ER_ACCESS_DENIED_ERROR`/`ER_DBACCESS_DENIED_ERROR` to `login`. Error text never contains the password.
- [ ] **Step 4: Run** → PASS; `npm run check:deps` → PASS.
- [ ] **Step 5: Commit** `feat(db): mysql driver and test connection`.

### Task 7: `/api/databases` routes

**Files:**
- Create: `server/src/routes/databases.ts`
- Modify: `server/src/index.ts` (construct `DataSourceService` with `new DataSourceStore(join(dataDir, 'datasources.json'))`; mount `app.use('/api/databases', createDatabaseRoutes({ isEnabled: () => isBetaEnabled(currentConfig, 'betaDatabase'), service, testConnection: (ds, s) => testConnection(ds, s, mysqlDriver) }))` beside the chains routes)
- Test: `server/src/routes/databases.test.ts`

**Interfaces:**
- Routes: `GET /` → `DataSourceListResponse`; `POST /` (body `DataSourceInput`) → 201 `DataSourceView`; `PUT /:id` → 200 `DataSourceView`; `DELETE /:id` → 204; `POST /:id/test` → `TestConnectionResult`; `POST /test` (body `DataSourceInput`, unsaved form; password from body, or from the Keychain when the body carries `id` of an existing source and no password) → `TestConnectionResult`.
- Order of gates: exposure (403) → beta flag (404) → handler.

- [ ] **Step 1: Write failing tests** (express on `127.0.0.1:0`, as in `agentSignals.test.ts`): flag off → 404 on every route; `every route refuses exposed requests` (sends `x-forwarded-for: 1.2.3.4`, flag on, expects 403 with the exact error body for all six); CRUD happy path; no response body ever contains the string of a password used in the test; `POST /test` on unsaved input passes the body password to `testConnection`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** with `asyncHandler`; id param checked against `/^[A-Za-z0-9-]{1,64}$/` before lookup.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): database routes`.

### Task 7b: TLS by default

Spec section "TLS" (added after the plan was written; the user asked for it).

**Files:**
- Modify: `shared/src/types.ts` (`export type TlsMode = 'verify' | 'encrypt' | 'off'`; `options.tls?: TlsMode`. Types only: the server can't import values from shared, so the default rule lives in `server/src/services/db/tls.ts` and the client keeps its own copy)
- Modify: `server/src/persistence/DataSourceStore.ts` (accept `'verify' | 'encrypt' | 'off'`; migrate legacy booleans on load: `true` → `'verify'`, `false` → `'off'`)
- Create: `server/src/services/db/tls.ts`
- Modify: `server/src/services/db/drivers/mysql.ts`, `server/src/services/db/testConnection.ts`
- Test: `server/src/services/db/tls.test.ts`, existing store and testConnection tests

**Interfaces:**
- Produces: `effectiveTlsMode(ds: Pick<DataSource, 'host' | 'options'>): TlsMode` (missing → `'off'` for loopback hosts `localhost` / `127.0.0.1` / `::1`, else `'verify'`); `isLoopbackHost(host: string): boolean`; `mysqlSslOptions(mode: TlsMode, host: string): object | undefined` (`'verify'` → `{ rejectUnauthorized: true }`, or the string `'Amazon RDS'` profile when host ends with `.rds.amazonaws.com`; `'encrypt'` → `{ rejectUnauthorized: false }`; `'off'` → `undefined`).
- `DbConnectOptions.tls` becomes `TlsMode`. The client (Task 9) duplicates the small loopback rule for its form default; it may import `TlsMode` as a type.

- [ ] **Step 1: Write failing tests**: `effectiveTlsMode` defaults (remote → verify, `localhost` → off, explicit wins); `mysqlSslOptions` for an RDS host returns the `Amazon RDS` profile; store loads `{ tls: true }` as `'verify'` and `{ tls: false }` as `'off'`; the driver never registers `mysql_clear_password`; with mode `'off'` and a non-loopback host the driver's connect options disable RSA public-key retrieval (mysql2 `authPlugins` / `allowPublicKeyRetrieval`-equivalent) and a server requesting it fails the `login` step with `This server wants the password sent without TLS. Turn TLS on for this data source.`
- [ ] **Step 2: Run** `cd server && node --import tsx --test src/services/db/tls.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Verify mysql2's actual option names for public-key retrieval and the RDS profile in `node_modules/mysql2` before relying on them; if mysql2 cannot refuse public-key retrieval per connection, implement it via a custom `authPlugins.caching_sha2_password` that throws for the full-auth step when TLS is off and the host isn't loopback, and say so in the report.
- [ ] **Step 4: Run** the new and existing db tests → PASS; `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat(db): TLS on by default`.

### Task 8: Client API and `useDataSources`

**Files:**
- Modify: `client/src/services/api.ts` (beside `listChains`)
- Create: `client/src/hooks/useDataSources.ts`
- Test: `client/src/hooks/useDataSources.test.ts`

**Interfaces:**
- Produces: `api.listDataSources(): Promise<DataSourceView[]>`, `api.createDataSource(i: DataSourceInput)`, `api.updateDataSource(id: string, i: DataSourceInput)`, `api.deleteDataSource(id: string): Promise<void>`, `api.testDataSource(id: string)`, `api.testDataSourceInput(i: DataSourceInput & { id?: string })`.
- `useDataSources(enabled: boolean): { dataSources: DataSourceView[]; loading: boolean; error: unknown; reload(): Promise<void>; create; update; remove }` — no fetch while `enabled` is false.

- [ ] **Step 1: Write failing tests**: disabled → no fetch, empty list; enabled → loads; `create` appends; `remove` drops it; a failed load exposes `error`.
- [ ] **Step 2: Run** `npm test -w client -- useDataSources` → FAIL.
- [ ] **Step 3: Implement** through `requireOk` as the chain methods do.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(db): client api for data sources`.

### Task 9: Sidebar section, data source sheet, commands

**Files:**
- Create: `client/src/app/database/DatabasesSection.tsx` (sidebar list)
- Create: `client/src/app/database/DataSourceSheet.tsx` (new/edit form + Test connection)
- Create: `client/src/app/database/dataSourceForm.ts` (pure form ↔ `DataSourceInput` mapping + validation)
- Modify: `client/src/app/ui/Sidebar.tsx` (new optional `databases?: ReactNode` slot rendered after the session tree, before the checklist)
- Modify: `client/src/app/ArgusApp.tsx` (render the slot and sheet only when `isBetaEnabled(config, 'betaDatabase')`; register commands)
- Test: `client/src/app/database/dataSourceForm.test.ts`, `client/src/app/database/DatabasesSection.test.tsx`, `client/src/app/database/DataSourceSheet.test.tsx`

**Interfaces:**
- Consumes: `useDataSources` (Task 8).
- Produces: `<DatabasesSection dataSources onNew() onEdit(ds) onDelete(ds) />`, `<DataSourceSheet initial?: DataSourceView onClose() onSaved(ds) />`, `toInput(form): DataSourceInput`, `validateForm(form): Record<string, string>`.
- Commands (category as chains use): `database:new` "New data source…", `database:edit` "Edit data source…" (opens a picker of data sources). Both only registered while the flag is on.

UI decisions (spec + preview the user approved):
- Section header: eyebrow `Databases` with a ＋ icon button (tooltip "New data source"). Rows: engine badge `My`, name, a red inset stripe + `PROD` tag when `color === 'prod'`, a status dot reserved for "connected" (always the idle dot in this plan; live connections arrive in Plan 2). Empty state: one muted line "No data sources yet" + "New data source…" link button. Row context menu: Edit…, Test connection, Delete….
- Hover changes background only (no reflow; reserve space for the hover ＋).
- Sheet fields (General): Name, Host, Port (default 3306), User, Password (placeholder "Saved in Keychain" when `hasPassword`, plus a "Clear password" link), Database (optional), TLS (Segmented: Verify / Encrypt only / Off; default from the host — Off for localhost/127.0.0.1/::1, else Verify; Encrypt only and Off-for-a-remote-host show an inline warning), Color (Segmented: None / Test / Prod), Read only (Switch). SSH fields are **not** in this plan.
- Test connection button shows each step with ✓ / ✕ and its ms; failure shows the step's error inline (`InlineErrorState`), not a toast.
- Save errors → `toastError()`; 503 Keychain error shown inline under Password.
- Delete → `AlertSheet`: title "Delete “<name>”?", body "Its saved password is removed from the Keychain too. This can’t be undone.", destructive button "Delete".

- [ ] **Step 1: Write failing tests**: `dataSourceForm` — empty password on edit → `password` undefined; "Clear password" → `''`; port non-numeric / out of range → error; name required. `DatabasesSection` — renders rows, PROD tag only for prod, empty state, ＋ calls `onNew`. `DataSourceSheet` — Test connection renders three step rows from a mocked `api.testDataSourceInput`; Save calls `create` with the mapped input; a 503 shows the Keychain message under Password.
- [ ] **Step 2: Run** `npm test -w client -- database` → FAIL.
- [ ] **Step 3: Implement** with `Sheet`, `Field`, `Segmented`, `Switch`, `Button`, `AlertSheet`, layout primitives.
- [ ] **Step 4: Run** `npm run verify` → PASS (lint, `drift.test.ts`, `copy.test.ts`, `catalog.sync`, check:deps).
- [ ] **Step 5: Manual check** in `npm run dev`: turn on Settings → Beta → Databases; add a data source pointing at the Rebrandly test DB over VPN; Test connection shows three ✓; quit and relaunch: data source still there, password still works, `server/data/datasources.json` (dev data dir) contains no password; Keychain Access shows an `Argus Database` item.
- [ ] **Step 6: Commit** `feat(db): databases sidebar section and data source sheet`.
