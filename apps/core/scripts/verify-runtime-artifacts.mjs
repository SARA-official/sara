import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const deployableArtifacts = [
  resolve(coreRoot, 'dist/index.js'),
  resolve(coreRoot, 'dist/workers/cli.js'),
]
const externalContractsImport =
  /(?:require|__require|import)\(\s*["']@sara\/contracts(?:\/[^"']*)?["']\s*\)/u

for (const artifact of deployableArtifacts) {
  const source = readFileSync(artifact, 'utf8')
  if (externalContractsImport.test(source)) {
    throw new Error(`${artifact} still depends on the @sara/contracts workspace source at runtime`)
  }
}

// Exists only as node:sqlite; the bare name fails in the calendar worker at its first series.
if (/(?:require|import)\(\s*["']sqlite["']\s*\)/u.test(readFileSync(resolve(coreRoot, 'dist/calendar-recurrence.js'), 'utf8'))) {
  throw new Error('dist/calendar-recurrence.js imports sqlite without its node: prefix')
}

execFileSync(process.execPath, [resolve(coreRoot, 'dist/runtime-contract-smoke.js')], {
  cwd: coreRoot,
  stdio: 'inherit',
})

process.stdout.write('Core server and worker runtime artifacts are self-contained\n')
