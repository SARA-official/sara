import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  planInstallation,
  validatePluginManifestForActivation,
  type PluginManifest,
} from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

import { DEV_CONTROL_PLUGIN } from './release-bundle'

/**
 * DEV-402's exit proof for the declaration half: dev-control declares a plugin schema that the
 * activation boundary accepts, and the declaration describes the files that are actually there.
 *
 * This test lives in `apps/core` deliberately. `plugins/dev-control` has its own suite, but no
 * repository gate selects it — nothing under `scripts/validation` references `plugins/`, so a test
 * placed only in the plugin package would pass forever without ever running in CI. The gate has to
 * sit where the affected-scoped lanes look.
 *
 * The digest assertion is the load-bearing one. A manifest may declare any `sha256` it likes; if
 * nothing compares it to the file on disk, the declaration is decoration and an installer that
 * trusts it applies statements nobody reviewed.
 */
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const BUNDLE_ROOT = join(REPOSITORY_ROOT, 'plugins', DEV_CONTROL_PLUGIN.slug)
const MANIFEST_PATH = join(BUNDLE_ROOT, 'plugin.manifest.json')

const readManifest = (): unknown => JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
const sha256Of = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex')

describe('dev-control plugin manifest', () => {
  it('is accepted by the activation boundary', () => {
    const result = validatePluginManifestForActivation(readManifest())
    expect(result.success ? null : result).toBeNull()
    expect(result.activation_eligible).toBe(true)
  })

  it('describes the identity the runner host launches', () => {
    const manifest = readManifest() as PluginManifest
    expect(manifest.plugin.slug).toBe(DEV_CONTROL_PLUGIN.slug)
    expect(manifest.plugin.version).toBe(DEV_CONTROL_PLUGIN.version)
    expect(manifest.backend.entrypoint).toBe(DEV_CONTROL_PLUGIN.bundleEntrypoint)
    expect(manifest.handlers.map((handler) => handler.key)).toContain(DEV_CONTROL_PLUGIN.handlerKey)
  })

  it('declares migration digests that match the files on disk', () => {
    const manifest = readManifest() as PluginManifest
    expect(manifest.storage.migrations.length).toBeGreaterThan(0)
    for (const migration of manifest.storage.migrations) {
      expect(sha256Of(join(BUNDLE_ROOT, migration.path))).toBe(migration.sha256)
    }
  })

  it('declares UI surfaces whose entrypoints exist in the bundle', () => {
    const manifest = readManifest() as PluginManifest
    expect(manifest.ui.surfaces.length).toBeGreaterThan(0)
    for (const surface of manifest.ui.surfaces) {
      // A declared surface whose entrypoint is absent is a promise the gateway cannot keep, and a
      // manifest that validates structurally would not notice.
      expect(existsSync(join(BUNDLE_ROOT, surface.entrypoint))).toBe(true)
      expect(surface.route.startsWith('/')).toBe(true)
      // Every surface's scope must be a permission this plugin declares, or nothing can grant it.
      expect(manifest.permissions.map((permission) => permission.key)).toContain(
        surface.required_scope
      )
    }
  })

  it('plans fresh, then upgrade, then no-op against its own declarations', () => {
    const { migrations } = (readManifest() as PluginManifest).storage
    const applied = migrations.map(({ key, sha256 }) => ({ key, sha256 }))

    expect(planInstallation(migrations, []).kind).toBe('fresh')
    expect(planInstallation(migrations, applied).kind).toBe('no_op')
    if (migrations.length > 1) {
      expect(planInstallation(migrations, applied.slice(0, -1)).kind).toBe('upgrade')
    }
    // Two installations plan independently from the same declarations: the plan is a function of
    // (declared, applied) and carries no installation state of its own.
    expect(planInstallation(migrations, [])).toEqual(planInstallation(migrations, []))
  })
})
