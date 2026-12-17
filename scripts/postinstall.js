import { chmod, rm } from 'fs/promises';
import { platform, arch } from 'os';
import { join } from 'path';
import { patchXtermHeadless } from './patch-xterm-headless.mjs';

const PREBUILD_DIRS = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
};

async function run() {
  const key = `${platform()}-${arch()}`;
  const dir = PREBUILD_DIRS[key];

  if (dir) {
    const helper = join('node_modules', 'node-pty', 'prebuilds', dir, 'spawn-helper');
    try {
      await chmod(helper, 0o755);
      console.log(`node-pty: made ${helper} executable`);
    } catch (err) {
      console.warn(`node-pty: could not chmod ${helper} — ${err.message}`);
    }
  } else if (platform() === 'linux') {
    console.log('node-pty: compiled from source on Linux (no prebuilt needed)');
  }

  // ssh2's optional `cpu-features` is a native addon built for the system Node,
  // which Electron cannot load. The root `overrides` entry only keeps npm from
  // downloading and building it: npm resolves its `file:` path from ssh2's folder,
  // a path that does not exist (see the lockfile's `resolved`), and leaves a
  // dangling `node_modules/cpu-features` link to it that electron-builder could
  // ship. Remove the link: ssh2 wraps its require in try/catch and runs without
  // it. check:deps (Check 5) fails if it comes back.
  // ssh2's own node_modules too: an install that nests it there gets the same link.
  for (const dir of [join('node_modules', 'cpu-features'), join('node_modules', 'ssh2', 'node_modules', 'cpu-features')]) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`cpu-features: could not remove ${dir} — ${err.message}`);
    }
  }

  try {
    await patchXtermHeadless();
  } catch (err) {
    console.warn(`@xterm/headless: could not apply patch — ${err.message}`);
  }
}

run().catch(() => {});
