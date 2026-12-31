import path from 'node:path'
import { realpathSync } from 'node:fs'

import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // Borrowed node_modules must not resolve another worktree's contract source.
    alias: [
      { find: /^kysely$/u, replacement: realpathSync(path.resolve(__dirname, 'node_modules/kysely/dist/esm/index.js')) },
      {
        find: /^@sara\/contracts$/u,
        replacement: path.resolve(__dirname, '../../packages/contracts/src/index.ts'),
      },
      {
        find: /^@sara\/plugin-contracts$/u,
        replacement: path.resolve(__dirname, '../../packages/plugin-contracts/src/index.ts'),
      },
      {
        // Preserve AJV's real CJS file location so its relative `./core` import resolves.
        find: /^ajv\/dist\/2020$/u,
        replacement: realpathSync(path.resolve(__dirname, 'node_modules/ajv/dist/2020.js')),
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: [
      'eval/**/*.integration.test.ts',
      'src/**/*.integration.test.ts',
      'src/**/*.integration.spec.ts',
      'src/services/atomic-units/SaraConclusionWriter.roundtrip.test.ts',
      'src/services/atomic-units/SaraConclusionWriter.pool.test.ts',
    ],
    setupFiles: ['./test/integration-guard.ts'],
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    maxConcurrency: 1,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
