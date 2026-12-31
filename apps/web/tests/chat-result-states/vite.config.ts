import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const supabaseClientFixture = path.resolve(__dirname, './supabase-client.stub.ts')
const supabaseClientSource = path.resolve(__dirname, '../../src/lib/supabase/client')

function aliasSupabaseClientToFixture(): Plugin {
  return {
    name: 'chat-result-states-supabase-client-fixture',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '@/lib/supabase/client') return supabaseClientFixture
      if (!importer || !source.startsWith('.')) return null

      const importerPath = importer.split('?')[0]!.replace(/^\/@fs\//u, '/')
      const relativeTarget = path.resolve(path.dirname(importerPath), source)
      const relativeTargetWithoutExtension = relativeTarget.replace(/\.(?:[cm]?[jt]sx?)$/u, '')
      return relativeTargetWithoutExtension === supabaseClientSource ? supabaseClientFixture : null
    },
  }
}

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [aliasSupabaseClientToFixture(), react()],
  define: { 'process.env': '{}' },
  resolve: {
    alias: [{ find: '@', replacement: path.resolve(__dirname, '../../src') }],
  },
  css: { postcss: path.resolve(__dirname, '../../postcss.config.js') },
  server: { host: '127.0.0.1', port: 3212, strictPort: true },
})
