---
title: Databases
permalink: /beta/database/
---

# Databases

Browse and edit MySQL databases next to your sessions, with passwords kept in the Keychain.

## How to use

Sidebar, then Databases, then the plus button.

## Limits

- MySQL only.
- This Mac only, not over the tunnel.

## Turn it on or off

Databases is on by default since 0.38.2. To hide it, go to Settings, Beta features, then switch
off "Databases".

## Shortcuts

- ⌘⇧D switches between Sessions and Database.
- ⌘I on the Database view opens the active tab's data source: its details, ready to edit.
- ⌘↵ in a console runs the statement under the cursor; ⌘⇧↵ runs the whole script.

## Claude sessions

With the Argus MCP server on (Settings, Argus MCP), Claude sessions can list, describe and
query the data sources whose Agent access is Read only or Read and write. Writes need Read and
write; on a prod data source each write waits for your approval.

## Export results

Export… in the results toolbar (or a column header's menu) saves the result to a file you pick.
Choose the format (CSV, TSV, JSON, JSON lines, SQL INSERT, Markdown or XLSX) and the rows: the
selection, the loaded rows, or the whole result, which runs the statement again and writes every
row. On a data source marked prod, a whole export asks first. When it finishes, Reveal in Finder
shows the file.

- **Escape spreadsheet formulas** (CSV and TSV, on by default): a value that starts with `=`, `+`,
  `-`, `@`, a tab or a carriage return gets a leading `'`, so Excel or Numbers shows it as text
  instead of running it as a formula. Plain numbers such as `-5` are left alone. Turn it off when
  the file isn't meant for a spreadsheet.
- **XLSX keeps BIGINT and DECIMAL values as text**, so no digits are lost to Excel's 15-digit
  numbers. Excel marks those cells "number stored as text".
- XLSX cells hold at most 32,767 characters. Longer values are cut to fit, and the export says
  how many; export as CSV to keep them whole.

## Run a statement

⌘↵ runs the statement under the cursor. Before you run it, a bar in the gutter and a light tint mark
which statement that is; while it runs, the tint is stronger. A selection runs instead of the
statement under the cursor, and nothing is tinted. ⌘⇧↵ (or **Run all**) runs every statement in the
console.

## Transactions

The **Transaction mode** switch in the console toolbar has two settings:

- **Auto** (the default) commits each statement as it runs.
- **Manual** keeps your changes in a transaction until you choose **Commit** or **Roll back**.

The switch isn't there on a data source marked Read only.

While a transaction is open, a **Transaction open** badge with a running timer sits next to Commit and
Roll back. It shows any open transaction, including one you started by typing `BEGIN`. You can't
switch back to Auto until it ends. The connection of a console with an open transaction never closes
for being idle.

- **Closing the console** asks you to commit or roll back first. In a window that doesn't have the
  console, it tells you to commit or roll back from the window that has it.
- **Quitting Argus** asks first, then rolls every open transaction back.
- **Turning off the Databases beta** asks first, saying how many open transactions it rolls back.
- **Closing a window** doesn't end its transactions. They stay open, holding their locks, until you
  commit or roll them back from their console.
- **Grid changes** you submit while a transaction is open go into it, and are kept only when you
  commit. If the transaction has ended by then, nothing is saved.

On a data source marked prod, **Commit** always asks first, whether you click it or type `COMMIT`.
Roll back never asks, and neither do `ROLLBACK` and savepoints. `BEGIN` and `START TRANSACTION` ask
when a transaction is already open, or when an earlier write in the same run may have opened one,
because MySQL commits that one implicitly. When a run would commit an open transaction this way
(with `COMMIT`, `BEGIN`, a schema change such as `CREATE` or `ALTER`, `SET autocommit = 1` or
`LOCK TABLES`), the question says so.

A statement reads at most 500 rows at a time (**Load more** gets the next ones). While a transaction
is open, or behind an RDS Proxy, a statement that returns more is read to the end and the rest is
dropped, so the connection and its transaction stay. A very large read then takes longer, up to the
console timeout.

If the server rolls the transaction back itself, for example to break a deadlock, the failing
statement's error says so.

If the connection closes anyway, MySQL rolls the transaction back and a toast says so: "The
transaction on *data source* was rolled back because the connection closed." Stopping a running
query can close the connection too: when the server can't kill it (for example behind an RDS Proxy),
Argus closes the connection instead, which rolls the open transaction back. If the connection
closes while a Commit is running, the Commit may already have been applied, so the toast says
"The connection to *data source* closed during Commit. Check whether the changes were saved."
Check the data before you run it again.

If Argus itself crashes with a transaction open, MySQL rolls it back, and the next launch shows the
same toast once.

## Stored procedures (DELIMITER)

A `DELIMITER $$` line works as it does in the `mysql` client, so `CREATE PROCEDURE … END$$` runs as
one statement. `DELIMITER ;` restores the default. The delimiter can't contain a quote, a backtick
or a backslash. The `DELIMITER` line itself isn't sent to the server.

A `DELIMITER` line Argus can't use is marked in the editor, with a caption that says why. Until you
fix it, **Run all** runs nothing, and neither does ⌘↵ at or after that line. A selection has to hold
whole `DELIMITER` lines: one that starts or ends partway through such a line runs nothing.

## Agent access

Claude sessions in Argus can use a data source through the Argus MCP server. Set it per data source
under **Agent access** in its dialog:

- **Off** (the default): agents don't see the data source.
- **Read only**: agents can list schemas, describe tables and run statements that only read data.
- **Read and write**: agents can also change data and schema.

Rows an agent reads become part of that session's conversation, so open a data source to agents
only when that's fine.

- **Read only always wins.** On a data source marked Read only, agents can only read, whatever
  Agent access says.
- **Writes to a prod data source wait for your approval.** Each one shows an approval card with the
  full statement. Run arms after a short delay, so a stray click can't run it; Deny works at once.
  The agent waits until you run or deny it. A card left for 10 minutes expires, and the write is
  refused. If the data source changes or is busy after you approve, the write doesn't run, and a
  toast says so.
- **Writes to other data sources run at once.** On a data source that isn't marked prod, an agent
  write runs with no approval card.
- **Limits**: an agent gets at most 200 rows per statement, with long values cut, and a statement
  stops after 60 s. At most 4 agent statements run on one data source at a time.
- **History**: Argus keeps the last 500 agent statements of each data source and deletes them
  with the data source. For each one it records the SQL (cut at 10,000 characters), the outcome
  and any error text. It tries to mask passwords in the SQL, but masking is best-effort, so don't
  rely on it. A write that runs also shows a toast.

Agents reach Argus only from sessions started while **Let Claude sessions use Argus**
(Settings, Argus MCP) is on. A session learns its tools when it starts, so
turning that setting or the Databases beta on reaches a running session only after it restarts.
Turning either off refuses the session's database calls at once, though its tools stay listed
until it restarts. A change to Agent access applies to the next call, with no reconnect.
