import { createHash } from 'node:crypto'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { ArtifactDatabase } from '../artifacts/types'
import type { Database } from '../config/database'

const storage = vi.hoisted(() => ({
  upload: vi.fn(),
  download: vi.fn(),
  listBuckets: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    storage: {
      from: () => storage,
      listBuckets: storage.listBuckets,
    },
  }),
}))
vi.mock('./prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerAssetById: vi.fn(async () => undefined) },
}))
vi.mock('./KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn(async () => undefined) }),
}))

import { CanonicalArtifactService } from '../artifacts/service'
import { AssetService } from './AssetService'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const OUTPUT_SLOT = '00000000-0000-4000-8000-00000000000c'
const OUTPUT_REVISION = '00000000-0000-4000-8000-00000000000d'
const OUTPUT_INSTANCE = '00000000-0000-4000-8000-00000000000e'
const OUTPUT_BYTES = Buffer.from('<svg><title>ready</title></svg>')

function scriptedDb() {
  const queries: CompiledQuery[] = []
  const state: { assetVersionId: string | null } = { assetVersionId: null }
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('from "artifact_output"')) {
          return {
            rows: [
              {
                id: OUTPUT_SLOT,
                tenant_id: TENANT,
                revision_id: OUTPUT_REVISION,
                format: 'svg',
                role: 'primary',
                state: 'ready',
                asset_version_id: state.assetVersionId,
                byte_sha256: createHash('sha256').update(OUTPUT_BYTES).digest('hex'),
                mime: 'image/svg+xml',
                size_bytes: OUTPUT_BYTES.byteLength,
              },
            ],
          }
        }
        if (query.sql.includes('from "artifact_revision"')) {
          return { rows: [{ id: OUTPUT_REVISION, tenant_id: TENANT, artifact_id: OUTPUT_INSTANCE }] }
        }
        if (query.sql.includes('from "artifact_instance"')) {
          return {
            rows: [
              {
                id: OUTPUT_INSTANCE,
                tenant_id: TENANT,
                owner_user_id: OWNER,
                deleted_at: null,
              },
            ],
          }
        }
        if (
          query.sql.includes('from "assets" as "a"') &&
          query.sql.includes('inner join "asset_versions" as "av"') &&
          query.sql.includes('select "av"."storage_bucket"')
        ) {
          const authorizedReadyRead =
            state.assetVersionId !== null &&
            query.parameters.includes(TENANT) &&
            query.parameters.includes(state.assetVersionId) &&
            query.parameters.includes('ready')
          return {
            rows: authorizedReadyRead
              ? [
                  {
                    storage_bucket: 'assets',
                    storage_path: `${TENANT}/generated/render.svg`,
                    checksum: createHash('sha256').update(OUTPUT_BYTES).digest('hex'),
                  },
                ]
              : [],
          }
        }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries, state }
}

function generatedInput() {
  return {
    tenant_id: TENANT,
    owner_id: OWNER,
    actor_type: 'system' as const,
    filename: 'render.svg',
    mime: 'image/svg+xml',
    bytes: OUTPUT_BYTES,
    source: {
      source_provider: 'sara',
      source_object_id: 'artifact_render:test:svg',
    },
  }
}

describe('AssetService generated artifact outputs', () => {
  it('keeps renderer bytes readable immediately while ordinary generated images still queue transforms', async () => {
    storage.upload.mockReset().mockResolvedValue({ data: {}, error: null })
    storage.download.mockReset().mockResolvedValue({
      data: { arrayBuffer: async () => OUTPUT_BYTES },
      error: null,
    })
    storage.listBuckets.mockReset().mockResolvedValue({ data: [{ name: 'assets' }], error: null })
    storage.remove.mockReset().mockResolvedValue({ data: [], error: null })

    const outputDb = scriptedDb()
    const outputAssets = new AssetService(outputDb.db)
    const output = await outputAssets.createGeneratedArtifactOutputFromBuffer(generatedInput())
    outputDb.state.assetVersionId = output.asset_version_id
    const artifactService = new CanonicalArtifactService(
      outputDb.db as unknown as Kysely<ArtifactDatabase>,
      undefined,
      (input) => outputAssets.readPersistedVersion(input)
    )
    const loadedOutput = await artifactService.loadOutputBytes(OUTPUT_SLOT, {
      tenant_id: TENANT,
      owner_user_id: OWNER,
    })

    expect(loadedOutput.bytes).toEqual(OUTPUT_BYTES)
    expect(loadedOutput.mime).toBe('image/svg+xml')
    expect(loadedOutput.size_bytes).toBe(OUTPUT_BYTES.byteLength)
    expect(
      outputDb.queries.some(
        (query) =>
          query.sql.includes('insert into "asset_versions"') && query.parameters.includes('ready')
      )
    ).toBe(true)
    expect(outputDb.queries.some((query) => query.sql.includes('insert into "asset_processing_jobs"'))).toBe(
      false
    )
    expect(
      outputDb.queries.some(
        (query) =>
          query.sql.includes('update "asset_versions"') && query.parameters.includes('processing')
      )
    ).toBe(false)

    const ordinaryDb = scriptedDb()
    const ordinaryAssets = new AssetService(ordinaryDb.db)
    await ordinaryAssets.createGeneratedAssetFromBuffer({
      ...generatedInput(),
      audit_source: 'generated_asset',
    })

    expect(
      ordinaryDb.queries.some(
        (query) =>
          query.sql.includes('update "asset_versions"') && query.parameters.includes('processing')
      )
    ).toBe(true)
    expect(
      ordinaryDb.queries.some(
        (query) =>
          query.sql.includes('insert into "asset_processing_jobs"') &&
          query.parameters.includes('image_transform')
      )
    ).toBe(true)
  })
})


describe('5.46 textless render output diagnosis', () => {
  it.each(['readable', 'foreign or deleted', 'no_ai_usage'])(
    'distinguishes unavailable text from authorization: %s', async access => {
      const queries: CompiledQuery[] = []
      const driver = new DummyDriver()
      driver.acquireConnection = async () => ({
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query)
          const authorized = query.sql.includes('from "asset_versions" as "version"')
          return { rows: authorized && access !== 'foreign or deleted'
            ? [{ id: OUTPUT_REVISION, no_ai_usage: access === 'no_ai_usage', metadata: { source: 'artifact_render_worker' } }] : [] }
        },
        async *streamQuery() { throw new Error('no streaming') },
      }) as never
      const db = new Kysely<Database>({ dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
        createIntrospector: instance => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      } })
      try {
        const result = await new AssetService(db).ensureDocumentTextForRead({
          tenantId: TENANT, userId: OWNER, assetId: OUTPUT_SLOT, assetVersionId: OUTPUT_REVISION })
        expect(result.available).toBe(false)
        expect(queries[0]!.parameters).toEqual(expect.arrayContaining([TENANT, OWNER, OUTPUT_SLOT, OUTPUT_REVISION]))
        if (access === 'readable') {
          expect(result).toMatchObject({ reasonCode: 'ASSET_TEXT_UNAVAILABLE',
            reason: 'no readable text for this file (generated document / render output) - content not searchable' })
          expect(queries.some(query => query.sql.includes('artifact_output'))).toBe(true)
          expect(queries.some(query => query.sql.includes('from "assets"'))).toBe(false)
        } else {
          expect(result.reasonCode).toBe('PERMISSION_DENIED')
          expect(queries).toHaveLength(1)
        }
      } finally { await db.destroy() }
    })
})
