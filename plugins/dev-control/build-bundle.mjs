import { renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildSync } from 'esbuild'

/**
 * Produces the executable backend bundle for the dev-control plugin.
 *
 * Identical in shape to `plugins/mvp-light-probe/build-bundle.mjs`, and deliberately so: the point
 * of DEV-401 is that a second plugin reaches the runtime through the same path as the first, with
 * no Core-side special case. A plugin child is spawned as plain `node <entrypoint>` with a fixed
 * five-channel stdio contract and an environment carrying no module-resolution hints, so the
 * bundle must be self-contained — the workspace SDK publishes raw TypeScript with extensionless
 * relative imports, and dev-control's own `projector/src` modules are equally unresolvable from a
 * release directory.
 *
 * Nothing is marked external, for the same reason as the probe: under pnpm's strict layout the
 * transitive runtime packages are not resolvable from this directory, and a bundle must not depend
 * on a `node_modules` layout a published release would never carry.
 *
 * This is the plugin's own build step, not the host's. Core never compiles a plugin.
 */
const packageRoot = dirname(fileURLToPath(import.meta.url))
const outputPath = resolve(packageRoot, 'backend/index.generated.mjs')
const stagingPath = `${outputPath}.${process.pid}.staging`

buildSync({
  entryPoints: [resolve(packageRoot, 'backend/index.ts')],
  outfile: stagingPath,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
})
// Publish by rename so a concurrent reader never observes a partial file.
renameSync(stagingPath, outputPath)
process.stdout.write(`Built plugin bundle: ${outputPath}\n`)
