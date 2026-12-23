---
title: Swift 6.4 default build system breaks build-native ("ArgusTerminal-Swift.h was not generated")
date: 2026-12-23
category: docs/solutions/packaging/
module: build
problem_type: build_error
component: scripts/build-native.mjs, native/addon/binding.gyp
severity: medium
applies_when:
  - "`npm run dev` or `npm run build:native` fails with \"ArgusTerminal-Swift.h was not generated under …/arm64-apple-macosx/release\""
  - Upgrading Xcode / the Swift toolchain on a dev machine or the CI runner
  - SwiftPM drops `--build-system native`
---

## Problem

On Xcode 26.4+ (Swift 6.4), `npm run dev` stopped at the native terminal step:

```
Error: [build-native] ArgusTerminal-Swift.h was not generated under
…/native/ArgusTerminal/.build/arm64-apple-macosx/release. ArgusTerminal.build contains: (missing)
```

The Swift build itself succeeded. Swift 6.4 made the new **`swiftbuild`** build
system SwiftPM's default (`swift build --help`: `--build-system … (default:
swiftbuild)`). It writes its outputs to `.build/out/Products/Release/` and
`.build/out/Intermediates.noindex/…`, and creates no
`.build/<arch>-apple-macosx/release/` directory at all. Everything downstream
relies on that per-arch directory:

- `ensureSwiftHeader()` searches it for `ArgusTerminal-Swift.h`;
- `binding.gyp` takes its include dir and `-L` path from it;
- the staging step copies `libArgusTerminal.dylib` from it.

## Solution

`scripts/build-native.mjs` reads `swift build --help` once. When the default is
`swiftbuild`, it adds `--build-system native` to every `swift build`, which
restores the per-arch layout. Older toolchains (CI's macos-15 runner) report
another default, get no extra flag, and run the exact command they always ran.

Verified on Swift 6.4.4 from a clean `.build/arm64-apple-macosx`:
`npm run build:native -- --arch=arm64` builds, links the addon and stages
`electron/resources/native-terminal/arm64/`.

Two related setup steps on a fresh Xcode 26 machine, neither a repo change:

- SwiftTerm compiles a Metal shader. Without the Metal Toolchain the build fails
  with `unable to spawn process 'metal'`: run
  `xcodebuild -downloadComponent MetalToolchain`.
- If `xcode-select -p` points at the Command Line Tools, they have no `metal`:
  run with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` (or
  `sudo xcode-select -s /Applications/Xcode.app`).

## When this stops working

`--build-system native` is deprecated in Swift 6.4 and prints a warning. Once
SwiftPM removes it, move the three consumers above off the hard-coded
`<arch>-apple-macosx/release` path: resolve it with
`swift build -c release --arch <arch> --show-bin-path`, and find the header
under `.build/out/Intermediates.noindex/`. `swiftbuild`'s
`Products/Release` is **not** per-arch, so each arch's dylib must be copied
out before the next arch builds (the staging loop already does this).
