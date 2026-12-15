#!/usr/bin/env node
// Guard against the packaged-app missing-dependency class of release breakage
// (v0.21.0 node-pty helper, v0.21.1 @xterm/addon-serialize, latent @vscode/ripgrep,
// v0.22.5 a *value* import of @argus/shared from server code).
//
// electron-builder prunes `node_modules/**` down to the dependency tree of the
// ROOT package.json — a runtime dep declared only in server/package.json gets
// hoisted into node_modules (so dev works) but EXCLUDED from app.asar, and the
// packaged app crashes with ERR_MODULE_NOT_FOUND at launch (or silently loses a
// feature when the import is lazy). Invariant: every server runtime dep must
// also be declared in root dependencies. Workspace packages (@argus/*) are
// exempt from that check — but only because server code must never import them
// at RUNTIME: the asar ships `shared/dist/` at a path no bare specifier can
// resolve (there is no `node_modules/@argus/shared` inside it), so `import type`
// erases fine while a value import kills the app at launch. Check 2 enforces
// that, and check 3 keeps the values duplicated across the boundary in sync —
// scalars (SESSION_NAME_MAX) and object literals (DEFAULT_CONFIG) alike.
//
// Run: `npm run check:deps` (wired into CI and package:mac).

import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(path.join(repoRoot, p), 'utf8'));

const rootDeps = new Set(Object.keys(read('package.json').dependencies ?? {}));
const serverDeps = Object.keys(read('server/package.json').dependencies ?? {});

const missing = serverDeps.filter((d) => !d.startsWith('@argus/') && !rootDeps.has(d));

if (missing.length > 0) {
  console.error('✖ dep-sync: server runtime deps missing from ROOT package.json:');
  for (const d of missing) console.error(`    ${d}`);
  console.error(
    '\n  The packaged app bundles only root dependencies into app.asar.\n' +
      '  Add each package to the root package.json "dependencies" (same version)\n' +
      '  and run `npm install` to update the lockfile.',
  );
  process.exit(1);
}

console.log(`✔ dep-sync: all ${serverDeps.length} server runtime deps present in root package.json`);

// ---------------------------------------------------------------------------
// Check 1b: every package the packaged server or main process imports is a ROOT dependency.
// ---------------------------------------------------------------------------
// Check 1 trusts server/package.json; a dep declared only at the root (exceljs, loaded lazily with
// `import('exceljs')` for XLSX export) or not declared anywhere (hoisted from another package)
// slips past it. Scan the shipped sources instead: each static or dynamic bare import that isn't
// a Node builtin, `electron` or a workspace package must be in root "dependencies", or the
// packaged app throws ERR_MODULE_NOT_FOUND the first time that code runs.

const { builtinModules } = await import('node:module');
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
/** `import … from 'x'`, `export … from 'x'`, `import 'x'` and `import('x')`; type-only imports erase. */
const BARE_IMPORT = /(?:^|[;\s])(?:import\s+(?!type\b)(?:[^;'"]*?\sfrom\s*)?|export\s+(?!type\b)[^;'"]*?\sfrom\s*|import\s*\(\s*)['"]([^'"./][^'"]*)['"]/g;
const packageOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

function shippedTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(path.join(repoRoot, dir))) {
    const rel = path.join(dir, entry);
    if (statSync(path.join(repoRoot, rel)).isDirectory()) out.push(...shippedTsFiles(rel));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(rel);
  }
  return out;
}

const unbundled = [];
for (const file of ['server/src', 'electron/src'].flatMap(shippedTsFiles)) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, spec] of src.matchAll(BARE_IMPORT)) {
    const pkg = packageOf(spec);
    if (BUILTINS.has(spec) || BUILTINS.has(pkg) || pkg === 'electron' || pkg.startsWith('@argus/')) continue;
    if (!rootDeps.has(pkg)) unbundled.push(`${file}: '${spec}'`);
  }
}

if (unbundled.length > 0) {
  console.error('✖ dep-sync: shipped code imports packages missing from ROOT package.json dependencies:');
  for (const u of unbundled) console.error(`    ${u}`);
  console.error('\n  electron-builder bundles only root dependencies into app.asar. Add each package there.');
  process.exit(1);
}

console.log('✔ dep-sync: every package server/src + electron/src import is a root dependency (exceljs included)');

