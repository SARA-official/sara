import { defineConfig } from 'vitest/config'

/**
 * `@sara/contracts` had eight test files and no `test` script, so `turbo run test` skipped the
 * package entirely and no gate could select them. See scripts/validation/test-reachability.ts.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
