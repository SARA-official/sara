import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: '/tmp/sara-dev-control-projector-vitest',
  root: resolve(__dirname),
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