// ---------------------------------------------------------------------------
// Check 2: no runtime (value) imports of a workspace package from packaged code.
// ---------------------------------------------------------------------------

/** Every .ts file under a directory, tests included. */
function tsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(path.join(repoRoot, dir))) {
    const rel = path.join(dir, entry);
    if (statSync(path.join(repoRoot, rel)).isDirectory()) out.push(...tsFiles(rel));
    else if (entry.endsWith('.ts')) out.push(rel);
  }
  return out;
}

// `import type { … } from '@argus/x'` and `import { type A } from '@argus/x'`
// erase at compile time; anything else emits a runtime require of the package.
// `[^;]` keeps a match inside one statement, so a preceding `import path from
// 'path';` can never be swallowed into this one's clause.
const VALUE_IMPORT = /import\s+(?!type\b)([^;]*?)\s*from\s*['"](@argus\/[^'"]+)['"]/g;

// Both trees are loaded from inside app.asar at runtime, so both are subject to
// the same resolution limit. electron/src is type-only today; keep it that way.
const PACKAGED_TREES = ['server/src', 'electron/src'];

const offenders = [];
for (const file of PACKAGED_TREES.flatMap(tsFiles)) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  for (const [, clause, pkg] of src.matchAll(VALUE_IMPORT)) {
    // A brace clause whose every specifier is `type X` is still type-only.
    const specifiers = clause.replace(/[{}]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
    const allTypeOnly = specifiers.length > 0 && specifiers.every((s) => s.startsWith('type '));
    if (!allTypeOnly) offenders.push({ file, pkg, clause: clause.replace(/\s+/g, ' ').trim() });
  }
}

if (offenders.length > 0) {
  console.error('✖ dep-sync: packaged code imports a workspace package at RUNTIME:');
  for (const o of offenders) console.error(`    ${o.file}: import ${o.clause} from '${o.pkg}'`);
  console.error(
    '\n  The packaged app cannot resolve `@argus/*` bare specifiers — app.asar has\n' +
      '  no node_modules/@argus, so the app dies at launch with ERR_MODULE_NOT_FOUND\n' +
      '  (shipped broken in v0.22.5). Use `import type` only, and duplicate any value\n' +
      '  you need into server/src/constants/ (check 3 keeps the copies in sync).',
  );
  process.exit(1);
}

console.log(`✔ dep-sync: ${PACKAGED_TREES.join(' + ')} import no workspace package at runtime`);

// ---------------------------------------------------------------------------
// Check 3: values duplicated across the server/shared boundary agree.
// ---------------------------------------------------------------------------

/** Read `export const NAME = <number | 'string'>` out of a TS source file. */
function constValue(file, name) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  const num = src.match(new RegExp(`export const ${name}\\s*=\\s*(\\d+)`));
  if (num) return Number(num[1]);
  const str = src.match(new RegExp(`export const ${name}\\s*=\\s*'([^']*)'`));
  return str ? str[1] : null;
}

