import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    // The browse tests launch real Chromium; two workers keep them from starving the host.
    maxWorkers: 2,
    minWorkers: 1,
    testTimeout: 60_000,
  },
})
