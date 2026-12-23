# Contributing to Argus

How to set up a Mac to build and run Argus from source. Architecture, commands
and the release recipe live in [`CLAUDE.md`](CLAUDE.md); past problems and
their fixes in [`docs/solutions/`](docs/solutions/).

## Prerequisites

Argus builds on **macOS only** (Apple Silicon or Intel).

| Tool | Needed for | Install |
|---|---|---|
| **Node 24** (`.nvmrc`) | everything (CI runs this version) | a version manager that reads `.nvmrc`, e.g. `brew install fnm && fnm install` |
| **Go** (version in `daemon/go.mod`) | `argusd`, the session daemon, built by `npm run dev` | `brew install go` |
| **Xcode** (full app, not only the Command Line Tools) | the native terminal (Swift + SwiftTerm) and the node-gyp addon | Mac App Store |
| **Metal Toolchain** (Xcode 26+) | SwiftTerm compiles a Metal shader | `xcodebuild -downloadComponent MetalToolchain` |

Two shell settings matter:

- **Xcode selected as the developer directory.** If `xcode-select -p` prints
  `/Library/Developer/CommandLineTools`, there is no `metal` compiler. Either
  switch once with `sudo xcode-select -s /Applications/Xcode.app`, or prefix
  the commands with
  `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- **`NODE_ENV` not set to `production`.** With it, `npm install` skips
  devDependencies and the build fails. Run `unset NODE_ENV` first, or install
  with `npm install --include=dev`.

Newer Node and Swift versions than CI's work too: client tests on Node 25+
and `build-native` on Swift 6.4 are handled (see *Common errors* below).

## First run

```bash
npm install
npm run dev
```

`npm run dev` builds every workspace, the daemon and the native terminal, then
opens Electron. The first run takes a few minutes; later ones are faster.

The dev app runs **next to an installed Argus** without touching it: its own
port (5403, the installed app uses 5757), its own profile (`argus-dev`), daemon
socket and `argus-dev://` deep links. Settings start empty in the dev profile,
so an ngrok token or a remote password set in the installed app must be set
again there.

To try the phone view, enable the tunnel from the dev app and open its URL on
the phone (see [Remote access](site/features/remote.md)).

## Before you commit

```bash
npm run verify
```

It runs everything CI checks: lint, the packaging guard (`check:deps`), the
typecheck build, and the server, client and Electron tests. Green tests alone
are not enough: the packaging guard catches mistakes that only show up as a
DMG crashing at launch. More in [`CLAUDE.md`](CLAUDE.md#commands).

Commit subjects become the release changelog verbatim, so write them for users
(`feat: …`, `fix: …`).

## Common errors

| Error | Cause and fix |
|---|---|
| `go: command not found` (in `make -C daemon build`) | Go is missing: `brew install go`. |
| `unable to spawn process 'metal'` / `cannot execute tool 'metal' due to missing Metal Toolchain` | Install the Metal Toolchain and select Xcode (see *Prerequisites*). |
| `ArgusTerminal-Swift.h was not generated under …/arm64-apple-macosx/release` | Swift 6.4's default build system; `build-native` handles it. See [the write-up](docs/solutions/packaging/swiftpm-6-4-swiftbuild-native-layout-2026-12-23.md). |
| Client tests fail with `Cannot read properties of undefined (reading 'clear')` | Node 25+'s own `localStorage`; `vitest.config.ts` handles it. See [the write-up](docs/solutions/debugging/node-25-webstorage-shadows-jsdom-localstorage-2026-12-23.md). |
| TypeScript `Cannot find module …` right after a pull | New dependencies on `main`: run `npm install` again. |
| Build fails with missing dev tools (`tsc`, `vite`, `vitest` not found) | `NODE_ENV=production` in the shell: `unset NODE_ENV`, then `npm install`. |
