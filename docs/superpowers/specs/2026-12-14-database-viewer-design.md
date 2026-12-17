# Database viewer — design

Date: 2026-12-14 · Status: draft for approval

## Intent

A general-purpose database client inside Argus with a DataGrip look and feel. The user
wants to browse a database, run queries and edit data (full CRUD) from the same window where
their Claude sessions run, instead of switching to a separate client or a shell script
(`query.sh`). The first real target is the Rebrandly MySQL/Aurora estate (test read-write,
prod reader), reached either directly over VPN or through an SSH bastion with a dedicated
key pair.

## Goals

- DataGrip-style workspace: data source tree, query consoles in tabs, results grid.
- Full CRUD on table data from the grid, with pending changes submitted as one transaction.
- Run arbitrary SQL from a Monaco console with schema-aware completion.
- Connections direct or through an SSH tunnel authenticated by a private key file.
- Secrets (DB passwords, key passphrases) stored in the macOS Keychain, never in Argus's
  JSON files, never sent to the renderer.
- Clear prod safety: colored data sources, read-only flag, confirm before any write (grid
  Submit or console statement) to a prod-colored source.
- Claude sessions can use a connection through the Argus MCP server, with per-connection
  control over whether agents may read, write, or nothing.

## Non-goals (v1)

- Engines other than MySQL/MariaDB/Aurora-MySQL. A driver interface exists so Postgres and
  SQLite can follow, but they are not built.
