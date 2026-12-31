import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 15_000,
    // Compiles the TypeScript plugin fixtures once, before any worker starts, so no child spawn
    // pays a transpile cost inside a measured dispatch deadline. See test/fixture-build.ts.
    globalSetup: ['./test/fixture-build.ts'],
  },
})
