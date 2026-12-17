// electron-builder configuration.
//
// Signing is conditional on a Developer ID certificate being available in the
// environment (CSC_LINK = base64 .p12, CSC_KEY_PASSWORD = its password). When
// present, the bundle is signed with the hardened runtime and notarized so
// macOS will trust it on every Mac — a prerequisite for the OS to deliver
// native notifications. When absent (local dev, forks without secrets), we fall
// back to the previous ad-hoc signature via electron/afterPack.cjs so the app
// still loads. This keeps releases working before the cert/secrets are added.

const hasSigningCert = !!process.env.CSC_LINK;

// Notarization needs either an App Store Connect API key or an Apple ID +
// app-specific password. electron-builder reads these from env automatically;
// we only flip `notarize` on when one of the credential sets is present.
const canNotarize =
  hasSigningCert &&
  (!!process.env.APPLE_API_KEY ||
    (!!process.env.APPLE_ID && !!process.env.APPLE_APP_SPECIFIC_PASSWORD));

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.antonio.argus',
  productName: 'Argus',
  // Custom URL scheme so a clicked notification can deep-link the session id back
  // into the app. terminal-notifier's click runs `open argus://notif/<id>`, which
  // activates Argus and fires the main-process `open-url` handler. electron-builder
  // writes the matching CFBundleURLTypes into Info.plist.
  protocols: [{ name: 'Argus', schemes: ['argus'] }],
  files: [
    'electron/dist/**',
    'server/dist/**',
    'client/dist/**',
    'shared/dist/**',
    'node_modules/**',
    // ssh2's optional crypto binding is built for the system Node at `npm
    // install` and is ABI-incompatible with Electron; without it ssh2 falls
    // back to its pure-JS crypto.
    '!node_modules/ssh2/lib/protocol/crypto/build{,/**}',
    'package.json',
  ],
  // The ripgrep binary (server symbol search) ships inside @vscode/ripgrep's
  // per-platform package. Unpack it from the asar so it stays executable; the
  // server rewrites rgPath app.asar → app.asar.unpacked at runtime (see
  // server/src/utils/ripgrep.ts). grep is the fallback when it can't run.
  //
  // The renderer bundle is unpacked too, and the server serves it from
  // app.asar.unpacked (server/src/utils/clientDist.ts). Electron opens a packed
  // file by copying it once to $TMPDIR and caching that path for the life of
  // the process. macOS purges $TMPDIR files left untouched for ~3 days, so
  // after a few days of uptime index.html 404'd and every new window or
  // reload showed {"error":"Bad request"}.
  asarUnpack: ['**/node_modules/@vscode/ripgrep*/**', 'client/dist/**'],
  extraResources: [
    {
      from: 'electron/resources/tmux',
      to: 'tmux',
      filter: ['**/*'],
    },
    // Developer-ID-independent notification delivery for ad-hoc builds (see
    // electron/resources/terminal-notifier/README.md). afterPack.cjs excludes
    // this bundle from the ad-hoc deep re-sign to keep its signature stable.
    {
      from: 'electron/resources/terminal-notifier',
      to: 'terminal-notifier',
      filter: ['**/*'],
    },
    // Native agent-signal transport script (plan 2026-07-22-001). Resolved at
    // runtime as resourcesPath/bin/argus-signal (see resolveSignalBin). A POSIX
    // sh script — interpreted, not a Mach-O binary — so it needs no code-signing;
    // afterPack's ad-hoc binary re-sign leaves it alone.
    {
      from: 'resources/bin',
      to: 'bin',
      filter: ['argus-signal'],
    },
    // Plain Shell zsh integration: bundled zsh-autosuggestions (MIT) + its
    // license. Resolved at runtime as resourcesPath/shell-integration (see
    // server/src/services/shellIntegration.ts resolveAutosuggest). Plain text
    // sourced by zsh — nothing to sign.
    {
      from: 'resources/shell-integration',
      to: 'shell-integration',
      filter: ['zsh-autosuggestions.zsh', 'LICENSE-zsh-autosuggestions'],
    },
    // argusd pty-host daemon (plan 2026-07-22-003), built per-arch by
    // `make -C daemon build`. Resolved at runtime as
    // resourcesPath/argusd/argusd-${process.arch}. A Mach-O binary, so it stays
    // in the bundle for afterPack's ad-hoc --deep sign (like tmux, not stashed).
    {
      from: 'electron/resources/argusd',
      to: 'argusd',
      filter: ['argusd-*'],
    },
    // Native terminal engine addon + Swift dylib (Phase 3 packaging), built
    // per-arch by `npm run build:native` (scripts/build-native.mjs) into
    // electron/resources/native-terminal/<arch>/. Shipped via extraResources
    // rather than app.asar so the .node's dlopen and the dylib's @loader_path
    // rpath (binding.gyp) both resolve against plain files on disk — an asar
    // archive can't be dlopen'd directly. Resolved at runtime as
    // resourcesPath/native-terminal/${process.arch}/argus_native_terminal.node
    // (see loadNativeTerminalAddon in electron/src/main.ts). Both files are
    // Mach-O, so they stay in the bundle for afterPack's ad-hoc --deep sign
    // (like tmux/argusd, not stashed).
    {
      from: 'electron/resources/native-terminal',
      to: 'native-terminal',
      filter: ['**/*'],
    },
    // Keychain addon for Databases secrets, built per-arch by the same
    // `npm run build:native` into electron/resources/native-vault/<arch>/.
    // extraResources for the same dlopen reason; resolved at runtime as
    // resourcesPath/native-vault/${process.arch}/argus_vault.node
    // (see resolveKeychainAddonPath in electron/src/main.ts).
    {
      from: 'electron/resources/native-vault',
      to: 'native-vault',
      filter: ['**/*'],
    },
    // Layered macOS 26 app icon (Default / Dark / Tinted / Clear), compiled
    // from electron/assets/Argus.icon by `npm run build:icon` and committed.
    // Lands at Contents/Resources/Assets.car, where CFBundleIconName (below)
    // points the system. Plain data — codesign seals it like any resource.
    {
      from: 'electron/assets/Assets.car',
      to: 'Assets.car',
    },
  ],
  mac: {
    category: 'public.app-category.developer-tools',
    target: [{ target: 'dmg', arch: ['arm64', 'x64'] }],
    // Fallback .icns (CFBundleIconFile), rendered by actool from the same
    // Argus.icon layers (`npm run build:icon`). Shown by anything that can't
    // read the Assets.car catalog; on macOS 26 the system prefers
    // CFBundleIconName so the Dark appearance gets the amber glyph instead of
    // black-on-black.
    icon: 'electron/assets/Argus.icns',
    extendInfo: {
      // Must match the Argus.icon basename (scripts/build-icon.mjs ICON_NAME).
      CFBundleIconName: 'Argus',
    },
    // null forces ad-hoc; undefined lets electron-builder pick the imported
    // Developer ID Application identity from the temp keychain.
    identity: hasSigningCert ? undefined : null,
    hardenedRuntime: hasSigningCert,
    gatekeeperAssess: false,
    ...(hasSigningCert
      ? {
          entitlements: 'electron/entitlements.mac.plist',
          entitlementsInherit: 'electron/entitlements.mac.plist',
        }
      : {}),
    notarize: canNotarize,
  },
  dmg: {
    title: 'Argus ${arch}',
    background: null,
    icon: null,
    writeUpdateInfo: false,
    // The app is ad-hoc signed, so a DMG download is blocked on first launch.
    // "Read Me First.txt" sits under the drag pair and walks through the free
    // System Settings → Privacy & Security → Open Anyway path (plan 009 D2).
    // release.yml asserts it is in the image.
    window: { width: 540, height: 380 },
    contents: [
      { x: 130, y: 150, type: 'file' },
      { x: 410, y: 150, type: 'link', path: '/Applications' },
      { x: 270, y: 300, type: 'file', path: 'electron/resources/dmg/Read Me First.txt' },
    ],
  },
  // Electron fuses are flipped in electron/afterPack.cjs via @electron/fuses
  // (the `electronFuses` config key needs electron-builder 26; this repo is on
  // 25.1.8): RunAsNode, EnableNodeCliInspectArguments and
  // EnableNodeOptionsEnvironmentVariable off; EnableCookieEncryption,
  // OnlyLoadAppFromAsar and EnableEmbeddedAsarIntegrityValidation on. The last
  // two depend on the Info.plist ElectronAsarIntegrity hash eb writes after
  // packing the asar — see the note in afterPack.cjs.
  // afterPack ad-hoc re-signs ONLY in the unsigned fallback (it no-ops when a
  // real signing pass runs, so it can't clobber the Developer ID signature).
  afterPack: 'electron/afterPack.cjs',
};
