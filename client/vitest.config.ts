import { defineConfig } from 'vitest/config';

// Node 25+ ships its own `localStorage` global (Web Storage), which shadows
// jsdom's: without a `--localstorage-file` it is undefined, and every test that
// touches localStorage fails ("Cannot read properties of undefined (reading
// 'clear')"). Turn Node's off in the test workers so jsdom's wins. The flag is
// only passed where that global exists; CI's Node (.nvmrc) runs unchanged.
const nodeMajor = Number(process.versions.node.split('.')[0]);
const execArgv = nodeMajor >= 25 ? ['--no-experimental-webstorage'] : [];

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // React picks its build off process.env.NODE_ENV at import time, and a shell
    // that exports NODE_ENV=production loads the production bundle — which drops
    // `act` and the dev-only warnings. Pin it so component tests behave the same
    // in CI and in whatever env the developer happens to have.
    env: { NODE_ENV: 'development' },
    execArgv,
  },
});
