import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import type { ProviderAttemptAccounting } from '../../ai-runtime/usage/ProviderAttemptAccounting'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { repositoryPath } from '../../tests/repositoryPath'
import {
  PreparedEmbeddingService,
  type PreparedEmbeddingRuntime,
} from '../prepared-work/PreparedEmbeddingService'
import {
  ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  type AtomicRetrievalRepresentationOwner,
} from './AtomicUnitRetrievalRepresentationTypes'
import {
  AtomicUnitRepresentationStore,
  createPreparedEmbeddingRepresentationEmbedder,
  KyselyAtomicUnitRepresentationPersistence,
  type AtomicUnitRepresentationMaterializeInput,
} from './AtomicUnitRepresentationStore'

/**
 * The database-backed half of AU-M05 / C9. The unit spec proves the store's decisions against an
 * in-memory persistence and a stubbed embedder; nothing there executes
 * `KyselyAtomicUnitRepresentationPersistence`, `createPreparedEmbeddingRepresentationEmbedder`, or
 * `PreparedEmbeddingService.embedRepresentationChunk`. This spec runs all three against the real
 * schema in the throwaway `pnpm test-db` container, with the reviewed migration applied and a
 * local HTTP endpoint standing in for the embedding provider.
 *
 *   pnpm test-db run --mode baseline --timeout 900 -- pnpm test:integration:core -- \
 *     src/services/atomic-units/AtomicUnitRepresentationStore.integration.test.ts
 *
 * `--mode baseline`, never `--mode migration`: the migration mode fails deterministically at
 * 009_add_timeline_indexes.sql (documented repository defect).
 */

const MIGRATION_PATH = repositoryPath(
  'database/forward/migrations/20260912030000_atomic_unit_representation_ownership_v1.sql'
)
const WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
const OPERATION_ID = 'op-representations-integration-1'
const EMBEDDING_VECTOR = [0.25, -0.5, 0.75]

function hash(seed: string): string {
  return seed.padEnd(64, '0').slice(0, 64)
}

