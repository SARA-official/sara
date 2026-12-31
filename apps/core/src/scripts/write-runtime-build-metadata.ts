import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

const appRoot = join(__dirname, '..', '..')
const repoRoot = join(appRoot, '..', '..')
const outputPath = join(appRoot, 'dist', 'runtime-build-metadata.json')

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

async function collectTypeScriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await collectTypeScriptFiles(path)))
    if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      files.push(path)
    }
  }
  return files.sort()
}

async function capabilityRegistryDigest(): Promise<string> {
  const roots = [
    join(appRoot, 'src', 'toolbroker', 'adapters'),
    join(appRoot, 'src', 'toolbroker', 'capabilities'),
  ]
  const hash = createHash('sha256')
  for (const root of roots) {
    for (const file of await collectTypeScriptFiles(root)) {
      hash.update(relative(appRoot, file))
      hash.update('\0')
      hash.update(await readFile(file))
      hash.update('\0')
    }
  }
  return hash.digest('hex')
}

async function main(): Promise<void> {
  const packageJson = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8')) as {
    version?: string
  }
  const buildCommit = git(['rev-parse', 'HEAD']) || 'unknown'
  const dirty = Boolean(git(['status', '--porcelain', '--untracked-files=no']))
  const metadata = {
    schema: 'sara.runtime-build-metadata.v1',
    service_version: packageJson.version || '1.0.0',
    build_commit: buildCommit,
    build_time: new Date().toISOString(),
    build_dirty: dirty,
    capability_registry_digest: await capabilityRegistryDigest(),
  }

  await mkdir(join(appRoot, 'dist'), { recursive: true })
  await writeFile(outputPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  process.stdout.write(`${outputPath}\n`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
