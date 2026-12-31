import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { getRuntimeBuildMetadata } from './RuntimeInstanceHeartbeatService'

const originalPath = process.env.SARA_BUILD_METADATA_PATH
const originalCommit = process.env.BUILD_COMMIT
const originalBuildTime = process.env.BUILD_TIME
const files: string[] = []

afterEach(async () => {
  if (originalPath === undefined) delete process.env.SARA_BUILD_METADATA_PATH
  else process.env.SARA_BUILD_METADATA_PATH = originalPath
  if (originalCommit === undefined) delete process.env.BUILD_COMMIT
  else process.env.BUILD_COMMIT = originalCommit
  if (originalBuildTime === undefined) delete process.env.BUILD_TIME
  else process.env.BUILD_TIME = originalBuildTime
  await Promise.all(files.splice(0).map((file) => rm(file, { force: true })))
})

describe('runtime build metadata', () => {
  it('prefers immutable bundle metadata over stale process environment values', async () => {
    const file = join(tmpdir(), `sara-build-metadata-${crypto.randomUUID()}.json`)
    files.push(file)
    await writeFile(
      file,
      JSON.stringify({
        schema: 'sara.runtime-build-metadata.v1',
        service_version: '2.0.0',
        build_commit: 'bundle-commit',
        build_time: '2026-07-10T10:00:00.000Z',
        build_dirty: false,
        capability_registry_digest: 'a'.repeat(64),
      })
    )
    process.env.SARA_BUILD_METADATA_PATH = file
    process.env.BUILD_COMMIT = 'stale-pm2-commit'

    expect(getRuntimeBuildMetadata()).toEqual({
      service_version: '2.0.0',
      build_commit: 'bundle-commit',
      build_time: '2026-07-10T10:00:00.000Z',
      build_dirty: false,
      capability_registry_digest: 'a'.repeat(64),
      metadata_source: 'bundle_manifest',
    })
  })

  it('uses environment metadata only when no valid bundle manifest exists', () => {
    process.env.SARA_BUILD_METADATA_PATH = join(tmpdir(), `missing-${crypto.randomUUID()}.json`)
    process.env.BUILD_COMMIT = 'environment-commit'
    process.env.BUILD_TIME = '2026-12-17T16:40:35+01:00'

    expect(getRuntimeBuildMetadata()).toMatchObject({
      build_commit: 'environment-commit',
      build_time: '2026-12-17T16:40:35+01:00',
      build_dirty: null,
      metadata_source: 'environment',
    })
    expect(getRuntimeBuildMetadata().capability_registry_digest).toMatch(/^[0-9a-f]{64}$/u)
  })
})
