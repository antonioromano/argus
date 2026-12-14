---
title: Databases
permalink: /beta/database/
---

# Databases

Browse and edit MySQL databases next to your sessions, with passwords kept in the Keychain.

## How to use

Sidebar, then Databases, then the plus button.

## Before you turn it on

- MySQL only.
- This Mac only, not over the tunnel.

## Enable it

Settings, Beta features, then switch on "Databases".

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
