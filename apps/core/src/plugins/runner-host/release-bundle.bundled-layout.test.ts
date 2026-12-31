import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { build } from 'tsup'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Dev deploy a56e3a32c: the worker bundle (`apps/core/dist/workers/cli.js`) reaches this module
 * through the PLG-L04 email hook, and the repository root used to be resolved at import, so the
 * worker died before starting. This bundles the real module the way `tsup.config.mjs` does, loads it
 * from a `dist/workers` directory and from an unsupported one in plain Node, and asserts that the
 * import never throws and that the root is only resolved when a plugin is actually loaded.
 */
const SOURCE = resolve(__dirname, 'release-bundle.ts')

let scratch: string

const bundleInto = async (outDir: string): Promise<string> => {
  await build({
    entry: { 'release-bundle': SOURCE },
    outDir,
    format: ['cjs'],
    noExternal: ['@sara/plugin-contracts'],
    silent: true,
    config: false,
  })
  return join(outDir, 'release-bundle.js')
}

const loadInNode = (bundle: string): { status: number | null; stdout: string; stderr: string } => {
  const probe = `
    let mod
    try { mod = require(${JSON.stringify(bundle)}) } catch (error) {
      console.log('IMPORT_THREW ' + error.message); process.exit(0)
    }
    console.log('IMPORT_OK')
    mod.loadDevelopmentPluginRelease({ ...mod.DEV_CONTROL_PLUGIN, slug: 'plugin-that-does-not-exist' })
      .then(() => console.log('LOADED'), (error) => console.log('LOAD_REJECTED ' + error.name + ' ' + error.message))
  `
  const result = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: 20_000 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('release-bundle in the bundled worker layout (Dev deploy a56e3a32c)', () => {
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'sara-release-bundle-layout-'))
  })
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  it('imports from apps/core/dist/workers and resolves the release root on first load', async () => {
    const releaseRoot = join(scratch, 'release')
    const bundle = await bundleInto(join(releaseRoot, 'apps/core/dist/workers'))

    const result = loadInNode(bundle)

    expect(result.stdout).toContain('IMPORT_OK')
    expect(result.stdout).toContain(
      `LOAD_REJECTED PluginBundleNotBuiltError Plugin bundle is not built: ${join(
        releaseRoot,
        'plugins/plugin-that-does-not-exist'
      )}`
    )
  }, 60_000)

  it('imports from an unsupported layout and fails only the plugin load', async () => {
    const bundle = await bundleInto(join(scratch, 'unexpected/layout'))

    const result = loadInNode(bundle)

    expect(result.stdout).toContain('IMPORT_OK')
    expect(result.stdout).toMatch(/LOAD_REJECTED Error .*unsupported Core module layout/u)
  }, 60_000)
})
