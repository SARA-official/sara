import path from 'path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['test/a11y/**/*.test.{ts,tsx}', 'src/**/*.a11y.test.tsx'],
    exclude: ['node_modules/**', '.next/**', 'tests/**', 'e2e/**'],
    setupFiles: ['./test/setup-a11y.ts'],
    environment: 'jsdom',
    globals: true,
    maxWorkers: 2,
    minWorkers: 1,
    maxConcurrency: 3,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      'server-only': path.resolve(__dirname, './test/server-only.ts'),
    },
  },
})
