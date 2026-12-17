#!/usr/bin/env node
// Every runtime dependency inside a packaged app.asar must resolve with Node's
// own lookup (node_modules of the package, then of each parent directory).
//
// electron-builder rebuilds the dependency tree itself and can nest a hoisted
// package under the first dependent it meets: v0.38.0 nested
// call-bind-apply-helpers under call-bind/node_modules (reached through
// exceljs), so express's dunder-proto at the top level could not find it and
// the app died at launch. The smoke test only sees what startup loads; this
// walks every package.json, so a lazily loaded break fails too.
//
// Usage: node scripts/check-asar-deps.mjs <path/to/app.asar> [...more]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const asars = process.argv.slice(2);
if (asars.length === 0) {
  console.error('usage: check-asar-deps.mjs <app.asar> [...]');
  process.exit(2);
}

const require = createRequire(import.meta.url);
const asarCli = require.resolve('@electron/asar/bin/asar.js');

// Type-only packages some libraries list as dependencies; nothing requires them at runtime.
const ignored = (dep) => dep.startsWith('@types/');

function brokenIn(root) {
  const broken = [];
  const resolves = (from, dep) => {
    for (let d = from; d.startsWith(root); d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, 'node_modules', dep, 'package.json'))) return true;
    }
    return false;
  };
  const check = (dir) => {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return; }
    const optional = pkg.optionalDependencies ?? {};
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (ignored(dep) || dep in optional || dep.startsWith('@argus/')) continue;
      if (!resolves(dir, dep)) broken.push(`${path.relative(root, dir) || '<app>'} -> ${dep}`);
    }
  };
  const walk = (nm) => {
    if (!fs.existsSync(nm)) return;
    for (const name of fs.readdirSync(nm)) {
      if (name.startsWith('.')) continue;
      const p = path.join(nm, name);
      if (name.startsWith('@')) { walk(p); continue; }
      check(p);
      walk(path.join(p, 'node_modules'));
    }
  };
  check(root);
  walk(path.join(root, 'node_modules'));
  return broken;
}

let failed = false;
for (const asar of asars) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-asar-'));
  try {
    execFileSync(process.execPath, [asarCli, 'extract', asar, out], { stdio: 'inherit' });
    const broken = brokenIn(out);
    if (broken.length) {
      failed = true;
      console.error(`✖ ${asar}: ${broken.length} dependencies don't resolve:\n  ${broken.join('\n  ')}`);
    } else {
      console.log(`✔ ${asar}: every dependency resolves`);
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}
if (failed) {
  console.error('\n  Add each missing package to the root package.json "dependencies" so electron-builder hoists it.');
  process.exit(1);
}
