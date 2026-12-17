# Database viewer, Plan 7: statement highlight, manual transactions, DELIMITER

Addendum to `2026-12-14-database-viewer-design.md` (the main spec). Everything there still holds;
this file pins the three Plan 7 items the user picked on 2026-12-15. Ruling G17 put manual
transactions in Plan 7; the highlight and DELIMITER are new.

## Why

- **Highlight.** ⌘Enter already runs the statement under the cursor (`statementAt()` in
  `client/src/app/database/sqlStatements.ts`), but nothing shows which one. DataGrip tints it.
  The user wants the same, with a gutter bar, so they can see what will run before running it.
- **Manual transactions.** Today a hand-typed `BEGIN` works but is invisible, and an idle close
  (10 min), tab close or session drop rolls it back without a word. On prod that loses work or,
  worse, leaves the user thinking it was committed.
- **DELIMITER.** Stored procedures, functions and triggers with `;` in their body can't be
  created from a console today: the splitter cuts them.

## 1. Current statement highlight

- What's highlighted is exactly what ⌘Enter would run: computed by the same `statementAt()`
  (delimiter-aware, see 3) from the same text and cursor offset. One source of truth.
- Look: a soft background tint over the statement's character range, plus a thin accent bar in
  the line-decorations gutter on every line the statement spans. Tokens only (no raw colors);
  works in dark and light themes. Background only: never changes line height or layout.
- Hidden while the editor has a non-empty selection (the selection is what runs).
- Shown whenever the console editor has a statement, focused or not (DataGrip does the same).
- While a ⌘Enter run is in flight, that statement's range takes a stronger tint until the run
  ends (Run all: no per-statement tint).
- Updates on every cursor move and edit; recomputation is coalesced to one per animation frame
  (console text is capped at 256 KB).

## 2. Manual transactions

- Each console tab has a transaction mode: **Auto** (default, autocommit) or **Manual**
  (`autocommit = 0` on its pinned session). A toolbar switch sets it. Hidden on read-only data
  sources (no write can open a transaction there).
- **Transaction open badge** whenever the session reports an open transaction, in either mode,
  including a hand-typed `BEGIN` / `START TRANSACTION` in Auto. The server is the authority: it
  reads MySQL's in-transaction state after each statement (the `SERVER_STATUS_IN_TRANS` status
  flag; the plan picks how mysql2 exposes it and proves it against a real MySQL). The badge shows
  how long the transaction has been open.
- **Commit** and **Rollback** buttons appear while a transaction is open. On a prod-colored data
  source, Commit asks first (`AlertSheet` naming the data source); Rollback never asks.
- Switching Manual → Auto is disabled while a transaction is open (hint says to commit or roll
  back first).
- While a transaction is open:
  - the session is never closed for idleness;
  - closing the console tab asks Commit / Rollback / Cancel (`AlertSheet`);
  - closing a window or quitting the app with any open transaction asks first (native dialog:
    app lifecycle, per `docs/design/feedback-surfaces.md`), listing how many;
  - a renderer reload keeps it (the session lives on the server) and the badge comes back on
    attach.
- If the session closes anyway with a transaction open (kill fallback that destroys it, server
  gone, data source edited or deleted, app crash), MySQL rolls back; Argus shows a warn toast:
  "The transaction on <data source> was rolled back because the connection closed."
- Prod confirmation for typed statements: exactly `BEGIN`, `START TRANSACTION` (optionally
  `READ WRITE` / `READ ONLY` / `WITH CONSISTENT SNAPSHOT`), `ROLLBACK` (optionally `WORK`, or
  `TO [SAVEPOINT] name`), `SAVEPOINT name`, `RELEASE SAVEPOINT name` run without the prod
  confirmation, since they change no data. `COMMIT` keeps it. They stay `write` for the
  read-only refusal. Anything not matching that strict grammar (after the classifier's lexing)
  is treated as today.
- Grid edits (changeset Submit) in a tab whose session has an open transaction must never
  commit it implicitly: Submit's statements run inside the open transaction (no own
  BEGIN/COMMIT) and the grid says so. With no open transaction, Submit stays its own
  transaction, as today.
- Agent sessions are separate connections and unaffected.

## 3. DELIMITER

- In console text, a line whose first word is `DELIMITER` (case-insensitive, at the start of a
  statement, outside quotes and comments) sets the statement terminator to the next
  whitespace-free word, as the `mysql` CLI does. `DELIMITER ;` restores it.
- The `DELIMITER` line is never sent to the server and is not a statement.
- Splitting, `statementAt()`, the highlight, Run and Run all all honor it, so
  `CREATE PROCEDURE … BEGIN …; …; END$$` is one statement, sent without the trailing `$$`.
- A delimiter containing a quote, backtick or backslash is refused with an inline message;
  that line and what follows are not run.
- The server still runs one statement per call (`multipleStatements: false`); MySQL parses the
  compound body itself. The classifier still sees a `CREATE …` lead and calls it a write.

## Non-goals

- SQL completion and searchable history UI (still backlog).
- DELIMITER for agents (`db_execute` takes one statement already).
- Per-statement tint during Run all.
- Auto-ending forgotten transactions.
