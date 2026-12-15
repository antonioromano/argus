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
  // which Electron cannot load. The root `overrides` points it at a JS stub so
  // the real package is never fetched or built, but npm installs a `file:`
  // override as a symlink out of node_modules that electron-builder can ship
  // dangling. Remove it: ssh2 wraps its require in try/catch and runs without
  // it. check:deps (Check 5) fails if it comes back.
  try {
    await rm(join('node_modules', 'cpu-features'), { recursive: true, force: true });
  } catch (err) {
    console.warn(`cpu-features: could not remove the stub link — ${err.message}`);
  }

  try {
    await patchXtermHeadless();
  } catch (err) {
    console.warn(`@xterm/headless: could not apply patch — ${err.message}`);
  }
}

run().catch(() => {});
