import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

/**
 * TD-046 S3: bundle the runner SERVICE (`src/main.ts`) into one self-contained CommonJS file for
 * plain Node 22, like the plugin gateway. Workspace contracts are TypeScript sources plain Node
 * cannot load, so they are bundled rather than resolved at runtime. The metafile is kept beside
 * the bundle as the exact list of every source file that ships.
 *
 * Output: `dist/main.cjs` (+ `dist/main.meta.json`, `dist/child-preload.mjs`). Only those files are written or replaced;
 * the rest of `dist/` (the package's `tsc` build) is left alone.
 */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const buildRunnerService = async (outputDirectory = resolve(packageRoot, 'dist')) => {
  if (!outputDirectory.startsWith('/') || packageRoot.startsWith(outputDirectory)) {
    throw new Error('Runner service build output must be a dedicated absolute directory.')
  }
  const outfile = resolve(outputDirectory, 'main.cjs')
  await mkdir(outputDirectory, { recursive: true })
  await rm(outfile, { force: true })
  const result = await build({
    entryPoints: [resolve(packageRoot, 'src/main.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: false,
    metafile: true,
    logLevel: 'warning',
    legalComments: 'none',
  })
  await writeFile(resolve(outputDirectory, 'main.meta.json'), JSON.stringify(result.metafile))
  // TD-046 S4: the runner-owned placement gate every delegated-cgroup child loads with --import.
  // Shipped verbatim (it is plain JavaScript with no imports beyond node:fs), beside main.cjs.
  await copyFile(
    resolve(packageRoot, 'src/containment/child-preload.mjs'),
    resolve(outputDirectory, 'child-preload.mjs')
  )
  return { outfile, metafile: result.metafile }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildRunnerService(process.argv[2] === undefined ? undefined : resolve(process.argv[2]))
}
