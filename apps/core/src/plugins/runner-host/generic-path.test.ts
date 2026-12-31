import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { runDevelopmentPluginOnce } from './index'
import {
  DEVELOPMENT_PLUGINS,
  DEV_CONTROL_PLUGIN,
  MVP_LIGHT_PROBE_PLUGIN,
  loadDevelopmentPluginRelease,
  type DevelopmentPluginIdentity,
} from './release-bundle'

/**
 * DEV-401's exit proof: two different plugins reach the runtime through one path.
 *
 * The value of running both is that a Core-side special case cannot hide. A host that had grown a
 * branch for the probe would still pass a probe-only test; it fails here, because `dev-control`
 * carries different record identifiers, a different handler key, and its own modules inside the
 * bundle. The assertion on `projector_state_sha256` is what separates *"a child ran"* from *"this
 * plugin's own code ran"*: that digest is produced by `plugins/dev-control/projector/src`, which
 * only exists in the child because the plugin's own build step bundled it.
 *
 * Each plugin is built here by invoking **its own** build step. Core never compiles a plugin — the
 * host reads an already-built artifact and refuses when it is missing — so the test drives the same
 * command a developer runs, then hands the result to the host untouched.
 */
const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const GENERIC_PATH_TIMEOUT_MS = 60_000

const buildPluginBundle = async (identity: DevelopmentPluginIdentity): Promise<void> => {
  await execFileAsync('node', ['build-bundle.mjs'], {
    cwd: resolve(REPOSITORY_ROOT, 'plugins', identity.slug),
  })
}

describe('development plugin generic path', () => {
  it(
    'builds, resolves and runs every development plugin through the same host',
    async () => {
      for (const identity of DEVELOPMENT_PLUGINS) {
        await buildPluginBundle(identity)

        const release = await loadDevelopmentPluginRelease(identity)
        expect(release.identity).toBe(identity)
        expect(release.backendEntrypoint).toBe(identity.bundleEntrypoint)
        expect(release.attestation.plugin_slug).toBe(identity.slug)
        expect(release.attestation.bundle_sha256).toBe(release.backendEntrypointSha256)

        const run = await runDevelopmentPluginOnce(identity, { triggered_by: 'generic-path-test' })
        expect(run.pluginSlug).toBe(identity.slug)
        expect(run.handlerKey).toBe(identity.handlerKey)
        expect(run.outcome.status).toBe('completed')
        if (run.outcome.status !== 'completed') return
        expect(run.outcome.completion.error).toBeNull()
        expect(run.outcome.completion.attemptState).toBe('succeeded')
        expect(run.outcome.completion.result).toMatchObject({
          plugin: identity.slug,
          handler: identity.handlerKey,
          echoed_input: { triggered_by: 'generic-path-test' },
        })
      }
    },
    GENERIC_PATH_TIMEOUT_MS
  )

  it(
    'runs dev-control’s own modules inside the child, not a Core-side stand-in',
    async () => {
      await buildPluginBundle(DEV_CONTROL_PLUGIN)
      const run = await runDevelopmentPluginOnce(DEV_CONTROL_PLUGIN, { triggered_by: 'dev-401' })
      expect(run.outcome.status).toBe('completed')
      if (run.outcome.status !== 'completed') return
      expect(run.outcome.completion.attemptState).toBe('succeeded')
      // Produced by `plugins/dev-control/projector/src`, executing in the plugin child.
      expect(run.outcome.completion.result).toMatchObject({
        projector_state_version: 1,
        projector_stream_count: 0,
        projector_state_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown as string,
      })
      expect(run.outcome.completion.result).not.toMatchObject({ process_id: process.pid })
    },
    GENERIC_PATH_TIMEOUT_MS
  )

  it('gives each plugin its own installation, plugin and release identity', () => {
    const collidable = ['installation', 'plugin', 'pluginVersion', 'release'] as const
    for (const field of collidable) {
      const seen = DEVELOPMENT_PLUGINS.map((identity) => identity.ids[field])
      expect(new Set(seen).size).toBe(DEVELOPMENT_PLUGINS.length)
    }
    // The tenant is the one identifier they are meant to share.
    expect(DEV_CONTROL_PLUGIN.ids.tenant).toBe(MVP_LIGHT_PROBE_PLUGIN.ids.tenant)
  })

  it('names the plugin’s own build command when its bundle is missing', async () => {
    const absent: DevelopmentPluginIdentity = {
      ...DEV_CONTROL_PLUGIN,
      slug: 'plugin-that-was-never-built',
    }
    await expect(loadDevelopmentPluginRelease(absent)).rejects.toThrow(
      /pnpm -C plugins\/plugin-that-was-never-built build/u
    )
  })
})