describe('AtomicUnitRepresentationStore database integration (AU-M05 / C9)', () => {
  let db: Kysely<Database>
  let adminPool: pg.Pool
  let providerServer: Server
  let providerRequests = 0
  let tenantId: string
  let lineageObjectRefId: string
  const lineageSourceHash = hash('lineage-source')

  function storedOwner(index: number, headVersion = 1): AtomicRetrievalRepresentationOwner {
    return {
      schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
      tenant_id: tenantId,
      workspace_key: WORKSPACE_KEY,
      semantic_fingerprint: hash(`integration-fingerprint-${index}`),
      canonical_meaning_hash: hash(`integration-meaning-${index}`),
      kind: 'stored_unit',
      atomic_unit_id: `44444444-4444-4444-8444-44444444444${index}`,
      head_key: `integration-head-${index}`,
      head_version: headVersion,
    }
  }

  function virtualOwner(index: number): AtomicRetrievalRepresentationOwner {
    return {
      schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
      tenant_id: tenantId,
      workspace_key: WORKSPACE_KEY,
      semantic_fingerprint: hash(`integration-virtual-fingerprint-${index}`),
      canonical_meaning_hash: hash(`integration-virtual-meaning-${index}`),
      kind: 'virtual_unit',
      virtual_provider_id: 'chat-thread-facts',
      virtual_provider_version: '1.0.0',
      subject_object_ref_id: lineageObjectRefId,
      primary_scope_object_ref_id: lineageObjectRefId,
      source_generation: {
        object_ref_id: lineageObjectRefId,
        source_version: 1,
        source_hash: lineageSourceHash,
      },
    }
  }

  function materializeInput(
    owner: AtomicRetrievalRepresentationOwner,
    index: number
  ): AtomicUnitRepresentationMaterializeInput {
    return {
      owner,
      language: 'en',
      lineage: {
        object_ref_id: lineageObjectRefId,
        source_version: 1,
        source_hash: lineageSourceHash,
      },
      unit: {
        label_key: `meeting.meaning.${index}`,
        unit_type: 'fact',
        sensitivity: 'internal',
        value_json: { type: 'string', value: `Meaning number ${index} from the same chat turn` },
      },
      operation_id: OPERATION_ID,
    }
  }

  /**
   * Only the budget and attempt ledger is doubled — the established convention for accounted
   * provider calls in tests. Everything the fix is about (the provider egress policy, the
   * `prepared_chunk_embedding` upsert, the owner-tagged chunk write) runs for real.
   */
  function embeddingService(): PreparedEmbeddingService {
    const port = (providerServer.address() as AddressInfo).port
    const runtime: PreparedEmbeddingRuntime = {
      provider: 'jina',
      model: 'jina-embeddings-v3',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'integration-fixture-key',
      version: 1,
    }
    const accounting = {
      execute: async <T>(input: { execute: () => Promise<{ value: T }> }): Promise<T> =>
        (await input.execute()).value,
    } as unknown as ProviderAttemptAccounting
    return new PreparedEmbeddingService(db, runtime, accounting)
  }

  /** The public binding contract carries no row id, so tests address the row by its owner. */
  async function bindingRow(headKey: string) {
    return db
      .selectFrom('atomic_unit_representation_binding')
      .select(['id', 'exposure_state', 'binding_version', 'winning_operation_id'])
      .where('tenant_id', '=', tenantId)
      .where('owner_head_key', '=', headKey)
      .executeTakeFirstOrThrow()
  }

  function createStore(service = embeddingService()): AtomicUnitRepresentationStore {
    return new AtomicUnitRepresentationStore({
      persistence: new KyselyAtomicUnitRepresentationPersistence(db),
      embedder: createPreparedEmbeddingRepresentationEmbedder(service),
      logger: {
        info: () => {},
        warn: (payload, message) => {
          // Surfaced, not swallowed: an unexpected embedding failure would otherwise read as a
          // plain assertion mismatch with no cause.
          console.error(message, payload)
        },
        error: (payload, message) => {
          console.error(message, payload)
        },
      },
    })
  }

  beforeAll(async () => {
    db = createTestDb()
    adminPool = new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL,
      max: 1,
    })

    const applied = await adminPool.query<{ present: boolean }>(
      `SELECT to_regclass('public.atomic_unit_representation_binding') IS NOT NULL AS present`
    )
    if (!applied.rows[0]?.present) {
      await adminPool.query('BEGIN')
      try {
        await adminPool.query(readFileSync(MIGRATION_PATH, 'utf8'))
        await adminPool.query('COMMIT')
      } catch (error) {
        await adminPool.query('ROLLBACK')
        throw error
      }
    }
    // The migration is the point: without it there is no owner column and no binding table.
    const columns = await adminPool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'rag_chunk' AND column_name = 'owner_kind'`
    )
    expect(columns.rows).toHaveLength(1)

    providerServer = createServer((request, response) => {
      providerRequests += 1
      let body = ''
      request.on('data', (chunk) => {
        body += chunk
      })
      request.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { input?: string[] }
        const values = parsed.input ?? ['']
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            model: 'jina-embeddings-v3',
            usage: { total_tokens: 7 * values.length, prompt_tokens: 7 * values.length },
            data: values.map((_value, index) => ({ index, embedding: EMBEDDING_VECTOR })),
          })
        )
      })
    })
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve))

    tenantId = id()
    lineageObjectRefId = id()
    await ensureTenant(db, tenantId)
    await sql`
      INSERT INTO public.object_ref (
        id, tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage
      ) VALUES (
        ${lineageObjectRefId}, ${tenantId}, 'fixture_document', ${id()}, 'system_created',
        ${lineageSourceHash}, FALSE
      )
    `.execute(db)
  }, 60_000)

  afterAll(async () => {
    if (providerServer) await new Promise<void>((resolve) => providerServer.close(() => resolve()))
    if (db && tenantId) await cleanupTenant(db, tenantId)
    await db?.destroy()
    await adminPool?.end()
  })

  it('A1: three meanings on one source yield three tagged chunks, three embeddings, one lineage', async () => {
    const store = createStore()
    const owners = [storedOwner(1), storedOwner(2), virtualOwner(3)]
    const requestsBefore = providerRequests

    const results = []
    for (const [index, owner] of owners.entries()) {
      results.push(await store.materialize(materializeInput(owner, index + 1)))
    }

    expect(results.map((result) => result.outcome)).toEqual(['active', 'active', 'active'])
    expect(results.map((result) => result.binding.exposure_state)).toEqual([
      'active',
      'active',
      'active',
    ])
    // The real provider path ran once per representation.
    expect(providerRequests - requestsBefore).toBe(3)

    const chunks = await db
      .selectFrom('rag_chunk')
      .select(['id', 'object_ref_id', 'owner_kind', 'source_hash', 'chunk_hash'])
      .where('tenant_id', '=', tenantId)
      .where('owner_kind', '!=', 'source')
      .where('is_current', '=', true)
      .execute()
    expect(chunks).toHaveLength(3)
    expect(chunks.map((chunk) => chunk.owner_kind).sort()).toEqual([
      'stored_unit',
      'stored_unit',
      'virtual_unit',
    ])
    // One shared evidence lineage, and never the source object's own source_hash: every legacy
    // source-object join stays blind to these rows.
    expect(new Set(chunks.map((chunk) => chunk.object_ref_id))).toEqual(
      new Set([lineageObjectRefId])
    )
    expect(chunks.every((chunk) => chunk.source_hash !== lineageSourceHash)).toBe(true)
    expect(new Set(chunks.map((chunk) => chunk.chunk_hash)).size).toBe(3)

    const embeddings = await db
      .selectFrom('prepared_chunk_embedding')
      .select(['rag_chunk_id', 'object_ref_id', 'source_hash', 'status', 'embedding_dim'])
      .where('tenant_id', '=', tenantId)
      .where('is_current', '=', true)
      .execute()
    expect(embeddings).toHaveLength(3)
    expect(new Set(embeddings.map((row) => row.rag_chunk_id))).toEqual(
      new Set(chunks.map((chunk) => chunk.id))
    )
    expect(embeddings.every((row) => row.status === 'ready')).toBe(true)
    expect(embeddings.every((row) => row.embedding_dim === EMBEDDING_VECTOR.length)).toBe(true)
    expect(new Set(embeddings.map((row) => row.object_ref_id))).toEqual(
      new Set([lineageObjectRefId])
    )

    const bindings = await db
      .selectFrom('atomic_unit_representation_binding')
      .select(['exposure_state', 'lineage_object_ref_id', 'embedding_provider', 'binding_version'])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(bindings).toHaveLength(3)
    expect(bindings.every((row) => row.exposure_state === 'active')).toBe(true)
    expect(bindings.every((row) => row.lineage_object_ref_id === lineageObjectRefId)).toBe(true)
    expect(bindings.every((row) => row.embedding_provider === 'jina')).toBe(true)
  })

  it('A4: the database refuses active without artifact, embedding revision, and operation', async () => {
    const failing = embeddingService()
    // A provider that rejects: the binding must stop at `pending`, never reach `active`.
    const brokenServer = createServer((_request, response) => {
      response.writeHead(503, { 'Content-Type': 'application/json' })
      response.end('{}')
    })
    await new Promise<void>((resolve) => brokenServer.listen(0, '127.0.0.1', resolve))
    const brokenPort = (brokenServer.address() as AddressInfo).port
    const brokenService = new PreparedEmbeddingService(
      db,
      {
        provider: 'jina',
        model: 'jina-embeddings-v3',
        baseUrl: `http://127.0.0.1:${brokenPort}`,
        apiKey: 'integration-fixture-key',
        version: 1,
      },
      {
        execute: async <T>(input: { execute: () => Promise<{ value: T }> }): Promise<T> =>
          (await input.execute()).value,
      } as unknown as ProviderAttemptAccounting
    )

    try {
      const owner = storedOwner(4)
      const result = await createStore(brokenService).materialize(materializeInput(owner, 4))
      expect(result.outcome).toBe('embedding_failed')
      expect(result.binding.exposure_state).toBe('pending')
      expect(result.binding.winning_operation_id).toBeNull()

      const pending = await bindingRow('integration-head-4')
      expect(pending.exposure_state).toBe('pending')
      expect(pending.winning_operation_id).toBeNull()

      // The constraint, not only the service, forbids the promotion.
      await expect(
        sql`
          UPDATE public.atomic_unit_representation_binding
          SET exposure_state = 'active'
          WHERE tenant_id = ${tenantId}::uuid AND id = ${pending.id}::uuid
        `.execute(db)
      ).rejects.toThrow(/atomic_unit_representation_binding_active_check/)

      const recovered = await createStore(failing).materialize(materializeInput(owner, 4))
      expect(recovered.outcome).toBe('active')
      expect(recovered.binding.binding_version).toBe(2)
      expect(recovered.binding.winning_operation_id).toBe(OPERATION_ID)
    } finally {
      await new Promise<void>((resolve) => brokenServer.close(() => resolve()))
    }
  })

  it('A5: an owner generation mismatch demotes the persisted binding to stale', async () => {
    const store = createStore()
    const owner = storedOwner(5)
    const first = await store.materialize(materializeInput(owner, 5))
    expect(first.binding.exposure_state).toBe('active')

    const nextGeneration = { ...storedOwner(5, 2) }
    const read = await store.read({ owner: nextGeneration, language: 'en' })
    expect(read?.binding.exposure_state).toBe('stale')

    const persisted = await bindingRow('integration-head-5')
    expect(persisted.exposure_state).toBe('stale')

    const regenerated = await store.materialize(materializeInput(nextGeneration, 5))
    expect(regenerated.outcome).toBe('active')
    expect(regenerated.binding.binding_version).toBe(2)
    expect(regenerated.binding.owner_generation_hash).not.toBe(first.binding.owner_generation_hash)

    // The superseded artifact chunk is retired rather than left current alongside the new one.
    const chunkStates = await db
      .selectFrom('rag_chunk')
      .select(['is_current'])
      .where('tenant_id', '=', tenantId)
      .where('owner_kind', '!=', 'source')
      .where('source_hash', 'in', [
        first.binding.owner_generation_hash,
        regenerated.binding.owner_generation_hash,
      ])
      .execute()
    expect(chunkStates.filter((row) => row.is_current)).toHaveLength(1)
  })
})
