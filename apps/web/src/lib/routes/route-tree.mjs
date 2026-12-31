// Shared route-tree logic, used both by the build-time generator
// (apps/web/scripts/generate-route-tree.mjs) and, live, by the
// /settings/routes server component when `src/app` is present on disk
// (local/Demo dev, where `predev` never runs because Demo starts Next
// directly). See the module comment in generate-route-tree.mjs for the
// exact rules this implements.
//
// - Only page.tsx / page.ts files count as a route.
// - Route groups `(group)` contribute no path segment and no tree node of
//   their own; their children are spliced into the parent's children.
// - Private folders `_foo` (Next.js convention: excluded from routing) are
//   skipped entirely.
// - Dynamic segments (`[id]`, `[...slug]`, `[[...slug]]`) keep their literal
//   folder name as the path segment and are marked non-clickable, along with
//   every descendant of a dynamic segment (there is no concrete value to
//   link to).
// - A directory is pruned from the result unless it or one of its
//   descendants has a page.

import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const PAGE_FILENAMES = new Set(['page.tsx', 'page.ts'])

const isRouteGroup = (name) => name.startsWith('(') && name.endsWith(')')
const isPrivateFolder = (name) => name.startsWith('_')
const isDynamicSegment = (name) => name.startsWith('[') && name.endsWith(']')

function walk(dir, parentPath, ancestorDynamic) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { hasPage: false, children: [] }
  }

  const hasPage = entries.some((entry) => entry.isFile() && PAGE_FILENAMES.has(entry.name))
  const children = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (isPrivateFolder(name)) continue

    const childDir = join(dir, name)

    if (isRouteGroup(name)) {
      // No path segment, no tree node: promote its children to this level.
      const { children: groupChildren } = walk(childDir, parentPath, ancestorDynamic)
      children.push(...groupChildren)
      continue
    }

    const dynamic = isDynamicSegment(name)
    const path = `${parentPath}/${name}`
    const { hasPage: childHasPage, children: grandChildren } = walk(
      childDir,
      path,
      ancestorDynamic || dynamic
    )

    if (!childHasPage && grandChildren.length === 0) continue

    children.push({
      segment: name,
      path,
      dynamic,
      hasPage: childHasPage,
      clickable: childHasPage && !dynamic && !ancestorDynamic,
      children: grandChildren,
    })
  }

  children.sort((a, b) => a.segment.localeCompare(b.segment))
  return { hasPage, children }
}

/** Builds the full route tree rooted at `appDir` (an `app/` directory). */
export function buildRouteTree(appDir) {
  const { hasPage, children } = walk(appDir, '', false)
  return {
    segment: '',
    path: '/',
    dynamic: false,
    hasPage,
    clickable: hasPage,
    children,
  }
}

/** Counts every discovered page (route or subroute) in a route tree. */
export function countRoutes(node) {
  let count = node.hasPage ? 1 : 0
  for (const child of node.children) {
    count += countRoutes(child)
  }
  return count
}
