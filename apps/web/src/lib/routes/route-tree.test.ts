import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildRouteTree, countRoutes } from './route-tree.mjs'

function makePage(appDir: string, relativeDir: string, filename = 'page.tsx') {
  const dir = join(appDir, relativeDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, filename), 'export default function Page() { return null }\n')
}

describe('route-tree', () => {
  let root: string

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('derives a nested tree that strips route groups and keeps dynamic segments', () => {
    root = mkdtempSync(join(tmpdir(), 'sara-route-tree-'))
    const appDir = join(root, 'app')

    // Static top-level route.
    makePage(appDir, 'dashboard')
    // Route group: must not appear as a path segment or tree node.
    makePage(appDir, '(marketing)/pricing')
    // Dynamic segment: clickable=false for itself and for its children.
    makePage(appDir, 'contacts/[id]')
    makePage(appDir, 'contacts/[id]/edit')
    // A pass-through directory with no page of its own but a page below it.
    makePage(appDir, 'settings/workspace')
    // Private folder: must be excluded entirely.
    makePage(appDir, '_internal/debug')
    // A directory with no page anywhere under it must be pruned.
    mkdirSync(join(appDir, 'api', 'ping'), { recursive: true })
    writeFileSync(join(appDir, 'api', 'ping', 'route.ts'), 'export function GET() {}\n')

    const tree = buildRouteTree(appDir)

    const bySegment = (children: typeof tree.children, segment: string) =>
      children.find((c: (typeof tree.children)[number]) => c.segment === segment)

    // Route group flattened: "pricing" sits directly under root, no "(marketing)" node.
    expect(bySegment(tree.children, '(marketing)')).toBeUndefined()
    const pricing = bySegment(tree.children, 'pricing')
    expect(pricing).toMatchObject({ path: '/pricing', dynamic: false, clickable: true })

    // Static route.
    const dashboard = bySegment(tree.children, 'dashboard')
    expect(dashboard).toMatchObject({ path: '/dashboard', dynamic: false, clickable: true })

    // Dynamic segment and its descendant are both non-clickable patterns.
    const contacts = bySegment(tree.children, 'contacts')
    const id = bySegment(contacts!.children, '[id]')
    expect(id).toMatchObject({ path: '/contacts/[id]', dynamic: true, clickable: false })
    const edit = bySegment(id!.children, 'edit')
    expect(edit).toMatchObject({ path: '/contacts/[id]/edit', dynamic: false, clickable: false })

    // Pass-through directory with no page.tsx of its own still nests its child.
    const settings = bySegment(tree.children, 'settings')
    expect(settings).toMatchObject({ hasPage: false, clickable: false })
    const workspace = bySegment(settings!.children, 'workspace')
    expect(workspace).toMatchObject({ path: '/settings/workspace', clickable: true })

    // Private folder and a page-less api route are both excluded.
    expect(bySegment(tree.children, '_internal')).toBeUndefined()
    expect(bySegment(tree.children, 'api')).toBeUndefined()

    // Total count matches exactly the page.tsx files created above (5), not the
    // route.ts or the private folder's page.
    expect(countRoutes(tree)).toBe(5)
  })
})
