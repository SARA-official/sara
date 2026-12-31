import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outputPath = resolve(packageRoot, 'dist')
const buildInfoPath = resolve(packageRoot, 'tsconfig.build.tsbuildinfo')

for (const generatedPath of [outputPath, buildInfoPath]) {
  if (dirname(generatedPath) !== packageRoot) {
    throw new Error('Runner generated output escaped the package root.')
  }
}

await rm(outputPath, { recursive: true, force: true })
await rm(buildInfoPath, { force: true })