const DUPLICATED_CONSTS = [
  { name: 'SESSION_NAME_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/session.ts' },
  { name: 'SESSION_EMOJI_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/sessionIdentity.ts' },
  { name: 'INSPECTOR_WIDTH_MIN', shared: 'shared/src/types.ts', server: 'server/src/constants/inspector.ts' },
  { name: 'INSPECTOR_WIDTH_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/inspector.ts' },
  { name: 'MAIN_WINDOW_ID', shared: 'shared/src/types.ts', server: 'server/src/constants/windows.ts' },
  { name: 'SHELL_AGENT_ID', shared: 'shared/src/types.ts', server: 'server/src/constants/agents.ts' },
  { name: 'BROADCAST_MAX_TEXT', shared: 'shared/src/types.ts', server: 'server/src/constants/broadcast.ts' },
  { name: 'BROADCAST_MAX_TARGETS', shared: 'shared/src/types.ts', server: 'server/src/constants/broadcast.ts' },
  { name: 'TEMPLATE_MAX_SPECS', shared: 'shared/src/types.ts', server: 'server/src/constants/templates.ts' },
  { name: 'TEMPLATE_PROMPT_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/templates.ts' },
  { name: 'TEMPLATE_NAME_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/templates.ts' },
  { name: 'CHAIN_PROMPT_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/chains.ts' },
  { name: 'PROFILE_NAME_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/profiles.ts' },
  { name: 'PROFILE_AVATAR_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/profiles.ts' },
  { name: 'TILE_QUICK_ACTIONS_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/tileActions.ts' },
  { name: 'PROFILE_MAX', shared: 'shared/src/types.ts', server: 'server/src/constants/profiles.ts' },
  { name: 'CHAIN_MAX_FIRES_PER_HOUR', shared: 'shared/src/types.ts', server: 'server/src/constants/chains.ts' },
  { name: 'CHAIN_GLOBAL_MAX_FIRES_PER_HOUR', shared: 'shared/src/types.ts', server: 'server/src/constants/chains.ts' },
  // Renderer ↔ Electron main: main cannot import renderer code either.
  { name: 'TERMINAL_SCROLLBACK', shared: 'client/src/constants/terminal.ts', server: 'electron/src/nativeTerminal/constants.ts' },
  { name: 'DOCS_URL', shared: 'client/src/constants/docs.ts', server: 'electron/src/helpLinks.ts' },
  // Approval cards arm Run this long; main refuses an earlier DB write approve.
  { name: 'START_DELAY_MS', shared: 'client/src/app/ui/useArming.ts', server: 'electron/src/dbWriteGate.ts' },
  { name: 'NO_SUCH_PENDING_WRITE', shared: 'client/src/hooks/useDbWriteApprovals.ts', server: 'electron/src/dbWriteGate.ts' },
  // Databases console: the renderer refuses a run past the server's limits with the server's words.
  { name: 'MAX_STATEMENTS_PER_RUN', shared: 'client/src/app/database/sqlStatements.ts', server: 'server/src/services/db/limits.ts' },
  { name: 'CONSOLE_TEXT_MAX_BYTES', shared: 'client/src/app/database/sqlStatements.ts', server: 'server/src/services/db/limits.ts' },
  { name: 'RUN_STATEMENTS_MAX_BYTES', shared: 'client/src/app/database/sqlStatements.ts', server: 'server/src/services/db/limits.ts' },
  // Databases export: the sheet points to Whole result before a rows body would hit the route's limit.
  { name: 'EXPORT_BODY_MAX_BYTES', shared: 'client/src/app/database/useDbExport.ts', server: 'server/src/services/db/limits.ts' },
  // The export sheet refuses a delimiter with the server's own words.
  { name: 'DELIMITER_MESSAGE', shared: 'client/src/app/database/useDbExport.ts', server: 'server/src/services/db/export/writers.ts' },
  // Grid Submit refuses past the server's limit before sending.
  { name: 'MAX_CHANGES_PER_SUBMIT', shared: 'client/src/app/database/editModel.ts', server: 'server/src/services/db/limits.ts' },
  // A table tab's filter field stops at the server's limit.
  { name: 'FILTER_MAX_CHARS', shared: 'client/src/app/database/runStore.ts', server: 'server/src/services/db/limits.ts' },
  // Copy quotes identifiers with a copy of the server's quoteIdent.
  { name: 'MAX_IDENT_CHARS', shared: 'client/src/app/database/copyFormats.ts', server: 'server/src/services/db/classify.ts' },
  // The renderer-only Databases gate: the header the window sends and the server reads.
  { name: 'DB_SECRET_HEADER', shared: 'client/src/services/api.ts', server: 'server/src/middleware/dbRendererGate.ts' },
];

/** Read `[export ]const NAME = /…/flags;` out of a TS source file, as its literal text. */
function regexLiteral(file, name) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  const m = src.match(new RegExp(`(?:export )?const ${name}\\s*=\\s*(/.+/[a-z]*);`));
  return m ? m[1] : null;
}

// The settings import preview flags what the server will refuse with copies of
// its validation patterns; the server stays the authority, but the preview must
// not promise what the PUT then rejects (or block what it accepts).
const DUPLICATED_REGEXES = [
  { name: 'FLAG_PATTERN', shared: 'client/src/settings-backup/parseSettingsFile.ts', server: 'server/src/routes/config.ts' },
  { name: 'COMMAND_PATTERN', shared: 'client/src/settings-backup/parseSettingsFile.ts', server: 'server/src/routes/config.ts' },
  // Databases: an export writes the same SQL as Copy (shared/test-fixtures/db-copy-export-parity.json pins the rest).
  { name: 'NUMBER_LITERAL', shared: 'client/src/app/database/copyFormats.ts', server: 'server/src/services/db/export/writers.ts' },
  // Grid editing: the renderer shows read-only (or refuses the value) where planChangeset would refuse.
  { name: 'BINARY_TYPE_RE', shared: 'client/src/app/database/editability.ts', server: 'server/src/services/db/cellValue.ts' },
  { name: 'TRANSACTIONAL_ENGINE_RE', shared: 'client/src/app/database/editability.ts', server: 'server/src/services/db/changeset.ts' },
  { name: 'LONE_SURROGATE', shared: 'client/src/app/database/editModel.ts', server: 'server/src/services/db/changeset.ts' },
];

