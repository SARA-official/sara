import { renameSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildSync } from 'esbuild'

/**
 * Produces the executable backend bundle for this plugin.
 *
 * A plugin child is spawned as plain `node <entrypoint>` with a fixed five-channel stdio contract
 * and an environment that contains no module-resolution hints. The workspace SDK
 * (`@sara/plugin-sdk`) publishes raw TypeScript with extensionless relative imports, so a child
 * cannot import it directly under Node's ESM resolution. Bundling the plugin together with its
 * workspace dependencies into one self-contained JavaScript file is what makes the product path —
 * `process.execPath` executing plain JavaScript — available at all.
 *
 * Nothing is marked external: under pnpm's strict layout the transitive runtime packages of
 * `@sara/plugin-contracts` are not resolvable from this directory, and the bundle must not depend
 * on an installed `node_modules` layout that a plugin release would never carry.
 *
 * This is the plugin's own build step, not the host's. Core never compiles a plugin; it executes an
 * already-built bundle, which is the shape a published release has.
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
