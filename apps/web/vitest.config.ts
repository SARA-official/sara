import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    exclude: [
      'src/**/*.integration.{test,spec}.{ts,tsx}',
      'src/**/*-integration.{test,spec}.{ts,tsx}',
      'src/**/*.a11y.test.tsx',
      'tests/**',
      'e2e/**',
      'node_modules/**',
      '.next/**',
    ],
    setupFiles: ['./test/setup.ts'],
    environment: 'jsdom',
    globals: true,
    maxWorkers: 2,
    minWorkers: 1,
    maxConcurrency: 3,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@sara/contracts': path.resolve(__dirname, '../../packages/contracts'),
      'server-only': path.resolve(__dirname, './test/server-only.ts'),
    },
  },
})