/** `[export ]function NAME(…) { … }` out of a TS source file, braces balanced, whitespace collapsed. */
function functionSource(file, name) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  const m = new RegExp(`(?:export )?function ${name}\\s*\\(`).exec(src);
  if (!m) return null;
  const open = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) {
      return src.slice(m.index, i + 1).replace(/^export /, '').replace(/\s+/g, ' ');
    }
  }
  return null;
}

// Functions copied across the boundary: the renderer's check must accept exactly what the server does.
const DUPLICATED_FUNCTIONS = [
  { name: 'validDelimiters', shared: 'client/src/app/database/useDbExport.ts', server: 'server/src/services/db/export/writers.ts' },
  // The data source sheet asks before a save the server will reconnect for (pending grid edits are dropped).
  { name: 'canonical', shared: 'client/src/app/database/dataSourceForm.ts', server: 'server/src/routes/databases.ts' },
  { name: 'needsReconnect', shared: 'client/src/app/database/dataSourceForm.ts', server: 'server/src/routes/databases.ts' },
  // The sheet asks for a secret before a test the server won't pair a saved one with (G3).
  { name: 'sameSshKeyTarget', shared: 'client/src/app/database/dataSourceForm.ts', server: 'server/src/routes/databases.ts' },
  { name: 'sameTarget', shared: 'client/src/app/database/dataSourceForm.ts', server: 'server/src/routes/databases.ts' },
];

const functionDrift = DUPLICATED_FUNCTIONS.filter((f) => {
  const a = functionSource(f.shared, f.name);
  const b = functionSource(f.server, f.name);
  return a === null || b === null || a !== b;
}).map((f) => `${f.name}: ${f.shared} and ${f.server} differ (or one is missing)`);

const regexDrift = DUPLICATED_REGEXES.filter((r) => {
  const a = regexLiteral(r.shared, r.name);
  const b = regexLiteral(r.server, r.name);
  return a === null || b === null || a !== b;
}).map((r) => `${r.name}: ${r.shared}=${regexLiteral(r.shared, r.name)} vs ${r.server}=${regexLiteral(r.server, r.name)}`);

const drifted = [...functionDrift, ...regexDrift, ...DUPLICATED_CONSTS.filter((c) => {
  const a = constValue(c.shared, c.name);
  const b = constValue(c.server, c.name);
  return a === null || b === null || a !== b;
}).map((c) => `${c.name}: ${c.shared}=${constValue(c.shared, c.name)} vs ${c.server}=${constValue(c.server, c.name)}`)];

if (drifted.length > 0) {
  console.error('✖ dep-sync: constant duplicated across the server/shared boundary has drifted:');
  for (const d of drifted) console.error(`    ${d}`);
  console.error('\n  Server code cannot import these at runtime, so both copies must be edited together.');
  process.exit(1);
}

console.log(`✔ dep-sync: ${DUPLICATED_CONSTS.length + DUPLICATED_REGEXES.length + DUPLICATED_FUNCTIONS.length} cross-boundary constant(s) in sync`);

/**
 * Read `export const NAME[: Type] = { … }` out of a TS source file and return
 * its top-level entries as sorted `key: value` strings.
 *
 * Braces are balanced rather than regex-matched so a nested object or array
 * value cannot end the literal early, and entries are split at depth 0 for the
 * same reason. Sorted, so a re-ordered copy is not reported as drift — only a
 * key or a value actually differing is.
 */
