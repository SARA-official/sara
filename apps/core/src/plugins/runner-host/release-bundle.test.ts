import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  loadDevelopmentPluginRelease,
  MVP_LIGHT_PROBE_PLUGIN,
  PluginBundleNotBuiltError,
  resolveDevelopmentPluginRepositoryRoot,
} from './release-bundle'

describe('development plugin repository root', () => {
  it('resolves the repository root from the TypeScript source layout', () => {
    const repositoryRoot = '/srv/sara/source'

    expect(
      resolveDevelopmentPluginRepositoryRoot(
        join(repositoryRoot, 'apps/core/src/plugins/runner-host')
      )
    ).toBe(repositoryRoot)
  })

  it('resolves the release root from the flattened Core bundle layout', () => {
    const releaseRoot = '/srv/sara/.sara-releases/dev-preview/revision/transaction'

    expect(resolveDevelopmentPluginRepositoryRoot(join(releaseRoot, 'apps/core/dist'))).toBe(
      releaseRoot
    )
  })

  it('resolves the release root from the bundled worker layout', () => {
    const releaseRoot = '/srv/sara/.sara-releases/dev-preview/revision/transaction'

    expect(
      resolveDevelopmentPluginRepositoryRoot(join(releaseRoot, 'apps/core/dist/workers'))
    ).toBe(releaseRoot)
  })

  it('fails closed for an unexpected module layout', () => {
    expect(() =>
      resolveDevelopmentPluginRepositoryRoot('/srv/sara/unexpected/core-layout')
    ).toThrow(/unsupported Core module layout/u)
  })
})

describe('missing bundle fails closed (PLG-L02)', () => {
  // Demo policy forbids a request spawning a package build, and the approved plan (D2) invokes a
  // plugin from its signed bundle store rather than its source tree. So a missing bundle — Demo's
  // `tsx watch` Core included, which never runs a build step at all — must fail closed rather than
  // build anything on the fly. `routes/plugins-runner-host.ts` is what turns this into the client's
  // bounded 503; this only proves the resolver itself never reaches for `pnpm`.
  it('throws PluginBundleNotBuiltError naming the plugin’s own build command, without building anything', async () => {
    const absent = {
      ...MVP_LIGHT_PROBE_PLUGIN,
      slug: 'plugin-that-does-not-exist',
    }

    await expect(loadDevelopmentPluginRelease(absent)).rejects.toBeInstanceOf(
      PluginBundleNotBuiltError
    )
    await expect(loadDevelopmentPluginRelease(absent)).rejects.toThrow(
      /pnpm -C plugins\/plugin-that-does-not-exist build/u
    )
  })
})
