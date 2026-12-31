import path from 'node:path'

import { defineConfig } from 'vitest/config'

/*
 * `@sara/plugin-contracts` resolves to THIS tree's source, exactly what the pnpm workspace link
 * points at (`packages/plugin-contracts/package.json` "main": "src/index.ts"). Without it, a
 * worktree whose node_modules are symlinked from the shared checkout (the standing practice here)
 * tests this tree's code against the shared checkout's OLDER contracts and reports failures that
 * do not exist on the merged tree (and hides ones that do). Exact-match only: the package has no
 * subpath exports.
 */
const PLUGIN_CONTRACTS_SOURCE = path.resolve(
  __dirname,
  '../../packages/plugin-contracts/src/index.ts'
)

export default defineConfig({
  resolve: {
    alias: [{ find: /^@sara\/plugin-contracts$/u, replacement: PLUGIN_CONTRACTS_SOURCE }],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
  },
})