function objectEntries(file, name) {
  const src = readFileSync(path.join(repoRoot, file), 'utf8');
  // An object literal `= { … }` or an array literal `= [ … ]`.
  const m = new RegExp(`export const ${name}\\b[^=]*=\\s*([\\{\\[])`).exec(src);
  if (!m) return null;

  const open = m.index + m[0].length - 1;
  const [o, c] = m[1] === '{' ? ['{', '}'] : ['[', ']'];
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === o) depth++;
    else if (src[i] === c && --depth === 0) { end = i; break; }
  }
  if (end === -1) return null;

  const body = src.slice(open + 1, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
    .replace(/\/\/[^\n]*/g, '');          // line comments

  const entries = [];
  let buf = '';
  depth = 0;
  for (const ch of body) {
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { entries.push(buf); buf = ''; continue; }
    buf += ch;
  }
  entries.push(buf);

  return entries
    .map((e) => e.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .sort();
}

const DUPLICATED_OBJECTS = [
  { name: 'DEFAULT_CONFIG', shared: 'shared/src/types.ts', server: 'server/src/persistence/ConfigStore.ts' },
  { name: 'AUTO_APPROVAL_TOOLS', shared: 'shared/src/types.ts', server: 'server/src/constants/autoApproval.ts' },
  { name: 'SESSION_COLOR_KEYS', shared: 'shared/src/types.ts', server: 'server/src/constants/sessionIdentity.ts' },
  { name: 'PROFILE_CONFIG_KEYS', shared: 'shared/src/types.ts', server: 'server/src/constants/profiles.ts' },
];

const objectDrift = [];
for (const o of DUPLICATED_OBJECTS) {
  const a = objectEntries(o.shared, o.name);
  const b = objectEntries(o.server, o.name);
  if (!a || !b) {
    objectDrift.push(`${o.name}: not found in ${!a ? o.shared : o.server}`);
    continue;
  }
  const onlyShared = a.filter((e) => !b.includes(e));
  const onlyServer = b.filter((e) => !a.includes(e));
  if (onlyShared.length > 0 || onlyServer.length > 0) {
    objectDrift.push(
      `${o.name}:\n` +
        onlyShared.map((e) => `        only in ${o.shared}:  ${e}`).join('\n') +
        (onlyShared.length && onlyServer.length ? '\n' : '') +
        onlyServer.map((e) => `        only in ${o.server}:  ${e}`).join('\n'),
    );
  }
}

if (objectDrift.length > 0) {
  console.error('✖ dep-sync: object duplicated across the server/shared boundary has drifted:');
  for (const d of objectDrift) console.error(`    ${d}`);
  console.error(
    '\n  The server keeps its own DEFAULT_CONFIG literal because server code may not\n' +
      '  import a value from @argus/shared; the renderer diffs live config against the\n' +
      '  shared copy to mark modified settings. Edit both, or Settings mismarks values.',
  );
  process.exit(1);
}

console.log(`✔ dep-sync: ${DUPLICATED_OBJECTS.length} cross-boundary object(s) in sync`);

// ---------------------------------------------------------------------------
// Check 4: the @xterm/headless postinstall patch is actually applied.
// ---------------------------------------------------------------------------
// scripts/postinstall.js backports two crash guards into @xterm/headless 6.0.x
// (an uncaught throw in xterm's write timer kills the whole server). The patch
// is silent on mismatch, so a skipped postinstall (`--ignore-scripts`, a cached
// node_modules, a minifier change) ships an app that crashes on odd escape
// sequences. Fail when a bundle on 6.0.x lacks a patch's marker.

const { PATCHES, BUNDLES, PKG_DIR } = await import('./patch-xterm-headless.mjs');
const headlessDir = path.join(repoRoot, PKG_DIR);
let headlessVersion = null;
try {
  headlessVersion = JSON.parse(readFileSync(path.join(headlessDir, 'package.json'), 'utf8')).version;
} catch {
  /* not installed in this tree */
}

if (headlessVersion && /^6\.0\./.test(headlessVersion)) {
  const unpatched = [];
  for (const rel of BUNDLES) {
    let src;
    try {
      src = readFileSync(path.join(headlessDir, rel), 'utf8');
    } catch {
      continue;
    }
    for (const { name, marker } of PATCHES) {
      if (!marker.test(src)) unpatched.push(`${rel}: ${name}`);
    }
  }
  if (unpatched.length > 0) {
    console.error(`✖ dep-sync: @xterm/headless ${headlessVersion} is missing its postinstall patch:`);
    for (const u of unpatched) console.error(`    ${u}`);
    console.error(
      '\n  Run `node scripts/postinstall.js` (or `npm install` without --ignore-scripts).\n' +
        '  If the bundle layout changed, update scripts/patch-xterm-headless.mjs.',
    );
    process.exit(1);
  }
  console.log(`✔ dep-sync: @xterm/headless ${headlessVersion} patches applied`);
} else {
  console.log('✔ dep-sync: @xterm/headless patch not applicable (not 6.0.x or not installed)');
}

// ---------------------------------------------------------------------------
// Check 5: ssh2 ships without native code.
// ---------------------------------------------------------------------------
// ssh2 (Databases SSH tunnel) has two optional native pieces, both built for the
// system Node at `npm install` and ABI-incompatible with Electron:
//  - `cpu-features`: the root `overrides` entry (`file:./scripts/stubs/cpu-features`)
//    only keeps npm from downloading and building the real package. npm resolves
//    that `file:` path from ssh2's own folder, so the lockfile's `resolved`
//    (node_modules/ssh2/scripts/stubs/cpu-features) points at a path that does not
//    exist and npm leaves a dangling `node_modules/cpu-features` link to it;
//    scripts/postinstall.js removes that link. A symlink out of the tree is what
//    electron-builder can ship dangling (ruling G11), so at either place ssh2 can
//    load it from (the root, or ssh2's own node_modules) only "absent" or a real
//    directory holding the stub passes.
//  - lib/protocol/crypto/build: excluded from app.asar in electron-builder's
//    `files`, AFTER 'node_modules/**' (a later include would bring it back).
// ssh2 wraps both in try/catch and falls back to pure JS.

const { lstatSync } = await import('node:fs');
const { createRequire } = await import('node:module');
const SSH2_BINDING_EXCLUSION = '!node_modules/ssh2/lib/protocol/crypto/build{,/**}';
const STUB_VERSION = '0.0.0-argus-stub';

const ssh2Problems = [];
if (!rootDeps.has('ssh2')) {
  ssh2Problems.push('ssh2 is not in ROOT package.json "dependencies" (the packaged app would not bundle it)');
}

let cpuFound = false;
for (const rel of ['node_modules/cpu-features', 'node_modules/ssh2/node_modules/cpu-features']) {
  const dir = path.join(repoRoot, rel);
  let stat = null;
  try {
    stat = lstatSync(dir);
  } catch {
    continue; /* absent: ssh2 runs without it */
  }
  cpuFound = true;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    ssh2Problems.push(
      `${rel} is a symlink (or not a directory); electron-builder can ship it dangling.\n` +
        '      Run `node scripts/postinstall.js` (or `npm install` without --ignore-scripts) to remove it.',
    );
    continue;
  }
  let version = null;
  try {
    version = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  } catch {
    /* unreadable: reported below */
  }
  if (version !== STUB_VERSION) {
    ssh2Problems.push(
      `${rel} is version ${version}, not the stub ${STUB_VERSION}: its native addon would ship.\n` +
        '      Keep the root "overrides" entry for cpu-features, delete the folder and run `npm install`.',
    );
  }
}

