import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

/**
 * Bundle the gateway into one self-contained CommonJS file for plain Node 22. Workspace contracts
 * are TypeScript sources, which plain Node cannot load, so they are bundled rather than resolved at
 * runtime. The metafile is kept beside the bundle: the backend-import test reads it as the exact
 * list of every source file that ships.
 */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const buildGateway = async (outputDirectory = resolve(packageRoot, 'dist')) => {
  // The output directory is removed first, so it must never be the package or one of its parents.
  if (!outputDirectory.startsWith('/') || packageRoot.startsWith(outputDirectory)) {
    throw new Error('Gateway build output must be a dedicated absolute directory.')
  }
  await rm(outputDirectory, { recursive: true, force: true })
  await mkdir(outputDirectory, { recursive: true })
  const result = await build({
    entryPoints: [resolve(packageRoot, 'src/main.ts')],
    outfile: resolve(outputDirectory, 'main.cjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: false,
    metafile: true,
    logLevel: 'warning',
    legalComments: 'none',
  })
  await writeFile(resolve(outputDirectory, 'meta.json'), JSON.stringify(result.metafile))
  return { outfile: resolve(outputDirectory, 'main.cjs'), metafile: result.metafile }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await buildGateway(process.argv[2] === undefined ? undefined : resolve(process.argv[2]))
}
