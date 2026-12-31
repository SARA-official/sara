#!/usr/bin/env node
/**
 * Warn-only check: design-system/index.ts value exports vs design-system/catalog.ts.
 * Warns when an export is missing from the catalog, or a catalog entry points to a missing file
 * (entries with `pending: true` are skipped). Exit 0 always; `--strict` exits 1 on any warning.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../src/design-system')
const strict = process.argv.includes('--strict')
const warnings = []

const index = readFileSync(resolve(root, 'index.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const indexed = new Set()
for (const m of index.matchAll(/export\s*(type\s*)?\{([^}]*)\}\s*from\s*'[^']+'/g)) {
  if (m[1]) continue
  for (const part of m[2].split(',')) {
    const t = part.trim()
    if (!t || t.startsWith('type ')) continue
    indexed.add(t.split(/\s+as\s+/).pop().trim())
  }
}

const catalog = readFileSync(resolve(root, 'catalog.ts'), 'utf8')
const entries = []
for (const line of catalog.split('\n')) {
  if (!/^\s*\{ name: '/.test(line) || !line.includes('kind:')) continue
  const name = /name: '([^']+)'/.exec(line)?.[1]
  const file = /file: '([^']+)'/.exec(line)?.[1]
  const exp = /exports: \[([^\]]*)\]/.exec(line)?.[1] ?? ''
  entries.push({
    name,
    file,
    exports: [...exp.matchAll(/'([^']+)'/g)].map((x) => x[1]),
    pending: /pending: true/.test(line),
  })
}

const covered = new Set(entries.filter((e) => !e.pending || indexed.has(e.exports[0])).flatMap((e) => e.exports))
for (const name of indexed) {
  if (!covered.has(name)) warnings.push(`export "${name}" of design-system/index.ts is not listed in catalog.ts`)
}
for (const e of entries) {
  if (e.pending) continue
  if (!e.file || !existsSync(resolve(root, e.file))) warnings.push(`catalog entry "${e.name}" points to a missing file: ${e.file}`)
}

for (const w of warnings) console.warn(`check:catalog warning: ${w}`)
console.log(`check:catalog: ${entries.length} entries, ${indexed.size} index exports, ${warnings.length} warning(s)`)
process.exit(strict && warnings.length ? 1 : 0)
