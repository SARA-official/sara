import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { CANONICAL_APPLICATION_ROUTES, resolveCompatibilityRoute } from '@sara/contracts'
import { describe, expect, it } from 'vitest'
import { LAUNCHER_UTILITY_ROUTES } from '@/lib/launcher/catalog'
import { MODULE_CATALOG } from '@/lib/modules/catalog'

const SOURCE_ROOT = path.resolve(__dirname, '../..')
const OWNER_RELEASE_SCOPES = new Set(['operations', 'resource', 'labs'])
const NAVIGATION_SOURCE_ROOTS = [
  path.join(SOURCE_ROOT, 'app'),
  path.join(SOURCE_ROOT, 'components'),
]
const EXCLUDED_SOURCE_PATHS = [
  'app/admin/',
  'app/layout.tsx',
  'app/settings/page.tsx',
  'app/settings/system/page.tsx',
  'components/admin/',
  'components/layout/MobileFooterNav.tsx',
  'components/review-center/PlatformAdminShell.tsx',
  'components/settings/SettingsLayout.tsx',
  'components/settings/SettingsRouteTracker.tsx',
]

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/')
}

async function collectNavigationSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      const relativePath = toPosixPath(path.relative(SOURCE_ROOT, entryPath))
      if (EXCLUDED_SOURCE_PATHS.some((excludedPath) => relativePath.startsWith(excludedPath))) {
        return []
      }
      if (entry.isDirectory()) return collectNavigationSourceFiles(entryPath)
      if (!/\.(?:ts|tsx)$/.test(entry.name) || /\.test\.(?:ts|tsx)$/.test(entry.name)) return []
      return [entryPath]
    })
  )
  return files.flat()
}

async function collectCanonicalRoutePages(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      const relativePath = toPosixPath(path.relative(SOURCE_ROOT, entryPath))
      if (relativePath === 'app/settings' || relativePath.startsWith('app/settings/')) return []
      if (entry.isDirectory()) return collectCanonicalRoutePages(entryPath)
      return entry.name === 'page.tsx' ? [entryPath] : []
    })
  )
  return files.flat()
}

async function collectSettingsRoutePages(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) return collectSettingsRoutePages(entryPath)
      return entry.name === 'page.tsx' ? [entryPath] : []
    })
  )
  return files.flat()
}

function routePagePathname(file: string): string {
  const relativeDirectory = path.relative(path.join(SOURCE_ROOT, 'app'), path.dirname(file))
  const segments = relativeDirectory
    .split(path.sep)
    .map((segment) => (segment.startsWith('[') && segment.endsWith(']') ? 'sample' : segment))
  return `/${segments.join('/')}`
}

function normalizeRouteLiteral(value: string): string {
  return value.replace(/\$\{[^}]+\}/g, 'sample').split(/[?#]/u, 1)[0]
}

function compatibilityAliasId(pathname: string): string | null {
  return resolveCompatibilityRoute({ pathname })?.aliasId ?? null
}

function duplicateHrefs(items: Array<{ key: string; href: string }>): string[] {
  const keysByHref = new Map<string, string[]>()
  for (const { key, href } of items) {
    keysByHref.set(href, [...(keysByHref.get(href) ?? []), key])
  }
  return [...keysByHref.entries()]
    .filter(([, keys]) => keys.length > 1)
    .map(([href, keys]) => `${href}: ${keys.join(', ')}`)
    .sort()
}

describe('canonical navigation ownership', () => {
  it('emits only canonical destinations from module and launcher catalogs', () => {
    const catalogRoutes = [
      ...MODULE_CATALOG.map(({ key, href }) => ({ key: `module:${key}`, href })),
      ...LAUNCHER_UTILITY_ROUTES.map(({ key, href }) => ({ key: `launcher:${key}`, href })),
    ]

    expect(
      catalogRoutes.flatMap(({ key, href }) => {
        const aliasId = compatibilityAliasId(href)
        return aliasId ? [`${key} emits ${aliasId}`] : []
      })
    ).toEqual([])
  })

  it('does not expose duplicate destinations within either navigation catalog', () => {
    expect(duplicateHrefs(MODULE_CATALOG)).toEqual([])
    expect(duplicateHrefs(LAUNCHER_UTILITY_ROUTES)).toEqual([])
  })

  it('contains no compatibility-source route literals in application navigation sources', async () => {
    const files = (
      await Promise.all(NAVIGATION_SOURCE_ROOTS.map(collectNavigationSourceFiles))
    ).flat()
    const findings: string[] = []

    for (const file of files) {
      const source = await readFile(file, 'utf8')
      const relativePath = toPosixPath(path.relative(SOURCE_ROOT, file))
      for (const match of source.matchAll(/['"`]((?:\/(?!api\/)[^'"`\s]+))['"`]/gu)) {
        const pathname = normalizeRouteLiteral(match[1])
        const aliasId = compatibilityAliasId(pathname)
        if (aliasId) findings.push(`${relativePath}: ${aliasId}`)
      }
    }

    expect(findings.sort()).toEqual([])
  })

  it('registers every Settings page as either a canonical owner or a compatibility source', async () => {
    const pages = await collectSettingsRoutePages(path.join(SOURCE_ROOT, 'app/settings'))
    const canonicalPaths = new Set<string>(CANONICAL_APPLICATION_ROUTES.map((route) => route.path))

    expect(
      pages
        .map(routePagePathname)
        .filter(
          (pathname) => !canonicalPaths.has(pathname) && !resolveCompatibilityRoute({ pathname })
        )
        .sort()
    ).toEqual([])
  })

  it('contains no physical Settings page owned by Operations, resources, or Labs', async () => {
    const pages = await collectSettingsRoutePages(path.join(SOURCE_ROOT, 'app/settings'))
    const canonicalScopeById = new Map<string, string>(
      CANONICAL_APPLICATION_ROUTES.map((route) => [route.id, route.scope])
    )

    expect(
      pages
        .map(routePagePathname)
        .flatMap((pathname) => {
          const compatibility = resolveCompatibilityRoute({ pathname })
          if (
            !compatibility ||
            !OWNER_RELEASE_SCOPES.has(canonicalScopeById.get(compatibility.targetRouteId) ?? '')
          ) {
            return []
          }
          return [`${pathname} -> ${compatibility.targetRouteId}`]
        })
        .sort()
    ).toEqual([])
  })

  it('registers Expert inbound-email settings as its own canonical account route', () => {
    expect(
      CANONICAL_APPLICATION_ROUTES.find((route) => route.path === '/settings/inbound-email/expert')
    ).toMatchObject({
      id: 'account.inbound-email-expert',
      scope: 'account',
      requiredCapability: null,
    })
  })

  it('never implements a canonical route page by importing a legacy Settings page', async () => {
    const files = await collectCanonicalRoutePages(path.join(SOURCE_ROOT, 'app'))
    const findings: string[] = []

    for (const file of files) {
      const source = await readFile(file, 'utf8')
      if (source.includes('@/app/settings/')) {
        findings.push(toPosixPath(path.relative(SOURCE_ROOT, file)))
      }
    }

    expect(findings.sort()).toEqual([])
  })
})
