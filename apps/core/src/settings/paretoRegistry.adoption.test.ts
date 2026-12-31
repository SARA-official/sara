import { access, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../tests/repositoryPath'
import { getParetoSettingDefinition, listParetoSettingDefinitions } from './paretoRegistry'

const srcRoot = repositoryPath('apps/core/src')
const repositoryRoot = repositoryPath()
const webSrcRoot = path.join(repositoryRoot, 'apps/web/src')

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  return (
    await Promise.all(
      entries.map(async (entry) => {
        const target = path.join(directory, entry.name)
        if (entry.isDirectory()) return sourceFiles(target)
        if (
          !/\.tsx?$/u.test(entry.name) ||
          entry.name.includes('.test.') ||
          entry.name.includes('.spec.')
        )
          return []
        return [target]
      })
    )
  ).flat()
}

interface SourceEntry {
  file: string
  source: string
}

const sourceEntryCache = new Map<string, Promise<SourceEntry[]>>()

function sourceEntries(directory: string): Promise<SourceEntry[]> {
  const cached = sourceEntryCache.get(directory)
  if (cached) return cached
  const pending = sourceFiles(directory).then((files) =>
    Promise.all(
      files.map(async (file) => ({
        file,
        source: await readFile(file, 'utf8'),
      }))
    )
  )
  sourceEntryCache.set(directory, pending)
  return pending
}

describe('generic tenant setting adoption guard', () => {
  it('requires every literal TenantSettingsService write key to be registered', async () => {
    const unregistered: string[] = []
    for (const { file, source } of await sourceEntries(srcRoot)) {
      for (const match of source.matchAll(
        /\.upsertSetting\s*\(\s*\{[\s\S]{0,500}?key:\s*['"]([^'"]+)['"]/g
      )) {
        if (!getParetoSettingDefinition(match[1])) {
          unregistered.push(`${path.relative(srcRoot, file)}:${match[1]}`)
        }
      }
    }
    expect(unregistered).toEqual([])
  })

  it('requires every declared owner route, API, and service to exist in source', async () => {
    const definitions = listParetoSettingDefinitions()
    const ownerSources = await Promise.all(
      [sourceEntries(srcRoot), sourceEntries(webSrcRoot)].map(async (entries) =>
        (await entries).map(({ source }) => source)
      )
    )
    const flattenedOwnerSources = ownerSources.flat()
    const missing: string[] = []

    for (const definition of definitions) {
      const routePage = path.join(
        repositoryRoot,
        'apps/web/src/app',
        definition.owner.route.replace(/^\//u, ''),
        'page.tsx'
      )
      try {
        await access(routePage)
      } catch {
        missing.push(`${definition.key}: route ${definition.owner.route}`)
      }

      if (!flattenedOwnerSources.some((source) => source.includes(definition.owner.api))) {
        missing.push(`${definition.key}: api ${definition.owner.api}`)
      }
      if (
        !flattenedOwnerSources.some((source) =>
          source.includes(`class ${definition.owner.service}`)
        )
      ) {
        missing.push(`${definition.key}: service ${definition.owner.service}`)
      }
    }

    expect(missing.sort()).toEqual([])
  })
})
