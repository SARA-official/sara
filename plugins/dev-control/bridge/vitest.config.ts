import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: '/tmp/sara-dev-control-vitest',
  root: resolve(__dirname, '..'),
  test: {
    environment: 'node',
    // `work-items` joined on 2026-09-08 with #910 and was selected by nothing: this config's root
    // is the plugin directory, but the include named only two of its three test trees, and
    // `package.json`'s `test` script names only this config and the projector's. Caught by
    // `check-test-reachability.ts` on the merge commit, which is what that gate is for.
    include: ['{bridge,adapters,work-items,decisions,site-check}/test/**/*.test.ts'],
  },
})
