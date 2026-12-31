import { existsSync, renameSync } from 'node:fs'
import { resolve } from 'node:path'

import { buildSync } from 'esbuild'

/**
 * Precompiles the TypeScript plugin fixtures so a child can be spawned with plain `node`.
 *
 * The fixtures import the workspace SDK (`@sara/plugin-sdk`), whose `main` is raw TypeScript with
 * no build output, so a child cannot simply `require`/`import` it. The tests used to bridge that
 * with a `tsx` shim, which made the child transpile TypeScript at spawn — a cost production plugin
 * children never pay (`tsx` appears nowhere in `src/` or in this package's runtime dependencies)
 * and one that consumed most of the 5000 ms child-dispatch deadline the tests exist to guard.
 *
 * Compiling the fixture together with its workspace TypeScript dependencies into one self-contained
 * JavaScript file restores the product path: `process.execPath` executing plain JavaScript, exactly
 * as `success.mjs`, `crash.mjs` and every other fixture already do.
 *
 * Nothing is marked external. Under pnpm's strict layout the transitive runtime packages of
 * `@sara/plugin-contracts` (`zod`, `ajv`, `ajv-formats`) are not resolvable from the fixture
 * directory, and redeclaring them here would duplicate a dependency another package owns. Inlining
 * them keeps the artifact self-contained and independent of the installed node_modules layout.
 *
 * The compile must never land inside a measured dispatch window. It runs once per test run from
 * `setup` below (registered as the vitest `globalSetup`, executed before any worker starts); the
 * per-process memo plus the on-disk check make a call from a worker a lookup, not a build.
 */

const FIXTURES_DIRECTORY = resolve(__dirname, 'fixtures')

/** Every TypeScript fixture that a child process executes. */
const TYPESCRIPT_FIXTURES = ['sdk-plugin.ts', 'two-logs-plugin.ts'] as const

const compiledName = (source: string): string => `${source.replace(/\.ts$/u, '')}.generated.mjs`

const compile = (source: string): void => {
  const outputPath = resolve(FIXTURES_DIRECTORY, compiledName(source))
  // Vitest workers run in parallel; publish by rename so a concurrent reader never sees a partial
  // file. esbuild output is deterministic for a fixed input and version, so competing writers
  // publish identical bytes and the entrypoint hash stays stable.
  const stagingPath = `${outputPath}.${process.pid}.staging`
  buildSync({
    entryPoints: [resolve(FIXTURES_DIRECTORY, source)],
    outfile: stagingPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  })
  renameSync(stagingPath, outputPath)
}

const built = new Set<string>()

/**
 * Returns the fixtures-directory-relative name of the compiled artifact for a TypeScript fixture,
 * so it can be passed anywhere a fixture name is expected (`fixturePath`, `fixtureClaim`).
 */
export const compiledFixture = (source: string): string => {
  const name = compiledName(source)
  if (built.has(source)) return name
  if (!existsSync(resolve(FIXTURES_DIRECTORY, name))) compile(source)
  built.add(source)
  return name
}

/** Vitest `globalSetup`: rebuild every TypeScript fixture once, before any measured dispatch. */
export const setup = (): void => {
  for (const source of TYPESCRIPT_FIXTURES) {
    compile(source)
    built.add(source)
  }
}
