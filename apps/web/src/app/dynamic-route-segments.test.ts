import { readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'

type DynamicSegment = {
  kind: 'dynamic' | 'catch-all' | 'optional-catch-all'
  name: string
  source: string
}

const routeEntryPattern = /^(?:page|route)\.[cm]?[jt]sx?$/

function parseDynamicSegment(source: string): DynamicSegment | null {
  const optionalCatchAll = source.match(/^\[\[\.\.\.([^/\]]+)\]\]$/)
  if (optionalCatchAll) {
    return { kind: 'optional-catch-all', name: optionalCatchAll[1], source }
  }

  const catchAll = source.match(/^\[\.\.\.([^/\]]+)\]$/)
  if (catchAll) {
    return { kind: 'catch-all', name: catchAll[1], source }
  }

  const dynamic = source.match(/^\[([^/\]]+)\]$/)
  if (dynamic) {
    return { kind: 'dynamic', name: dynamic[1], source }
  }

  return null
}

function findDynamicSlugConflicts(appRoot: string): string[] {
  const routeEntryCache = new Map<string, boolean>()

  const hasRouteEntry = (directory: string): boolean => {
    const cached = routeEntryCache.get(directory)
    if (cached !== undefined) return cached

    const containsRoute = readdirSync(directory, { withFileTypes: true }).some((entry) => {
      if (entry.isFile()) return routeEntryPattern.test(entry.name)
      if (!entry.isDirectory()) return false
      return hasRouteEntry(resolve(directory, entry.name))
    })

    routeEntryCache.set(directory, containsRoute)
    return containsRoute
  }

  const conflicts: string[] = []

  const visit = (directory: string) => {
    const childDirectories = readdirSync(directory, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory()
    )
    const dynamicChildren = childDirectories
      .map((entry) => ({
        directory: resolve(directory, entry.name),
        segment: parseDynamicSegment(entry.name),
      }))
      .filter(
        (entry): entry is { directory: string; segment: DynamicSegment } =>
          entry.segment !== null && hasRouteEntry(entry.directory)
      )

    for (const kind of ['dynamic', 'catch-all', 'optional-catch-all'] as const) {
      const matchingSegments = dynamicChildren
        .map((entry) => entry.segment)
        .filter((segment) => segment.kind === kind)
      const names = [...new Set(matchingSegments.map((segment) => segment.name))].sort()

      if (names.length > 1) {
        const routeParent = relative(appRoot, directory) || '.'
        const sources = matchingSegments
          .map((segment) => segment.source)
          .sort()
          .join(', ')
        conflicts.push(`${routeParent}: ${sources}`)
      }
    }

    for (const entry of childDirectories) {
      visit(resolve(directory, entry.name))
    }
  }

  visit(appRoot)
  return conflicts.sort()
}

describe('App Router dynamic segments', () => {
  it('uses one slug name for each dynamic path position', () => {
    const appRoot = resolve(__dirname)

    expect(findDynamicSlugConflicts(appRoot)).toEqual([])
  })
})
