#!/usr/bin/env node
// Writes the build-time route-tree snapshot consumed by /settings/routes as
// its production/build fallback (apps/web/src/lib/generated/route-tree.json).
//
// The actual tree-building logic lives in apps/web/src/lib/routes/route-tree.mjs
// so the page's server component can build the SAME tree live when `src/app`
// is present on disk (local dev and Demo, which run `next dev` directly and
// never invoke `predev`). This script only owns the "derive from apps/web/src/app
// and write JSON" side of that, for `predev`/`prebuild` and for the committed
// snapshot that ships with the repo.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRouteTree, countRoutes } from '../src/lib/routes/route-tree.mjs'

export { buildRouteTree, countRoutes }

function main() {
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const webRoot = resolve(scriptDir, '..')
  const appDir = resolve(webRoot, 'src/app')
  const outFile = resolve(webRoot, 'src/lib/generated/route-tree.json')

  const root = buildRouteTree(appDir)
  const count = countRoutes(root)

  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify({ count, root }, null, 2)}\n`)

  console.log(`generate-route-tree: wrote ${count} routes to ${outFile}`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main()
}