- Schema editing UI (DataGrip's "Modify table" dialog). DDL goes through the console as SQL.
- Per-project data sources, `.env`/`docker-compose` detection.
- AWS SSM port forwarding, RDS IAM auth tokens, ssh-agent forwarding chains / multi-hop.
- Access from `/mobile` or over the ngrok tunnel.
- Linking specific connections to specific sessions (agent access is per connection, for all
  sessions).
- Connections surviving app quit.

## Anti-goals (would be a failure even if it works)

- Any DB route or socket event reachable from an exposed (ngrok/proxied) request.
- A secret written to `server/data/*.json`, logs, diagnostics, or sent over the socket.
- A grid edit that updates or deletes more rows than the user saw (no PK → no edit).
- A large result set that beachballs the app: the server runs inside Electron's main process
  (`electron/src/main.ts:821`), so blocking it freezes every window.
- Silent writes to a read-only source, or an agent write that bypasses its connection's
  Agent access level.
- Agent read-only enforced only by trusting the agent (must be enforced server-side).

## Constraints from the codebase

- **Packaging:** server runtime deps (`mysql2`, `ssh2`, the Keychain addon) go in the **root**
  `package.json`; `npm run check:deps` enforces it. Server code may only `import type` from
  `@argus/shared`.
- **Exposure:** every DB REST route and socket event is gated by `isExposedRequest`
  (`server/src/middleware/exposure.ts`) and refuses exposed requests, regardless of auth state.
- **Keychain:** Argus runs with `use-mock-keychain`, so Electron `safeStorage` is not the real
  Keychain. Secrets go through a small native module (N-API, `node-addon-api` already set up
  for the native terminal) calling Security.framework. Because the server runs in the Argus
  process, Keychain ACLs trust Argus itself; the self-signed cert (since 2026-11-30) keeps
  "Always allow" across updates. Do not use `/usr/bin/security`: items it creates are readable
  by any process that runs `security`. Known limitation: the presence check never reads a
  secret, but a **locked** login keychain may still show the macOS unlock dialog — the legacy
  file keychain ignores `kSecUseAuthenticationUIFail`, and the Data Protection keychain needs
  entitlements the self-signed build lacks.
- **Client conventions:** `authFetch` only; errors via `toastError()`/`describeError()`;
  loading/empty/error via `States.tsx`; layout primitives and the `no-raw-style-scale` lint;
  copy per `docs/design/writing-guide.md`; commands registered in the ⌘K registry (the
  `drift.test.ts` gate); feedback surfaces per `docs/design/feedback-surfaces.md` (DB writes
  are irreversible → `AlertSheet`, never an Undo toast, never `window.confirm`).
- Monaco and `syntax/` (Shiki) already exist; SQL needs a grammar in `highlighter.ts`
  `LOADERS` + `MONACO_GRAMMARS` if not present.

## Approaches considered

1. **Server-side service (chosen).** Drivers and tunnels in `server/`, REST for metadata and
   CRUD, a socket room per console for query execution and paged results. Matches every other
   feature (git, fs, symbols), testable with node:test against a real MySQL, connections survive
   a renderer reload. Cost: lives in the exposable process, so the exposure gate must be on every
   route/event (enforced by a policy test).
2. **Electron main + IPC.** Unreachable over HTTP by construction, but the server already runs
   in the main process, so it buys no isolation in practice, has weaker tests, and goes against
   the app's architecture.
3. **argusd (Go).** Connections survive quit; not needed for a DB client and costs a new
   protocol plus Go drivers.

User picked 1, with the native Keychain module.

## Decided design

### Data sources (global)

- One global list, shown identically in every window and session. Stored in
  `server/data/datasources.json` via a new atomic-write `DataSourceStore` (same pattern as the
  other stores). No secrets in it.
- Fields: `id`, `name`, `engine` (`mysql`), `host`, `port`, `user`, `database?`,
  `color` (`none` | `test` green | `prod` red), `readOnly`, `ssh?` { `host`, `port`, `user`,
  `keyPath`, `hostKeyFingerprint?` }, `options?` (TLS mode, connect timeout; see TLS below).
- Secrets in Keychain, service `Argus Database`, account `<id>:password` and
  `<id>:ssh-passphrase`. Deleting a data source deletes its Keychain items.
- The renderer sees `hasPassword: boolean`, never the value. Editing a password sends the new
  value once on save; an empty field means "unchanged".

### Opening it: the sidebar

- A **Databases** section in the left sidebar (`client/src/app/ui/Sidebar.tsx`), below the
  session tree, with ＋ for a new data source. Same list in every window.
- Each data source is a row that expands like a group: engine badge, name, connected dot,
  prod-colored ones get a red stripe and PROD tag. Expanding a disconnected source connects it.
- Under each data source: its **open tabs** — table views and consoles — plus "＋ New console".
  A tab with pending grid edits shows a dot.
- Clicking a DB tab makes it the **main area** (the user picked option A over "DB tab as a
  Mosaic tile"): breadcrumb header (tinted red for prod), the schema tree on the page's left,
  console + results grid on the right, status bar with the tunnel hop. Clicking a session
  returns the main area to Mosaic/Focus as before. The Focus workbench is not used — it is
  per-session and data sources are global.
- Open tabs and console text are global (server-side), not per window. A tab is shown in one
  window at a time; selecting it in a second window moves it there (builder may simplify to
  "last window wins" display, as long as state isn't duplicated).
### Switching between Sessions and Database

- The main area has two **surfaces**: **Sessions** (Mosaic / Focus, unchanged) and
  **Database** (the active DB tab). Each remembers its position (last focused session, last
  DB tab); switching restores it.
- **Title-bar switch** (user picked it over sidebar-header switching and a DataGrip-style
  activity bar): a `Sessions | Database N` segmented control next to the existing View control
  (`client/src/app/ui/ViewControl.tsx`); N = open DB tabs. Database is disabled (with a tip)
  when no DB tab is open.
- Clicking a session row in the sidebar → Sessions on that session; clicking a DB tab row →
  Database on that tab.
- **⌘⇧D** toggles surfaces (builder checks it doesn't collide with an existing binding in
  `menuShortcuts.ts`; if it does, pick a free one and say so). ⌘K `Database: Switch to…` lists
  open DB tabs. The ⌘⇧D native menu item lands when the beta graduates; until then ⌘⇧D is a
  renderer shortcut (it does nothing while a native terminal tile has key focus — use the
  switch or ⌘K).
- The Database surface has a **tab strip** across the top with every open DB tab from all
  connections (icon, name, connection; prod tabs red), closeable, like DataGrip's editor tabs.
- While on Database, sessions keep running: sidebar dots stay live and waiting/done
  notifications still fire; clicking a session row or notification returns to Sessions on it.
- Surface choice is per window.

- ⌘K commands: `Database: New data source…`, `Database: New console…`, `Database: Open tab…`,
  plus a native menu item (via `menuModel.ts` so it reaches the palette).
- **New data source** dialog, two sections. *General*: name, host, port, user, password,
  database, color, read-only. *SSH*: use tunnel, bastion host/port/user, private key file
  (picker; path stored), passphrase. **Test connection** reports each hop separately:
  SSH reachable → key accepted → DB login → `SELECT 1`.

### SSH tunnel

- In-process with `ssh2`, local forward on `127.0.0.1:<ephemeral>`; driver connects there.
- Key: the file at `keyPath` (ed25519/RSA/ECDSA), passphrase from Keychain if set.
- Host key: first connect shows the fingerprint for the user to trust; stored on the data
  source; later mismatch refuses the connection with a clear error.
- Keepalive; one automatic reconnect on drop, then surface the error.
- The status bar of the DB panel shows the hop (`SSH bastion → 127.0.0.1:port`) and engine
  version.

### TLS (added 2026-12-14 at the user's request)

- **On by default** for every data source whose DB host is not loopback (`localhost`,
  `127.0.0.1`, `::1`). The dialog shows a **TLS** setting: **Verify** (default) / **Encrypt
  only** (TLS without certificate checks, for self-signed dev servers; shown with a warning) /
  **Off** (only offered freely for loopback hosts; choosing it for a remote host shows an
  inline warning).
- **Verify** checks the certificate chain and host name (`rejectUnauthorized: true`). Hosts
  ending in `.rds.amazonaws.com` use mysql2's built-in `Amazon RDS` CA profile, since Node's
  default trust store doesn't include the RDS CA; other hosts use the system/Node trust store.
- Through an SSH tunnel the driver connects to `127.0.0.1:<forward>` but TLS still verifies
  against the **real** DB host name (`servername`), so a tunnel never silently downgrades
  checks.
- **No cleartext password paths without TLS:** never register mysql2's `mysql_clear_password`
  plugin, and when TLS is Off do not allow the `caching_sha2_password` full-auth step to fetch
  the server's RSA public key — except for loopback hosts (local dev MySQL). A remote server
  asking for either over a non-TLS connection fails the `login` step with a clear message
  ("This server wants the password sent without TLS. Turn TLS on for this data source.").
- Data model: `options.tls` becomes `'verify' | 'encrypt' | 'off'`; a missing value means the
  default above (computed from the host), so existing `datasources.json` entries keep working
  (`true` → `'verify'`, `false` → `'off'`).

### Explorer tree

- Data source → schema → tables / views → columns (name, type, PK marker), indexes, foreign
  keys. Each level loads lazily from `information_schema` when expanded. ↻ re-introspects and
  refreshes the console completion cache.
- Prod-colored sources get a red stripe; a connected source shows a green dot.
- Double-click a table opens its data grid tab with a filter box (`WHERE …`) and ORDER BY by
  clicking column headers.

### Query consoles

- Many consoles per data source, each a tab, tab tinted by the data source color. Console text
  persists across restarts.
- Monaco with SQL highlighting and completion from the cached schema (tables, columns,
  keywords).
- ⌘↵ runs the statement under the cursor or the selection; a multi-statement script yields one
  result tab per statement.
- SELECTs without a LIMIT fetch **500 rows** and the grid offers "load more", which re-runs
  the statement for the next page (LIMIT/OFFSET, like DataGrip). No paused server-side stream:
  MySQL drops it after `net_write_timeout` and it blocks the connection. Running a new statement
  discards the previous result's paging state.
- **Large-result protection** (added 2026-12-14 at the user's request; applies to every query
  path — console, table tab, load more, and agent `db_query`):
  1. **Stream, never buffer.** The driver reads rows one at a time (mysql2 streaming) and stops
     at page size + 1 (501; the extra row only says "more exist"), then cancels the rest
     (`KILL QUERY` on a side connection) instead of draining it. A `SELECT *` on a 10M-row table
     never holds more than one page in memory. The user's SQL is never rewritten to add a LIMIT
     (rewriting breaks on some statements).
  2. **Server-side execution cap.** Every console / agent connection runs
     `SET SESSION max_execution_time = <console timeout in ms>` (default 60000), so MySQL itself
     stops a runaway SELECT even if Argus loses track of it — important on the shared prod reader.
  3. **Cell size cap.** TEXT / BLOB / JSON values longer than **64 KB** are truncated in the page
     sent to the client and marked truncated; the cell viewer's "Show full value" fetches the
     whole value on demand by primary key (read-only tables without a PK: not fetchable, say so).
  4. **Payload cap.** Each chunk emitted to the client is bounded by rows **and** bytes (at most
     **1 MB** per emit); a page larger than that goes out in several chunks. Agent results keep
     their own 200-row cap and truncate values the same way.
- ⎋ cancels: server issues `KILL QUERY <thread id>` on a side connection. Per-console timeout,
  default 60 s.
- Transaction mode per console: **Auto** (default) or **Manual** with Commit / Rollback buttons.
  Manual mode pins one server-side connection to the console. While a transaction is open, idle
  close is suspended; closing the console, the window or the app asks Commit / Rollback; a
  renderer reload keeps the transaction (the connection lives on the server).
- Console writes on a prod-colored source: the server classifies each statement and asks for
  confirmation (`AlertSheet` with statement + target) before running a non-read statement.
- History per data source, searchable, re-runnable.

### Results grid and CRUD

- Columns sortable client-side for the loaded page; cell viewer for long text and JSON; NULL
  shown distinctly; copy and export as below.
- **Copy** (added 2026-12-14 at the user's request, DataGrip-style): ⌘C on a selection of
  cells, rows or columns uses the **copy format** chosen in the grid toolbar (like DataGrip's
  extractor menu): **TSV** (default; pastes cleanly into Sheets/Excel), CSV, JSON, Markdown
  table, SQL `INSERT`, SQL `UPDATE` (by primary key; offered only when the PK is in the result),
  "One row per line" (values only). "Copy with headers" toggle. Column header context menu →
  **Copy column name(s)**. Copies the selected loaded rows; cells truncated at 64 KB are fetched
  in full first (a short wait is shown if needed).
- **Export to file** (Export… in the toolbar or context menu): formats CSV, TSV, JSON (array or
  JSON lines), SQL INSERT, Markdown, XLSX; options for delimiter, quote character, headers,
  NULL as empty or `NULL`, date format. **Scope**: selection, loaded rows, or **whole result**.
  Whole result re-runs the statement and **streams rows straight to the file on the server**
  (never through memory or the renderer), with progress and Cancel. Destination via the native
  macOS save dialog; "Reveal in Finder" when done. A whole-result export on a prod-colored
  source asks first (it can be a heavy query on the shared reader). Exports use their own
  timeout (10 min, `max_execution_time` raised to match for that connection) and stay
  cancellable. The file path comes only from the native dialog (Electron main), never from a
  renderer-supplied string, so a request can't write arbitrary paths.
- Editing is enabled when the result comes from **one table whose primary key columns are all
  in the result** (always true for a table tab). Otherwise the grid is read-only with a banner
  that says why.
- Double-click edits a cell; ⌘N adds a row; ⌫ marks selected rows deleted; paste fills a range.
- Changes are **pending** (modified blue, added green, deleted struck through) until
  **Submit** or **Revert**. **Preview SQL** shows the generated statements.
- Submit runs all statements in **one transaction**, parameterized (`?` placeholders, never
  string-built values); UPDATE/DELETE use `WHERE <pk> = ?` and must affect exactly one row each,
  otherwise the whole transaction rolls back and the grid shows which row failed.
- Prod-colored sources: Submit opens an `AlertSheet` listing the statement counts and target;
  no Undo toast (DB writes are irreversible).
- Read-only sources: grid editing disabled; the server rejects non-read statements from the
  console before they reach the DB (statement classification on the server, plus
  `SET SESSION TRANSACTION READ ONLY` as a backstop).

### Agent access (Argus MCP server)

- New tools on the existing Argus MCP server (`server/src/services/mcp/tools.ts`, gated by
  `mcpServerEnabled`, loopback + per-session HMAC token as today):
  `db_list` (agent-enabled data sources: id, name, engine, color, access level — no secrets),
  `db_describe` (schemas / tables / columns / indexes), `db_query` (read statements),
  `db_execute` (write statements).
- Per data source **Agent access**: **Off** (default) / **Read only** / **Read and write**,
  set in the data source dialog. No global switch: the connection setting is the only control.
  Applies to **all sessions**; no per-session linking.
- A data source's own **read-only** flag overrides Agent access (no writes from anyone).
- Read only is enforced server-side: statement classification rejects non-reads, and agent
  connections run `SET SESSION TRANSACTION READ ONLY` as a backstop.
- Read and write on a **prod-colored** source: every agent write waits for user approval in an
  Argus card (statement, target, requesting session), same pattern as `start_session` through
  the launch gate. Non-prod sources run agent writes directly.
- Agent results are capped (200 rows, long values truncated) and say when they were cut.
- Agent statements are recorded in the data source's history, tagged with the session.
- Agent queries use their own connection(s), never a user console's pinned transaction.
- UI copy in the dialog notes that rows an agent reads become part of the session's
  conversation.

### Server shape

- `services/db/DataSourceStore`, `services/db/Keychain` (wraps the native module),
  `services/db/ConnectionManager` (pool per data source, tunnel lifecycle, idle close after
  10 min), `services/db/drivers/mysql` behind a `DbDriver` interface (introspect, query with
  streaming + cancel, apply changeset).
- `routes/db`: data source CRUD, test connection, introspection, changeset submit. Socket
  events `db:query`, `db:fetch-more`, `db:cancel`, `db:result` per console room.
- MCP DB tools reuse `ConnectionManager` and the driver; access level is checked on every call.
- Every route/event passes the exposure gate; a policy test enumerates the DB routes and events
  and fails if one isn't gated.
- Results go to the client in chunks so no single emit holds a huge payload; the driver's
  streaming mode keeps rows out of memory beyond the current page.

### Testing

- Server: node:test with a MySQL container for the driver (introspection, streaming, cancel,
  changeset transaction + rollback, read-only rejection, agent access levels incl. the
  READ ONLY backstop and the prod approval wait), an SSH test server (`ssh2` server
  mode) for tunnel + host-key mismatch, Keychain module behind an interface with an in-memory
  fake for everything except one opt-in local test.
- Client: Vitest for the pending-changes model (edit/add/delete/revert, SQL preview), editability
  detection, grid states.
- Policy: exposure-gate test; `check:deps` for root deps; `drift.test.ts` for commands.

## Left to the builder

- Grid virtualization library vs hand-rolled (must handle 500+ rows × wide tables smoothly,
  respect the lint rules).
- Exact statement-classification approach for read-only enforcement (simple tokenizer is fine;
  the `READ ONLY` session flag is the backstop).
- Where console text and history are stored (a store under `server/data/` is the default).
- Native module build integration (follow the native terminal's build and `asarUnpack` setup).
- Phasing: suggested order — data sources + Keychain + test connection → sidebar + tree →
  console + read-only grid → CRUD → SSH tunnel → MCP agent tools → polish (export, history).
  SSH could move earlier since the user needs it for the bastion.
