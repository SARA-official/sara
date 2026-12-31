import { readdir, readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'

export interface SettingsInventorySource {
  file: string
  text: string
}

const ignoredDirectories = new Set([
  '.git',
  '.next',
  '.turbo',
  'coverage',
  'dist',
  'generated',
  'node_modules',
])

const sourceExtensions = /\.(?:ts|tsx)$/u

async function collectFiles(directory: string, files: string[], extensions: RegExp): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) await collectFiles(path, files, extensions)
      continue
    }
    if (entry.isFile() && extensions.test(entry.name)) files.push(path)
  }
}

export async function loadSettingsInventorySources(params: {
  repositoryRoot: string
  roots?: readonly string[]
  extensions?: RegExp
  maxBytes?: number
}): Promise<SettingsInventorySource[]> {
  const roots = params.roots ?? ['apps/core/src', 'apps/web/src', 'packages/contracts/src']
  // No file-count bound: the count was a proxy for cost that the byte bound below and the CLI
  // worker's heap and time limits already enforce, and it failed ordinary repository growth.
  const maxBytes = params.maxBytes ?? 128 * 1024 * 1024
  const absoluteFiles: string[] = []
  for (const root of roots)
    await collectFiles(
      resolve(params.repositoryRoot, root),
      absoluteFiles,
      params.extensions ?? sourceExtensions
    )
  absoluteFiles.sort()

  let bytes = 0
  const sources: SettingsInventorySource[] = []
  for (const absoluteFile of absoluteFiles) {
    const text = await readFile(absoluteFile, 'utf8')
    bytes += Buffer.byteLength(text)
    if (bytes > maxBytes) {
      throw new Error(
        `Settings inventory source bound exceeded: ${bytes} bytes (maximum ${maxBytes}).`
      )
    }
    sources.push({
      file: relative(params.repositoryRoot, absoluteFile).replaceAll('\\', '/'),
      text,
    })
  }
  return sources
}
