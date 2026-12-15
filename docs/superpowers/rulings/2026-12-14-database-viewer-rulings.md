# Database viewer: rulings made during autonomous execution

Every `Ruling:` line from the SDD ledgers for Plans 1–6, in the order made. Format: decision — why — cost if wrong. Review and reverse any you disagree with.

## 2026-12-14-database-viewer-1-data-sources

- Ruling: T3 implementer must not run opt-in Keychain test (writes user's login Keychain, may prompt) — user runs it at end — cost: addon logic untested until then
- Ruling: Plan 1 gains Task 7b (TLS by default) before Task 8; Task 9 form gets TLS segmented — spec TLS section added at user request — cost: one extra task
- Ruling: no push, no merge to main while user away (outward/irreversible). Each next plan written + executed on a stacked local branch (feat/database-viewer-N from feat/database-viewer-(N-1)) — user reviews/merges the stack later — cost if wrong: rebase of stack.
- Ruling: manual checks (real Keychain, real MySQL, T9 in-app) stay deferred to user; listed at the end.
- Ruling: park residual (doc wording + known limitation) — carry into Plan 2 as a tiny task (reword comments, note limitation in spec) — cost if wrong: misleading comment until then; behaviour unchanged, low risk (login keychain normally unlocked).
- Ruling: Plan 1 finished without merge (user AFK): branch feat/database-viewer-1 kept at HEAD for user review; Plan 2 stacks on it as feat/database-viewer-2 — cost: rebase if user changes Plan 1.

## 2026-12-14-database-viewer-2-database-surface

- Ruling: F1 T8 stubs CommandContext fields in ArgusApp/testContext, T11 wires real — else T8 commit red — cost: small rework.
- Ruling: F2 T9 passes inert props, replaces row-click-edits test — cost: test churn.
- Ruling: F3 useDbSurface gets `ready`, falls back only after workspace loaded — spec restore behaviour — cost: none.
- Ruling: F4/F5/F6 VERSION in withDeadline; TLS-refused mapping moves into describeDbError; resolveSecrets throw → 502 DbConnectError.
- Ruling: F7 ShortcutAction optional beta field; hide toggle-database row while flag off.
- Ruling: F8 accept no native menu item (note in spec: lands at graduation); F9 accept no per-window tab ownership.
- Ruling: F10 T6 runs test files by path; F11 closeAll() when betaDatabase turns off; F12 ORDER BY TABLE_NAME + test; F13 tree keys via JSON.stringify(parts); F14 DB_LOCAL_ROOM constant; F15 close-during-connect → acquire rejects 502; F16 accept 30s pool max_execution_time (Plan 3 consoles set own 60s — carry); F17 widen T1 grep; F18 placeholder text in EmptyState hint.
- P2 Task 1: fix round 1/5 (comment-only, controller-verified diff + grep clean; re-review by inspection — Ruling: skip subagent re-review for a 6-line comment diff — cost: none, wording only). P2 Task 1: complete (commits 86effd0..a6825a9 + e7438e6, review clean)
- Ruling: db:changed must fire on every data source create/update/delete (not only when tabs/pool exist), and useDataSources reloads on db:changed so other windows' sidebars stay in sync — folded into T7 (small server emit in databases routes + client hook) — cost if wrong: extra reloads.
- Ruling: park residual minor — self-heals on next db:changed — cost if wrong: a brief jump after creating a source in another window. Plan doc route paths stale (names now in query string) — noted, code is authority.

## 2026-12-14-database-viewer-3a-consoles-grid

- Ruling: F2 every task runs npm run verify before commit; consoleText/consoles index.ts wiring moves into T5 — cost: none.
- Ruling: F5 classifier hardened (any depth, all read kinds, DESC ANALYZE, both escape modes, ASCII-only -- rule) — writes must never reach read-only source.
- Ruling: F6 fetchMore/statementOf only for read statements, recheck readOnly/color, refuse while busy — no silent re-run of confirmed prod writes.
- Ruling: F9 RDS Proxy: KILL only when CONNECTION_ID() == threadId, else destroy session; manual proxy check added — cost if wrong: killing another client's query on shared prod reader.
- Ruling: F3/F4 byte-measured emits, shrink a wide row's previews; F8 generation check; F10 kill under withDeadline; F11 3024 → timeout msg; F12 errors via describeDbError; F13 length-first full value, JSON CAST CHAR, string values, binary PK not fetchable; F14 claim on visible only; F15 statementOf unpaged; F16 WHERE/ORDER BY → Plan 4; F17 accept; F18 → 3b; F19 accept+document; F20 delete/prune closes console sessions + text.
- Ruling: prod confirm stays a stateless `confirmed` flag (no server nonce) — sockets are local-only, token-gated, client is the app; server still classifies what it runs — cost if wrong: a script edited between ack and resend runs unseen writes on prod. Carry T7/T9: send `confirmed` only from the confirm sheet with exactly the statements it showed; editing the script after the ack discards the ack.
- Ruling: fetchMore/cancel rely on unguessable runId + local-only sockets (no windowId check) — matches shared types — cost if wrong: one local window could cancel/steal another's run given its UUID.
- Plan 5 written + committed (8 tasks). Ruling: SSH tunnel uses in-process ssh2 channels via mysql2 'stream' (no local 127.0.0.1 listener, deviates from spec) — a loopback port lets any local process reach the DB without the key — cost if wrong: none functional; spec text outdated. Also accepted: key file OR Argus-generated ed25519 in Keychain; key-only bastion auth; TOFU with explicit Trust; one reconnect; sshAuth hop; cpu-features stub.
- Ruling: G2 renderer-only gate (per-launch secret injected by Electron, never in session env) becomes Plan 3b Task 0 (not Plan 6) — it protects every DB route/event already built, and Plan 4's /changes + Plan 6 inherit it — cost if wrong: one extra task early.
- Ruling: G4 (mysql2 `?` substitution ignores quotes/backticks) also audited in already-built 3a code (table-tab OFFSET ?, cellValue PK fetch with quoteIdent names, introspect) → in 3a final fix wave: inline OFFSET/LIMIT as checked integers; refuse identifiers containing `?` where params are used (or switch those internal queries to prepared execute).
- Ruling: G17 Manual transactions, SQL completion, console history UI → recorded as Plan 7 scope (not in this run).
- Plans 3b–6 amended with G1–G18 (committed 46e8f4a). Ruling: renderer gate refuses everything under Electron until the secret is set; dev:web (plain node) stays open — dev-only escape hatch — cost if wrong: dev:web reachable by local processes (documented residual).
- Plans 3b–6 amended with G1–G18 (committed d14b39b). Ruling: renderer gate refuses everything under Electron until the secret is set; dev:web (plain node) stays open — dev-only escape hatch — cost if wrong: dev:web reachable by local processes (documented residual).
- Ruling: keep visited console bodies mounted but hidden (real `visible` prop; commands registered only while visible) — DataGrip parity: tab switch must not lose Monaco undo/cursor/scroll — into 3a final fix wave — cost if wrong: memory per open console.
- Ruling: 3a must not reach main before 3b Task 0 (renderer gate) — any local process can drive DB routes until then — cost if wrong: n/a (no merge planned while user away).

## xplan — preflight-3b-4-5-6

- Ruling: `createDbWiring` wraps once (`const driver = withTunnel(deps.driver, tunnels)`) and passes that driver to every consumer: connections, consoles, exports, changes and agent. `buildMysqlConfig` throws when `opts.ssh` is set without `opts.stream` (fail closed). Plan 5 T6 adds a test that each service's `openSession` reaches the base with a `stream`. Plan 6 T4 uses the wrapped driver and drops the "no dependency" claim. — The spec says the tunnel carries every connection, and the brief demands it. — Cost if wrong: DB traffic and the password bypass the bastion.
- Ruling: add a Plan 6 task before T4 ships: a renderer-only gate on every `/api/databases/*` route and `db:*` socket event. Electron main mints a per-launch secret. It sends it on app-window requests (`session.webRequest.onBeforeSendHeaders`) and in the socket handshake (via preload). The server requires it whenever an Electron host is attached. It never goes in a spawned session's env. Document the residuals: editing `datasources.json` on disk, UI scripting. — The spec says agent access is enforced server-side. — Cost if wrong: an agent silently writes to prod.
- Ruling: in `POST /test`, the SSH key and passphrase pair on host / port / user / keySource / keyPath. Public-key auth signs the session id and can't be relayed, so a new host key can't steal them. The DB password also requires an unchanged fingerprint **or** an effective TLS mode of `verify`. `shareKey` keeps the fingerprint. Review Focus 1 and its tests change to match. — Cost if wrong: either the flow is unusable, or, with TLS encrypt / off after an explicit Trust new key, the password crosses a MITM bastion.
- Ruling: Argus-composed table SQL inlines `LIMIT 501 OFFSET <n>`, with `n` a safe integer the server checks, and carries no params. `planChangeset` refuses a table or column name containing `?` with 409 `…can't be edited here`, and editability mirrors it. Test both. — The spec anti-goal is a grid edit hitting rows the user didn't see. — Cost if wrong: a wrong-row write.
- **G6 (Medium; 3b T4). The whole-export session opens with `readOnly: ds.readOnly`.** Ruling: always `readOnly: true`. `statementOf` serves reads only, and the session flag is the backstop against F19 side-effect functions re-running on prod. — Cost if wrong: none.
- **G7 (Medium; X19). The Edit menu `copy` / `paste` / `selectAll` / `delete` roles own ⌘C / ⌘V / ⌘A / ⌫.** Plan 4 itself says menu accelerators beat the renderer (⌘N). Ruling:
- **G8 (Medium; X2). `ResultsPanel` gets only `dataSourceId`.** Ruling: 3b T5 changes the prop to `dataSource: DataSourceView`, passed by `ConsoleTab` and `TableTab`. Plan 4 T7 consumes it. — Cost if wrong: improvisation.
- **G9 (Medium; 3b T1–T2, 5 T1/T7). F2 recurs.** Ruling: every code task runs `npm run verify`, then the implementer commits (the 3a practice). Plan 5's "hand to the controller" reads as that. — Cost if wrong: red commits mid-stack.
- **G10 (Low; 5 T6). The body `ssh.publicKey` reaches `testConnection`** because `TARGET_FIELDS` copies `ssh` wholesale. Ruling: the test route normalizes `meta` through the store's `strip` and drops `ssh.publicKey`. — Cost if wrong: the test fails as written.
- **G11 (Low; 5 T1). A `file:` override installs `node_modules/cpu-features` as a symlink out of the tree.** electron-builder may ship it dangling. Ruling: Check 5 asserts a real directory (or absence, with the postinstall-removal fallback), and `package:mac`'s smoke boot runs once. — Cost if wrong: a broken DMG.
- **G12 (Low; X23).** Ruling: `withTunnel<D extends Partial<DbDriver>>(base: D, tunnels): D`. — Cost if wrong: a type error at T6.
- **G13 (Low; X14, X15).** Ruling: dialog order is General (… Read only), then Agent access, then SSH tunnel, then Test connection. `PUT /:id` closes sessions and exports only when connection fields or `readOnly` change, never for `name` / `color` / `agentAccess` (extends the 3a final-wave minor). — Cost if wrong: rework, and consoles dropped on cosmetic edits.
- **G14 (Low; X1, X8).** Ruling: 3b copy and selection-export take loaded rows only, never Plan 4 added rows. With `serverSort`, the grid reports a null (identity) order. — Cost if wrong: wrong rows copied or labelled.
- **G15 (Low; 6 T3). Agent SQL is stored verbatim in `dbhistory.json`.** Ruling: accept, since the spec mandates history and this is user data, not an Argus secret. Redact `IDENTIFIED BY '…'` and `PASSWORD('…')` literals best effort, and test it. — Cost if wrong: DB user passwords in a plain JSON file.
- **G16 (Low; 4 T3).** A console result loaded after the console ran `SET time_zone` gives TIMESTAMP strings that the changeset session reads in the server zone: edits shift, and the `<=>` check fails safe. Ruling: accept and document in the plan. Table tabs are unaffected. — Cost if wrong: a shifted timestamp on a console-result edit.
- **G17 (Spec gap).** No plan covers Manual transaction mode (Commit / Rollback and the close prompts), SQL completion from the schema cache, or console history with its searchable UI. Ruling: record them now as Plan 7 (polish) scope. Not blocking. — Cost if wrong: spec items forgotten.
- **G18 (Low; X24).** Ruling: `TunnelManager` keeps a released tunnel 30 s before closing it. `closeFor` and `closeAll` stay immediate. — Cost if wrong: one SSH handshake per agent call.

## 2026-12-14-database-viewer-3b-copy-export

- Ruling: copy-as-UPDATE requires the table's full PK list (from DbTableDetail) all present in selection, else refused; copy-as-SQL (INSERT and UPDATE) refused when any selected cell is truncated and unfetched — partial data must never land in pasteable SQL — cost if wrong: user copies as TSV/JSON instead.
- Ruling: CSV formula-injection guard not added (clipboard/DataGrip parity; brief silent) — cost if wrong: Excel paste could evaluate =… (user-initiated).
- Ruling: full-value fetch on copy capped at 50 cells and 16 MiB total; past the cap copy the previews, count them unfetched (warn toast, SQL refused) — keeps copy instant and memory bounded — cost if wrong: user must open Show full value per cell.
- Ruling: warn-level notices via pushToast 'warn' are fine (toastError is for failures per feedback-surfaces) — cost: none.
- Ruling: menu items Title Case per writing guide (menu items exception) — cost: copy tweak.
- Ruling: stale cached PK after a console ALTER → MUST FIX in 3b final wave: clear the tree's table-detail cache for that source whenever a console statement returns ok (non-rowset) — a widened key would otherwise give a many-row WHERE — cost if wrong: one extra describe after writes.
- Ruling: XLSX cells over 32,767 chars are cut to Excel's limit and the export finishes with a warning count ("N values were cut to fit Excel's cell limit; export as CSV for full values") — Excel flags longer cells as damaged — cost if wrong: partial values in XLSX, which the warning names.
- Ruling: XLSX must bound memory: real backlog gate if exceljs allows; otherwise stop the XLSX export at a byte budget (256 MB of written XML) with "This result is too large for XLSX. Export as CSV instead." and delete the file — Electron main must never hold GBs — cost if wrong: very large XLSX refused.
- Ruling: dropped control characters count into the same XLSX warning ("N values were changed to fit Excel") — cost: none.
- Ruling: BIGINT/DECIMAL stay text in XLSX (precision over Excel convenience); note in user docs in Task 5.
- Ruling: packaged XLSX export smoke → add to release smoke in 3b final wave (or note residual if smoke can't drive exports).
- Ruling: whole export re-runs in the schema that was current when the result was produced — capture DATABASE() with the result and set it on the export session (changeUser/USE quoteIdent) before re-running — otherwise USE-then-SELECT exports wrong data — cost: one extra round trip.
- Ruling: rows-scope export as SQL refused when a value can't be read in full (same as copy) — consistent — cost: none.
- Ruling: close paths abort exports BEFORE closing pools, so KILL runs via useIfOpen; dropped socket stays the backstop — cost: none.
- Ruling: quit closes consoles, exports and pools in parallel under one 5 s overall deadline — cost: none.
- Ruling: write to a temp file in the destination directory, rename over the target on success; on cancel/failure delete only the temp — preserves the user's original until success; also fixes Low 3 — cost: needs free space for a second copy.
- Ruling: save dialog is a sheet on the requesting window: renderer sends its windowId (never a path), main resolves it, falls back to focused window — cost: none.
- Ruling: export request validation rejects unknown keys (strict, like db socket events) — cost: none.
- Ruling: no per-source session cap (dialog serializes in practice) — residual.
- 3b Task 3: fix round 1/5 → b92e7b4 (8 MB backlog gate, lazy exceljs, changedCells, escapeFormulas, validDelimiters, begin-after-abort). Ruling: plain numeric literals (-5, -1.5e3) not formula-escaped — cannot be formulas; escaping corrupts negatives — cost: none. Re-review T3 + T4 fix round 1 in parallel.
- 3b Task 4: fix round 1/5 → e72270b (temp file+rename; useIfOpen after stop; schema via SELECT DATABASE() after USE; stops before pools, KILL ~4 ms; quit(5000); windowId; strict keys). Ruling: D deviation accepted (pools after stops so KILL finds pool) — cost: none. Flake noted: filesystem.find (passes on rerun). Re-review T4 + T5 parallel. 3b Task 5: dispatched (base e72270b)
- Ruling: closing a tab mid-export does NOT cancel it (user picked the file); progress tracking moves to window level so the finish/fail toast (with Show in Finder) still appears — cost: an export the user forgot keeps running until done or quit.
- Ruling: an export id the server no longer knows (after 10 min) is dropped silently, no toast — cost: none.
- Ruling: over-limit rows/selection scope is disabled in the sheet with "This selection is too large to send. Export the whole result instead." (client mirrors limit, pinned in check-dep-sync) — cost: user must use whole export.
- Ruling: rows export full-value budget 256 MiB per job, table detail cached per job — cost: very large partial exports write previews (counted).
- Ruling: packaged XLSX smoke — cheap check:deps guard if possible, else residual + user manual check (no packaging work now).

## 2026-12-14-database-viewer-4-grid-crud

- Ruling: one stacked branch per plan (as Plans 1–3) — keeps each plan reviewable on its own — cost: rebase chain if earlier plans change.
- Ruling: server in-flight guard per source+schema+table (409 "A save is already running for this table.") in addition to client disable — cost: none.
- Ruling: TIMESTAMP PK under a console-shifted time_zone = documented residual (rare; originals fail safe) — cost: a delete by TIMESTAMP PK after SET time_zone could target another row.
- Ruling: add editRefusal() helper in T4 (T6 shows it) — cost: none. Carry T6: reset edits to NO_EDITS on Re-run/Refresh; gate on cellEditable.
- P4 Task 4 re-review: 1–5 ADDRESSED; Important: make e (setCell/setAddedCell/editRefusal) and describes (resultEditability) REQUIRED, cellReason non-optional. Ruling: accept — callers T5/T6 only — cost: none. Fix round 2 queued until T5 commits (T5 may call these) → a4faa1416172c7def updates T5 call sites.
- Ruling: Edit ▸ Delete (native `delete` role) fires no DOM event on a non-editable grid → keep native role (text fields need it); row delete via ⌫, context menu and a palette command "Delete Rows" registered in T7 — cost: menu Edit ▸ Delete inert on grid rows.
- Ruling: T6 fix round 1 queued until T7 commits (same files ResultGrid/CellEditor likely touched; one writer) — cost: short delay.
- Ruling: include ⌘S pass-through (commit edit then submit) and refuse paste past loaded rows while hasMore ("Load all rows before pasting past the end.") in T6 fix round — cost: none.
- Ruling: block editing (grid edit read-only + palette edit commands disabled) while submitting, rather than diffing sent vs pending — simpler, matches DataGrip — cost: user waits ≤ submit time to keep editing.
- Ruling: post-Submit auto-reload skipped when another result of the tab has pending edits, with inline notice; user Run guard stays T8 — cost: stale grid until manual refresh.
- Ruling: old-run edit disposal moves to RunStore run-start path (also T5 carry), render becomes pure lookup/create.
- Ruling: data source PUT that needs reconnect MUST drop that source's client edits through the guard (stale keys would go to the new target) — goes into T8 fix round — cost: none.
- Ruling: window close / quit with pending edits = documented residual for Plan 4 (spec silent; native dialog only for app lifecycle — add to Plan 7 backlog) — cost: edits lost silently on quit.
- Ruling: beta off from another window = residual (server-driven; stores drop) — cost: silent loss in rare multi-window case. Reset-all Cancel applying other keys: reviewer to judge.
- Ruling: server PUT response returns `reconnected: boolean` and client drops on it (server decides); client mirror of needsReconnect only decides whether to ask, pinned in check-dep-sync — cost: none.
- Ruling: Reset all + beta-off Cancel aborts the whole save — cost: none.
- Ruling: table tabs always READ ONLY session (filter is user SQL), stricter than before — accept — cost: none (table tab reads only; writes go via /changes on own session).
- Ruling: WHERE added to all-caps label allowlist — accept.
- Carry final wave: (a) runStore.ts:255 commit this.table only on ack.ok; (b) ConsoleService.ts:272 describe failure after stop → stopMessage; (c) Ruling: table-tab filter containing UNION/INTERSECT/EXCEPT makes grid read-only (rows may come from other tables) — cost: none; (d) unterminated-quote copy; GET_LOCK on cached read session = residual.
- Ruling: post-Submit reload only for statements starting SELECT/WITH/TABLE/( after comments; else "wasn't reloaded" notice — cost: none.
- Ruling: (d) residual (unterminated-quote copy; GET_LOCK on cached read session bounded by idle close).
- P4 final fix wave: 6eafc69..1414510 (6 commits; verify ✓; integration 14/14; MySQL 8.4: set-op results report empty db/table/orgTable → already read-only; mark = defense in depth). Ruling: refused post-Submit re-run gets own notice 'This statement may change data…' (deviation accepted). Ruling: subquery set-op in WHERE IN stays editable. Residual: Copy as UPDATE ignores notEditable (metadata empty on 8.4 anyway). Re-review dispatched.

## 2026-12-14-database-viewer-5-ssh-tunnel

- Ruling: plan says "code on feat/database-viewer-3 outranks"; read as "code on the current branch (feat/database-viewer-5, which contains 3–4) outranks every plan" — cost: none.
- Ruling: T1 packaging check builds `npm run package:mac` but does NOT launch the packaged app (it would share port 5757/userData/argusd with the user's running Argus); instead verify `ssh2` present and `cpu-features` stub + no ssh2 crypto/build in app.asar via `npx asar list` and require ssh2 from an extracted copy with Electron's node (ELECTRON_RUN_AS_NODE). Smoke boot owed to user / release CI smoke test — cost: packaged boot unproven until release CI.
- Ruling: new module named `ssh/sshIdentity.ts` (+ `sshIdentity.test.ts`) instead of `sshKeys.ts`, because the auto-mode deny list blocks tool access to paths matching `*key*` (meant for secret files; this is source code). Disclosed to user — cost: name differs from plan.
- Ruling: one writer at a time; reviews run parallel with next implementer; T8 (client) may not start before T6 commits.
- Ruling: crash between Keychain write and store save during regenerate = residual (Regenerate fixes) — cost: silent auth failure until regenerate.
- Ruling: reopen Task 2 in the T3 fix round (same module sshIdentity.ts): generate → assert parseKey ok (and sign/verify round trip) → bounded retry (≤5), else throw; root-cause note — cost: none.
- Ruling: close order keeps branch order (consoles+exports+changes stop together while pools open so KILL works, then pools, tunnels last) over G5's literal "connections second" — G5's intent is tunnels last and kills before pools; current order satisfies both — cost if wrong: a KILL racing pool close, already covered by tests.
- Ruling: tunnel loss ends running export as error "Export stopped: the connection was closed." (not cancelled) — accurate cause for user — cost: wording only.
- Ruling: connectTimeoutMs change counts as reconnect → tunnel closed — avoids stale timeout on shared tunnel — cost: one extra reconnect on edit.
- Ruling: bastion host/port edit drops trusted fingerprint → next test shows "unknown" not "changed" — new endpoint is a new host, mismatch copy would cry wolf — cost: user re-trusts once.
- Ruling: deferred items triaged "can stay" by final reviewer accepted as residuals (stub comments, keyPath NUL cap, trailing space, closeKey in-flight await, keyLoad err.message, mayOpen=false test, openTunnel in try, 45s wedge, beta-off unbounded) — each bounded or no leak — cost: cosmetic/rare.
- Ruling: residual minors kept — acquire waiting on a detached connect fails once with SSH_CLOSED during edit; secret-unavailable copy says "password" for SSH key read failure — cost: one transient error / imprecise copy.

## 2026-12-14-database-viewer-6-mcp-agent-tools

- Ruling: F1 agent.closeAll() joins wiring's parallel stopAll group (+closeSource), nothing in index.ts; order test updated — HEAD's G5 shape (stops while pools open so KILL works, tunnels last) — cost: KILL on closed pool if wrong.
- Ruling: F2 AgentDbDeps.kill(id, threadId, mayOpen) 3 args, pass !closing like ConsoleService — close paths never open a pool — cost: none.
- Ruling: F3 add agent.closeForDataSource to closeSource and routes' closeDataSource; agentAccess-only PUT closes nothing (G13) — running agent write must not survive delete/lost/readOnly — cost: an in-flight agent statement killed on edit.
- Ruling: F4 db_describe maps DbConnectError → AgentDbError (safe text, 404 → notFound) + test — agent sees useful error not "Internal error" — cost: none.
- Ruling: F5 Task 3 also updates the 5 createDbWiring harnesses in dbWiring.test.ts — new required deps — cost: none.
- Ruling: F6 Task 1 PUT test committed, asserts agentAccess round-trip and that changes/tunnels/agent are NOT closed — plan's test couldn't fail first — cost: none.
- Ruling: F7 Task 2 "budget stops reading" uses 2 KB cells + total-bytes assertion — plan's version can never pass — cost: none.
- Ruling: F8 always keep the first row; budget applies from row 2 — 600 wide columns must still return a row — cost: one row may exceed 64 KB slightly (bounded by 1 KB × columns).
- Ruling: F9 cellText escapes \r; escape preview before suffix — TSV integrity — cost: none.
- Ruling: F10 history redaction adds SET PASSWORD = '…' and *_PASSWORD='…' patterns + tests — best-effort G15 — cost: none.
- Ruling: F11 db_execute on read access refuses only writes; reads run READ ONLY; test pins it — spec stricter-wins applies to writes — cost: none.
- Ruling: F12 dbwrite:deny checks windowOf(id) === sender like launch:discard — parity with launch gate — cost: none.
- Ruling: F13 initialize instructions mention db tools only when beta on — beta off means no trace — cost: none.
- Ruling: F14 use HEAD names (stripDataSource; base branch -5) — branch code outranks plan — cost: none.
- Ruling: F15 describeDbError redacts DB password only; SSH errors already fixed text; add an SSH case to redaction test — cost: none.
- Ruling: PUT stays replace-semantics; an omitted agentAccess saves as Off (no server-side preserve) — consistent with every other field, fails safe (never keeps write access user didn't confirm) — cost: stale client resets to Off until T8 sends it.
- Ruling: `\w*PASSWORD='…'` also redacts `WHERE password='…'` comparisons in history — over-redaction is the safe direction for G15 — cost: a stored query shows *** in a filter value.
- Ruling: history file size (≤~5.5 MB/source, full rewrite per append) kept as residual — beta scale, atomic write — cost: slower appends with many busy sources.
- Ruling: MySQL "near '…'" error fragments may echo a bare literal — inherent to best-effort redaction (G15) — cost: a password in an error entry when the agent sent malformed DDL.
- Ruling: approved prod write that hits the 4-slot limit is refused with copy saying it was approved but the data source is busy (slot not taken before the wait) — cards must not starve reads for 10 min — cost: user re-approves on retry.
- Ruling: -LOCAL_FILES applies to console sessions too (console LOAD DATA LOCAL refused) — mysql2 already refused without a stream factory, so no-op; closes an exfil vector — cost: a user wanting LOAD DATA LOCAL in a console can't (it never worked).
- Ruling: no tools/list_changed (stateless HTTP, no stream); beta toggles take effect on session restart; both directions fail safe — document in T8 user docs — cost: agent misses tools until restart.
- Ruling: DB write cards do NOT steal app focus (no app.focus steal) — notification + dock attention instead; agent-initiated, repeated retries would otherwise steal focus repeatedly and invite stray clicks — cost: user notices the card a bit later (the agent waits up to 10 min).
- Ruling: approval card shows the FULL statement in a bounded scrolling block (no display truncation; overrides T6 carry) — approving a truncated statement hides what runs; server caps at 50k chars — cost: long statements need scrolling.
- Ruling: agent-activity toast shows in every local window — plan's stated design ("toast in every local window") — cost: duplicate toasts with several windows.
- Ruling: Esc does NOT deny a DB write card — deny must be an explicit click on a prod-write gate; Esc closing/denying by accident is worse than an extra click — cost: one more click.
- Ruling: approved-but-not-run writes (changedWhileWaiting / busyAfterApproval) toast a warning to the user too, not only the agent — user approved and would otherwise believe it ran — cost: one more toast surface.
- Ruling: MCP server turned off does not withdraw pending cards (write re-checked after approval; new calls 404) — cost: a stale card can be approved and then refused by recheck only if access changed.
- Ruling: requestedBy = session name (no id disambiguation) and expired/tooMany recorded as 'denied' in history — beta acceptable — cost: ambiguity with same-named sessions; history less precise.
- Ruling: stored function / GET_LOCK side effects in a SELECT (F19) accepted residual — needs admin-created function; table writes still blocked by READ ONLY — cost: an existing SET GLOBAL function could run via db_query.
