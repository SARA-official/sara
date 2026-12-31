import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  test: {
    include: [
      'src/**/*.integration.{test,spec}.{ts,tsx}',
      'src/**/*-integration.{test,spec}.{ts,tsx}',
    ],
    setupFiles: ['./test/setup.ts'],
    environment: 'jsdom',
    globals: true,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    maxConcurrency: 1,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      'server-only': path.resolve(__dirname, './test/server-only.ts'),
    },
  },
})
