import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

function repositoryRoot() {
  return resolve(process.env.SARA_CHECK_ROOT || DEFAULT_REPOSITORY_ROOT)
}

function registryPath() {
  return resolve(repositoryRoot(), 'apps/web/scripts/migrated-directories.json')
}

function scopeError(message) {
  const error = new Error(message)
  error.name = 'MigratedScopeError'
  return error
}

export function loadMigratedScope() {
  const path = registryPath()
  if (!existsSync(path)) {
    throw scopeError(`migrated-directories.json not found at ${path}`)
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw scopeError(`failed to parse ${path}: ${error instanceof Error ? error.message : error}`)
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.migratedDirectories) ||
    !parsed.migratedDirectories.every((entry) => typeof entry === 'string')
  ) {
    throw scopeError(`${path}: migratedDirectories must be an array of strings`)
  }

  return { directories: parsed.migratedDirectories }
}

/** Resolve registry entries to absolute in-repository paths. Missing paths remain valid entries. */
export function resolveMigratedDirectories(directories) {
  const root = repositoryRoot()
  return directories.map((configuredDirectory) => {
    const path = isAbsolute(configuredDirectory)
      ? resolve(configuredDirectory)
      : resolve(root, configuredDirectory)
    const relativeDirectory = relative(root, path)
    if (
      relativeDirectory === '..' ||
      relativeDirectory.startsWith(`..${sep}`) ||
      isAbsolute(relativeDirectory)
    ) {
      throw scopeError(`migrated directory escapes repository root: ${configuredDirectory}`)
    }
    return { configuredDirectory, path }
  })
}

function walk(directory, extensions, files) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name)
  )

  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      ['node_modules', '.next', 'dist', '__snapshots__'].includes(entry.name)
    ) {
      continue
    }

    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      walk(path, extensions, files)
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      files.push(path)
    }
  }
}

export function filesInScope(extensions) {
  const { directories } = loadMigratedScope()
  if (directories.length === 0) {
    console.log('no migrated directories in scope; nothing to check')
    return []
  }

  const normalizedExtensions = new Set(
    [...extensions].map((extension) =>
      extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`
    )
  )
  const files = []

  for (const { configuredDirectory, path } of resolveMigratedDirectories(directories)) {
    if (!existsSync(path)) {
      console.log(`skipping missing migrated directory: ${configuredDirectory}`)
      continue
    }
    walk(path, normalizedExtensions, files)
  }

  return files.sort()
}
