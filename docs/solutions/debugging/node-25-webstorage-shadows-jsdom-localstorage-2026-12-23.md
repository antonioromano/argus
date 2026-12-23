---
title: Client tests fail on Node 25+ — Node's localStorage shadows jsdom's
date: 2026-12-23
category: docs/solutions/debugging/
module: client
problem_type: configuration_bug
component: client/vitest.config.ts
severity: low
applies_when:
  - "Client tests fail with \"Cannot read properties of undefined (reading 'clear')\" on localStorage"
  - Running the tests on a Node newer than .nvmrc
  - "Vitest prints \"localStorage is not available because --localstorage-file was not provided\""
---

## Problem

On Node 26 (the repo pins 24 in `.nvmrc`), `npm test -w client` failed in
~17 files (Settings, Sidebar, ThemeContext, useChatViewMode, api, …), on a
clean `main`:

```
TypeError: Cannot read properties of undefined (reading 'clear')
 ❯ src/context/ThemeContext.test.tsx  localStorage.clear();
```

Node 25 enabled the Web Storage API by default, so Node now defines its own
global `localStorage`. With no `--localstorage-file` that global is
`undefined`, and it shadows the `localStorage` jsdom installs. Every test that
touches storage breaks. CI runs Node 24 and never saw it.

## Solution

`client/vitest.config.ts` passes `--no-experimental-webstorage` to the test
workers (`test.execArgv`), only when the running Node is 25 or newer. jsdom's
`localStorage` is used again; on Node 24 and CI nothing changes.

Verified on Node 26.14: the full client suite passes with no flags or
environment variables set by hand.

## Notes

- Equivalent one-off workaround without the config:
  `NODE_OPTIONS=--no-experimental-webstorage npm test -w client`.
- If a later Node drops the `experimental` spelling, `--no-webstorage` is the
  same switch (Node 26 accepts both).