const builderConfig = createRequire(import.meta.url)(path.join(repoRoot, 'electron-builder.config.cjs'));
const builderFiles = Array.isArray(builderConfig.files) ? builderConfig.files : [];
const exclusionAt = builderFiles.lastIndexOf(SSH2_BINDING_EXCLUSION);
const includeAt = builderFiles.lastIndexOf('node_modules/**');
if (exclusionAt === -1) {
  ssh2Problems.push(
    `electron-builder.config.cjs "files" lacks '${SSH2_BINDING_EXCLUSION}': ssh2's Node-ABI binding would ship.`,
  );
} else if (includeAt === -1 || exclusionAt < includeAt) {
  ssh2Problems.push(
    `electron-builder.config.cjs "files" has '${SSH2_BINDING_EXCLUSION}' before 'node_modules/**' (or no such include):\n` +
      "      patterns apply in order, so a later include brings ssh2's Node-ABI binding back. Move the exclusion after it.",
  );
}

if (ssh2Problems.length > 0) {
  console.error('✖ dep-sync: ssh2 would ship native code the packaged app cannot load:');
  for (const p of ssh2Problems) console.error(`    ${p}`);
  process.exit(1);
}

console.log(`✔ dep-sync: ssh2 bundled without native code (cpu-features ${cpuFound ? 'stub' : 'absent'}, crypto binding excluded)`);
