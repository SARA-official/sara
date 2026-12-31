import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [react()],
  define: {
    'process.env': JSON.stringify({
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'settings-release-fixture-key',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
    }),
  },
  resolve: { alias: { '@': path.resolve(__dirname, '../../src') } },
  css: { postcss: path.resolve(__dirname, '../../postcss.config.js') },
  server: { host: '127.0.0.1', port: 3213, strictPort: true },
})
