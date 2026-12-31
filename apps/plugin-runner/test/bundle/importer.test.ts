import { describe, expect, it } from 'vitest'
import { PLUGIN_RUNTIME_VERSION_SET_V1 } from '@sara/plugin-contracts'

import * as publicBundleApi from '../../src/bundle'
import {
  BundleValidationError,
  assertLimits,
  createProductionBundleImporter,
  createProductionBundleResolver,
  parseAndValidateManifest,
  validateArchivePath,
  type ArchiveSourcePort,
  type BundleImportLimits,
  type BundleImportRequest,
} from '../../src/bundle'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

const limits: BundleImportLimits = {
  maximumArchiveBytes: 16_384,
  maximumEntries: 16,
  maximumPathBytes: 160,
  maximumFileBytes: 4_096,
  maximumExpandedBytes: 12_288,
  maximumCompressionRatio: 100,
  maximumManifestBytes: 4_096,
}

const request: BundleImportRequest = {
  contentTree: null,
  detachedSignature: null,
  releaseId: '00000000-0000-4000-8000-000000000001',
  pluginVersionId: '00000000-0000-4000-8000-000000000002',
  pluginSlug: 'hello-plugin',
  pluginVersion: '1.2.3',
  expectedRuntimeVersions: PLUGIN_RUNTIME_VERSION_SET_V1,
  sbom: { path: 'sbom.json', sha256: HASH_A },
  buildReport: { path: 'build-report.json', sha256: HASH_B },
  trustStore: {
    storeId: 'publisher-trust',
    revision: '7',
    rootSha256: HASH_A,
    keyRecordSha256: HASH_B,
  },
  publication: {
    publicationId: '00000000-0000-4000-8000-000000000003',
    publisherInstanceId: '00000000-0000-4000-8000-000000000004',
    atomicSwitchSha256: HASH_A,
  },
}

class TrackingSource implements ArchiveSourcePort {
  opens = 0

  async *open(): AsyncIterable<Uint8Array> {
    this.opens += 1
    yield Buffer.from('must-not-be-read')
  }
}

describe('blocked production bundle composition', () => {
  it('fails closed with a stable code before reading archive bytes', async () => {
    const source = new TrackingSource()
    const result = await createProductionBundleImporter().import(source, request)
    expect(result).toEqual({
      status: 'rejected',
      code: 'PRODUCTION_AUTHORITY_UNAVAILABLE',
    })
    expect(source.opens).toBe(0)
  })

  it('does not accept look-alike Core, key, store, or sealed-root capabilities', async () => {
    let calls = 0
    const lookAlike = new Proxy(
      {
        authorize: async () => ({ reviewed: true }),
        findPublicKey: async () => Buffer.alloc(32),
        stageArchive: async () => ({ status: 'installed' }),
        sealedReadOnly: true,
      },
      {
        get(target, property, receiver) {
          calls += 1
          return Reflect.get(target, property, receiver)
        },
      }
    )
    const runtimeFactory = createProductionBundleImporter as unknown as (
      ...forged: readonly unknown[]
    ) => ReturnType<typeof createProductionBundleImporter>
    const source = new TrackingSource()
    const importer = runtimeFactory(lookAlike, lookAlike, lookAlike, lookAlike)
    expect(await importer.import(source, request)).toEqual({
      status: 'rejected',
      code: 'PRODUCTION_AUTHORITY_UNAVAILABLE',
    })
    expect(source.opens).toBe(0)
    expect(calls).toBe(0)
  })

  it('does not expose the rejected structural issuer and lookup constructors', () => {
    expect(publicBundleApi).not.toHaveProperty('BundleImporter')
    expect(publicBundleApi).not.toHaveProperty('ContentAddressedBundleResolver')
  })

  it('blocks resolver look-alikes instead of converting truth flags into trust', async () => {
    let lookups = 0
    const lookAlike = {
      async findByImmutableReleaseId() {
        lookups += 1
        return {
          reviewed: true,
          signatureVerified: true,
          integrityVerified: true,
          immutable: true,
        }
      },
    }
    const runtimeFactory = createProductionBundleResolver as unknown as (
      forged?: unknown
    ) => ReturnType<typeof createProductionBundleResolver>
    const resolver = runtimeFactory(lookAlike)
    await expect(
      resolver.resolve({
        immutable_release_id: request.releaseId,
        bundle_sha256: HASH_A,
        content_tree_sha256: HASH_B,
        backend_entrypoint: 'backend/index.mjs',
        backend_entrypoint_sha256: HASH_A,
      } as never)
    ).rejects.toEqual(expect.objectContaining({ code: 'PRODUCTION_AUTHORITY_UNAVAILABLE' }))
    expect(lookups).toBe(0)
  })
})

describe('pure bundle validation', () => {
  it('rejects malformed limits, byte-bounded paths, and traversal', () => {
    expect(() => assertLimits(limits)).not.toThrow()
    expect(() => assertLimits({ ...limits, maximumEntries: 0 })).toThrow(RangeError)
    expect(() => validateArchivePath('../escape', limits.maximumPathBytes)).toThrow(
      BundleValidationError
    )
    expect(() => validateArchivePath('é', 1)).toThrow(
      expect.objectContaining({ code: 'ARCHIVE_PATH_INVALID' })
    )
  })

  it('uses fatal UTF-8 decoding before manifest trust', () => {
    expect(() => parseAndValidateManifest(Buffer.from([0xc3, 0x28]))).toThrow(
      expect.objectContaining({ code: 'MANIFEST_INVALID' })
    )
    expect(() => parseAndValidateManifest(Buffer.from('{"schema_version":"1"}', 'utf8'))).toThrow(
      expect.objectContaining({ code: 'MANIFEST_INVALID' })
    )
  })
})
