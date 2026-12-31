#!/usr/bin/env node
/**
 * Legacy UI freeze (decided 2026-11-10): `src/design-system` (`@/design-system`) is the one UI system.
 * `src/components/ui` (shadcn) is frozen for new code. This check only WARNS (exit 0) about
 *   - a file that is not in the baseline but imports `@/components/ui`, and
 *   - a file in `src/components/ui` that is not in the baseline.
 * Existing usages are listed in `scripts/legacy-ui-baseline.json`; they are retargeted when a lane edits that file anyway.
 * `--strict` makes warnings fail (switch on after the Button vocabulary question is closed), `--update` rewrites the
 * baseline (only ever to REMOVE entries; adding one needs the owner).
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')
const BASELINE = join(ROOT, 'scripts', 'legacy-ui-baseline.json')
const IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@\/components\/ui(?:\/|['"])/u

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (name === 'node_modules' || name === '.next') continue
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(ts|tsx|mts|cts|js|jsx|mjs)$/u.test(name) && !/\.(test|spec)\./u.test(name)) out.push(path)
  }
  return out
}

const rel = (path) => relative(ROOT, path).split('\\').join('/')
const files = walk(SRC)
const importers = files.filter((file) => IMPORT.test(readFileSync(file, 'utf8'))).map(rel).sort()
const libFiles = walk(join(SRC, 'components', 'ui')).map(rel).sort()

if (process.argv.includes('--update')) {
  const old = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : null
  const next = {
    importers: old ? importers.filter((file) => old.importers.includes(file)) : importers,
    libraryFiles: old ? libFiles.filter((file) => old.libraryFiles.includes(file)) : libFiles,
  }
  writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`baseline: ${next.importers.length} importing files, ${next.libraryFiles.length} library files`)
  process.exit(0)
}

const base = JSON.parse(readFileSync(BASELINE, 'utf8'))
const warnings = [
  ...importers.filter((file) => !base.importers.includes(file)).map((file) => `${file} NEW_LEGACY_IMPORT use @/design-system (see AGENTS.md "UI: one system")`),
  ...libFiles.filter((file) => !base.libraryFiles.includes(file)).map((file) => `${file} NEW_LEGACY_FILE components/ui is frozen, add to src/design-system`),
]
for (const line of warnings) console.warn(`WARN ${line}`)
console.log(`legacy UI freeze: ${importers.length} importing files (baseline ${base.importers.length}), ${libFiles.length} library files, ${warnings.length} warning(s)`)
if (warnings.length > 0 && process.argv.includes('--strict')) process.exitCode = 1
