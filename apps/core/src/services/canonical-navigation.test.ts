import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveCompatibilityRoute } from '@sara/contracts'
import { describe, expect, it } from 'vitest'
import { MODULE_CATALOG } from './ModuleSettingsService'

const SOURCE_ROOT = path.resolve(__dirname, '..')
const OWNED_ROUTE_EMITTERS = [
  'services/ModuleSettingsService.ts',
  'services/StartService.ts',
  'toolbroker/ToolBrokerService.ts',
  'processes/processRegistry.ts',
  'platform-operations/registry.ts',
  'ai-employees/canonical/tools/executor/uconnectorTools.ts',
  'coreengine/executor/executePlan.ts',
]

function normalizeRouteLiteral(value: string): string {
  return value.replace(/\$\{[^}]+\}/g, 'sample').split(/[?#]/u, 1)[0]
}

function duplicateHrefs(items: ReadonlyArray<{ key: string; href: string }>): string[] {
  const keysByHref = new Map<string, string[]>()
  for (const { key, href } of items) {
    keysByHref.set(href, [...(keysByHref.get(href) ?? []), key])
  }
  return [...keysByHref.entries()]
    .filter(([, keys]) => keys.length > 1)
    .map(([href, keys]) => `${href}: ${keys.join(', ')}`)
    .sort()
}

describe('canonical route emitters', () => {
  it('returns canonical hrefs from the persisted module catalog', () => {
    expect(
      MODULE_CATALOG.flatMap(({ key, href }) => {
        const alias = resolveCompatibilityRoute({ pathname: href })
        return alias ? [`${key} emits ${alias.aliasId}`] : []
      })
    ).toEqual([])
  })

  it('does not expose duplicate module destinations', () => {
    expect(duplicateHrefs(MODULE_CATALOG)).toEqual([])
  })

  it('contains no compatibility-source route literals in owned server emitters', async () => {
    const findings: string[] = []

    for (const relativePath of OWNED_ROUTE_EMITTERS) {
      const source = await readFile(path.join(SOURCE_ROOT, relativePath), 'utf8')
      for (const match of source.matchAll(/['"`]((?:\/(?!api\/)[^'"`\s]+))['"`]/gu)) {
        const pathname = normalizeRouteLiteral(match[1])
        const alias = resolveCompatibilityRoute({ pathname })
        if (alias) findings.push(`${relativePath}: ${alias.aliasId}`)
      }
    }

    expect(findings.sort()).toEqual([])
  })
})
