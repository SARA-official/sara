import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { attestEntrypoint } from '../src/attestation'
import { SystemClock } from '../src/clock'
import { RunnerFault } from '../src/fault'
import type { AttestedPluginBundle, ReleaseBundleResolverPort } from '../src/ports'
import { invocation, releaseVerificationAttestation } from './helpers'

const temporaryPaths: string[] = []

const fixture = async (): Promise<{
  readonly root: string
  readonly entrypoint: string
  readonly entrypointHash: string
}> => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-attestation-'))
  temporaryPaths.push(root)
  await mkdir(join(root, 'backend'))
  const entrypoint = join(root, 'backend', 'index.mjs')
  const bytes = Buffer.from('export const fixture = true\n', 'utf8')
  await writeFile(entrypoint, bytes)
  return {
    root,
    entrypoint,
    entrypointHash: createHash('sha256').update(bytes).digest('hex'),
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  )
})

const resolverFor = (
  root: string,
  entrypointHash: string,
  overrides: Partial<AttestedPluginBundle> = {}
): ReleaseBundleResolverPort => ({
  resolve: async (authorization) => ({
    rootPath: root,
    immutableReleaseId: authorization.immutable_release_id,
    bundleSha256: authorization.bundle_sha256,
    contentTreeSha256: authorization.content_tree_sha256,
    manifestSha256: authorization.manifest_sha256,
    releaseVerificationAttestation,
    backendEntrypoint: authorization.backend_entrypoint,
    backendEntrypointSha256: entrypointHash,
    reviewed: true,
    signatureVerified: true,
    integrityVerified: true,
    immutable: true,
    ...overrides,
  }),
})

describe('release attestation', () => {
  it('resolves a regular entrypoint pinned to an immutable release and content hash', async () => {
    const files = await fixture()
    const authorization = {
      ...invocation(new Date(Date.now() + 10_000)).launch_authorization,
      backend_entrypoint_sha256: files.entrypointHash,
    }
    const attested = await attestEntrypoint(
      authorization,
      resolverFor(files.root, files.entrypointHash),
      new SystemClock()
    )
    expect(attested.entrypointPath).toBe(files.entrypoint)
  })

  it('rejects traversal before consulting the resolver', async () => {
    const files = await fixture()
    let resolverCalled = false
    const authorization = {
      ...invocation(new Date(Date.now() + 10_000)).launch_authorization,
      backend_entrypoint: '../escape.mjs',
      backend_entrypoint_sha256: files.entrypointHash,
    }
    await expect(
      attestEntrypoint(
        authorization,
        {
          resolve: async () => {
            resolverCalled = true
            return resolverFor(files.root, files.entrypointHash).resolve(authorization)
          },
        },
        new SystemClock()
      )
    ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_UNSAFE_BUNDLE_PATH' } })
    expect(resolverCalled).toBe(false)
  })

  it('rejects content attestation drift and entrypoint hash drift', async () => {
    const files = await fixture()
    const authorization = {
      ...invocation(new Date(Date.now() + 10_000)).launch_authorization,
      backend_entrypoint_sha256: files.entrypointHash,
    }
    await expect(
      attestEntrypoint(
        authorization,
        resolverFor(files.root, files.entrypointHash, { contentTreeSha256: 'f'.repeat(64) }),
        new SystemClock()
      )
    ).rejects.toBeInstanceOf(RunnerFault)
    await expect(
      attestEntrypoint(
        { ...authorization, backend_entrypoint_sha256: '0'.repeat(64) },
        resolverFor(files.root, '0'.repeat(64)),
        new SystemClock()
      )
    ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_CHECKSUM_MISMATCH' } })
    for (const drifted of [
      { ...authorization, manifest_sha256: 'f'.repeat(64) },
      { ...authorization, release_verification_attestation_sha256: 'f'.repeat(64) },
      { ...authorization, plugin_slug: 'different-plugin' },
    ]) {
      await expect(
        attestEntrypoint(drifted, resolverFor(files.root, files.entrypointHash), new SystemClock())
      ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' } })
    }
  })

  it('rejects a symlink entrypoint even when it resolves inside the bundle', async () => {
    const files = await fixture()
    await symlink('index.mjs', join(files.root, 'backend', 'linked.mjs'))
    const authorization = {
      ...invocation(new Date(Date.now() + 10_000)).launch_authorization,
      backend_entrypoint: 'backend/linked.mjs',
      backend_entrypoint_sha256: files.entrypointHash,
    }
    await expect(
      attestEntrypoint(
        authorization,
        resolverFor(files.root, files.entrypointHash),
        new SystemClock()
      )
    ).rejects.toMatchObject({ pluginError: { code: 'PLUGIN_RELEASE_ATTESTATION_INVALID' } })
  })
})
