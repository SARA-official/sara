import {
  Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../../db/connection'
import { assertPreparedSourceCurrent } from './PreparedChunkService'
import { PreparedEmbeddingService } from './PreparedEmbeddingService'
import {
  AtomicUnitRepresentationStore,
  createPreparedEmbeddingRepresentationEmbedder,
} from '../atomic-units/AtomicUnitRepresentationStore'
import { PreparedAtomicUnitRepresentationService } from './PreparedAtomicUnitRepresentationService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createAtomicContextService } from '../atomic-units/AtomicContextService'
import { isWorkerDrainRequested } from '../../workers/workerDrainControl'

vi.mock('./PreparedChunkService', () => ({ assertPreparedSourceCurrent: vi.fn() }))
vi.mock('./PreparedEmbeddingService', () => ({ PreparedEmbeddingService: vi.fn() }))
vi.mock('../atomic-units/AtomicContextService', () => ({ createAtomicContextService: vi.fn() }))
vi.mock('../atomic-units/AtomicUnitStore', () => ({ TENANT_WORKSPACE_KEY: '00000000-0000-0000-0000-000000000000' }))
const writeBinding = vi.hoisted(() => vi.fn(async () => null))
vi.mock('../atomic-units/AtomicUnitRepresentationStore', () => ({
  KyselyAtomicUnitRepresentationPersistence: class { updateBinding() { return writeBinding() } },
  AtomicUnitRepresentationStore: vi.fn(),
  createPreparedEmbeddingRepresentationEmbedder: vi.fn(),
}))
vi.mock('../../db/connection', () => ({ resolveTenantConnection: vi.fn() }))

vi.mock('../../workers/workerDrainControl', () => ({ isWorkerDrainRequested: vi.fn(() => false) }))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const objectRefId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const correctionUnitId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const userId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const workspaceKey = '00000000-0000-0000-0000-000000000000'
const sourceHash = 'a'.repeat(64)

function correctionDatabase(count: string, generation: string) {
  return createRecordingKysely(index => index === 0 ? [{ user_id: userId }] : [{ count, generation }])
}

beforeEach(() => {
  vi.mocked(assertPreparedSourceCurrent).mockReset().mockResolvedValue({ source_hash: 'a'.repeat(64) } as any)
})

describe('exact corrected-unit representation', () => {
  it('generates only the selected still-current active correction with current source lineage', async () => {
    const { db, queries } = correctionDatabase('1', 'corrected-generation')
    const result = await db.transaction().execute(trx =>
      new PreparedAtomicUnitRepresentationService(trx).generation({ tenantId, objectRefId, correctionUnitId }))

    expect(result).toMatchObject({ generation: 'corrected-generation', hasCurrentHeads: true })
    const statement = queries[1]!.sql.replace(/\s+/g, ' ')
    expect(statement).toContain('head.current_unit_id::text=')
    expect(statement).toContain("correction.transition_type='user_correct'")
    expect(statement).toContain("current_head.exposure_state='active'")
    expect(statement).toContain('lineage.source_version=source.source_version::text')
    expect(queries[1]!.parameters).toContain(correctionUnitId)
  })

  it('does no rendering or provider work when no active corrected head remains', async () => {
    const { db, queries } = correctionDatabase('0', 'empty')
    const result = await db.transaction().execute(trx =>
      new PreparedAtomicUnitRepresentationService(trx).prepare({ tenantId, objectRefId, correctionUnitId }))
    expect(result).toEqual({ indexedCount: 0, unavailable: false })
    expect(queries).toHaveLength(2)
  })

  it('fails a changed exact-unit generation before rendering or provider work', async () => {
    const { db } = correctionDatabase('1', 'changed')
    await expect(db.transaction().execute(trx =>
      new PreparedAtomicUnitRepresentationService(trx).prepare({
        tenantId, objectRefId, correctionUnitId, expectedGeneration: 'original',
      }))).rejects.toThrow('ATOMIC_REPRESENTATION_GENERATION_CHANGED')
  })

  it('rejects a different authenticated actor before representation runtime resolution', async () => {
    const { db, queries } = correctionDatabase('1', 'current')
    await expect(runWithDatabaseTenantContext({ tenantId, userId: 'another-actor' }, () =>
      db.transaction().execute(trx =>
        new PreparedAtomicUnitRepresentationService(trx).prepare({ tenantId, objectRefId, correctionUnitId }))))
      .rejects.toThrow('POLICY_CORRECTION_ACTOR_MISMATCH')
    expect(queries).toHaveLength(1)
  })

  it('rejects a durable delivery running as a different actor before reading its generation', async () => {
    const { db, queries } = correctionDatabase('1', 'current')
    await expect(runWithDatabaseTenantContext({ tenantId, userId: 'another-actor' }, () =>
      new PreparedAtomicUnitRepresentationService(db).generation({
        tenantId, objectRefId, expectedActorUserId: userId,
      }))).rejects.toThrow('ATOMIC_REPRESENTATION_ACTOR_CHANGED')
    expect(queries).toHaveLength(0)
  })
})

it('binds a historical dev.decision without a head through the canonical representation store', async () => {
  const canonical = await vi.importActual<typeof import('../atomic-units/AtomicUnitRepresentationStore')>(
    '../atomic-units/AtomicUnitRepresentationStore'
  )
  const persistence = new canonical.InMemoryAtomicUnitRepresentationPersistence()
  vi.mocked(AtomicUnitRepresentationStore).mockImplementation(deps =>
    new canonical.AtomicUnitRepresentationStore({ ...deps, persistence })
  )

  const runtime = {
    provider: 'openai', model: 'text-embedding-3-small', version: 1,
    baseUrl: 'https://api.openai.com', credentialId: 'fixture', actorUserId: userId, apiKey: 'fixture',
  }
  vi.mocked(PreparedEmbeddingService).mockImplementation(() => ({
    resolveRuntimeForObject: async () => runtime,
  }) as unknown as PreparedEmbeddingService)
  vi.mocked(createPreparedEmbeddingRepresentationEmbedder).mockReturnValue({
    embed: async input => ({
      rag_chunk_id: input.rag_chunk_id, vector_hash: 'b'.repeat(64),
      provider: runtime.provider, model: runtime.model, runtime: 'fixture',
      dimensions: 1536, index_contract: 'fixture',
    }),
  })

  vi.mocked(assertPreparedSourceCurrent).mockResolvedValue({
    id: objectRefId, object_id: objectRefId, object_type: 'dev_ledger_event', owner_user_id: userId,
    creator_user_id: userId, source_provider: 'knowledge-door', source_hash: sourceHash, source_identity: null,
  })
  const owner = {
    id: correctionUnitId, unit_id: correctionUnitId, subject_ref: objectRefId, workspace_key: workspaceKey,
    head_key: null, head_version: null, label_key: 'dev.decision', unit_type: 'decision',
    value_json: { type: 'string', value: 'Fixture Ledger decision' }, sensitivity: 'internal',
    semantic_fingerprint: 'c'.repeat(64), canonical_meaning_hash: 'd'.repeat(64), source_version: '1',
  }
  const generation = { count: '1', generation: 'ledger-generation' }
  const { db, queries } = createRecordingKysely(index => {
    if (index === 0 || index === 7) return [generation]
    if (index === 1) return [{ user_id: userId }]
    return [owner]
  })
  const result = await db.transaction().execute(trx => new PreparedAtomicUnitRepresentationService(trx)
    .prepare({ tenantId, objectRefId, expectedGeneration: generation.generation }))

  expect(queries[0]!.sql).toContain('ORDER BY id')
  expect(queries[2]!.sql).toContain('LEFT JOIN LATERAL')
  expect(result).toEqual({ indexedCount: 1, unavailable: false })
  expect(persistence.bindings).toEqual([expect.objectContaining({
    owner_atomic_unit_id: owner.unit_id, owner_head_key: null, owner_head_version: null,
    exposure_state: 'active', embedding_model: 'text-embedding-3-small', embedding_dimensions: 1536,
  })])
  expect(persistence.chunks).toEqual([expect.objectContaining({
    chunk_text: 'dev.decision (decision): Fixture Ledger decision',
  })])
})

it('hands the job back during a worker drain and resumes from the stored Units without paying twice', async () => {
  const canonical = await vi.importActual<typeof import('../atomic-units/AtomicUnitRepresentationStore')>(
    '../atomic-units/AtomicUnitRepresentationStore'
  )
  const persistence = new canonical.InMemoryAtomicUnitRepresentationPersistence()
  vi.mocked(AtomicUnitRepresentationStore).mockImplementation(deps =>
    new canonical.AtomicUnitRepresentationStore({ ...deps, persistence })
  )
  const runtime = {
    provider: 'openai', model: 'text-embedding-3-small', version: 1,
    baseUrl: 'https://api.openai.com', credentialId: 'fixture', actorUserId: userId, apiKey: 'fixture',
  }
  vi.mocked(PreparedEmbeddingService).mockImplementation(() => ({
    resolveRuntimeForObject: async () => runtime,
  }) as unknown as PreparedEmbeddingService)
  const embed = vi.fn(async (input: { rag_chunk_id: string }) => ({
    rag_chunk_id: input.rag_chunk_id, vector_hash: 'b'.repeat(64),
    provider: runtime.provider, model: runtime.model, runtime: 'fixture',
    dimensions: 1536, index_contract: 'fixture',
  }))
  vi.mocked(createPreparedEmbeddingRepresentationEmbedder).mockReturnValue({ embed } as any)
  vi.mocked(assertPreparedSourceCurrent).mockResolvedValue({
    id: objectRefId, object_id: objectRefId, object_type: 'dev_ledger_event', owner_user_id: userId,
    creator_user_id: userId, source_provider: 'knowledge-door', source_hash: sourceHash, source_identity: null,
  })
  const owners = ['1', '2', '3'].map(n => ({
    id: n.repeat(8) + '-0000-4000-8000-000000000000', unit_id: n.repeat(8) + '-0000-4000-8000-000000000000',
    subject_ref: objectRefId, workspace_key: workspaceKey, head_key: null, head_version: null,
    label_key: 'dev.decision', unit_type: 'decision', value_json: { type: 'string', value: 'Fixture ' + n },
    sensitivity: 'internal', semantic_fingerprint: n.repeat(64), canonical_meaning_hash: 'd'.repeat(64),
    source_version: '1',
  }))
  const recording: ReturnType<typeof createRecordingKysely> = createRecordingKysely(index => {
    const { sql, parameters } = recording.queries[index]!
    if (sql.includes('generation')) return [{ count: '3', generation: 'ledger-generation' }]
    if (sql.includes('user_profiles')) return [{ user_id: userId }]
    const one = owners.filter(owner => parameters.includes(owner.unit_id))
    return one.length ? one : owners
  })
  const run = () => recording.db.transaction().execute(trx => new PreparedAtomicUnitRepresentationService(trx)
    .prepare({ tenantId, objectRefId, expectedGeneration: 'ledger-generation' }))

  // The switch goes up once the first Unit is active. The yield then fires in the check after it,
  // so that binding is kept.
  vi.mocked(isWorkerDrainRequested).mockImplementation(() => persistence.bindings.some(b => b.exposure_state === 'active'))
  await expect(run()).rejects.toMatchObject({ message: 'PREPARED_WORKER_DRAIN_YIELD' })
  expect(embed).toHaveBeenCalledTimes(1)

  vi.mocked(isWorkerDrainRequested).mockReturnValue(false)
  await expect(run()).resolves.toEqual({ indexedCount: 3, unavailable: false })
  expect(embed).toHaveBeenCalledTimes(3)
  expect(persistence.bindings).toHaveLength(3)
})

describe('current Unit lookup', () => {
  const unitId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const owner = {
    unit_id: unitId, subject_ref: objectRefId, head_key: 'k'.repeat(64), head_version: '3', sensitivity: 'internal',
  }
  const entry = (sourceState?: 'active' | 'inactive') => ({
    assertion: {
      unit_id: unitId, label_key: 'contact.email', unit_type: 'fact', value: 'x', ...(sourceState ? { source_state: sourceState } : {}),
      lineage: {
        semantic_fingerprint: 'f'.repeat(64), canonical_meaning_hash: 'c'.repeat(64),
        sources: [{ object_ref_id: objectRefId, source_hash: sourceHash, source_version: '2' }],
      },
    },
    head: { head_key_hash: owner.head_key, head_version: 3, exposure_state: 'active' },
  })
  const lookup = (page: unknown) => {
    const readV2 = vi.fn(async () => page)
    vi.mocked(createAtomicContextService).mockReturnValue({ readV2 } as any)
    const { db } = createRecordingKysely(() => [])
    return { readV2, run: () => (new PreparedAtomicUnitRepresentationService(db) as any)
      .currentRepresentationUnit({ tenantId, objectRefId }, sourceHash, userId, owner) }
  }

  it('reads only the searched Unit, once, under the same tenant and user', async () => {
    const { readV2, run } = lookup({ current: { units: [entry()] }, continuation_ref: null })
    await expect(run()).resolves.toMatchObject({ sourceVersion: '2', semanticFingerprint: 'f'.repeat(64) })
    expect(readV2).toHaveBeenCalledTimes(1)
    expect(readV2).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: tenantId, user_id: userId, object_ref_id: objectRefId, profile: 'current', limit: 100 }),
      { tenantId, userId, exactUnitIds: [unitId] },
    )
  })

  it('treats a Unit whose source is inactive as absent, as before', async () => {
    const { run } = lookup({ current: { units: [entry('inactive')] }, continuation_ref: null })
    await expect(run()).resolves.toBeNull()
  })
})

describe('representation activation transaction', () => {
  const unitId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const owner = {
    id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', unit_id: unitId, subject_ref: objectRefId, workspace_key: workspaceKey,
    head_key: 'a1'.repeat(32), head_version: '3', sensitivity: 'internal',
  }

  /** Runs one Unit through prepare up to the real activation and records what the database sees. */
  async function activate(source: { hash?: string; deleted?: boolean; noAi?: boolean; deleteAfterConflict?: boolean } = {}, door = false, commitErrors: string[] = []) {
    const events: string[] = []
    const rowsFor = (sql: string): unknown[] => {
      if (sql.includes('from "user_roles"')) return door && events.includes('begin serializable') ? [] : [{ role: 'user' }]
      if (sql.includes('AS generation') || sql.includes('as generation')) return [{ count: '1', generation: 'g' }]
      if (sql.includes('from "user_profiles"')) return [{ user_id: userId }]
      if (sql.includes('from "object_ref"')) {
        // The row is only filtered out if the statement really asks for it.
        if (source.deleted && sql.includes('"deleted_at" is null')) return []
        if (source.noAi && sql.includes('"no_ai_usage" = ')) return []
        return [{ source_hash: source.hash ?? sourceHash }]
      }
      if (sql.includes('from "atomic_unit_head"')) return [{ id: owner.id }]
      if (sql.includes('from "atomic_unit_representation_binding"')) return [{ artifact_rag_chunk_id: 'chunk' }]
      if (sql.includes('from "prepared_chunk_embedding"')) return [{ rag_chunk_id: 'chunk' }]
      if (sql.startsWith('update ')) return []
      return [owner]
    }
    const connection: DatabaseConnection = {
      async executeQuery<R>({ sql }: { sql: string }) {
        events.push(sql)
        return { rows: rowsFor(sql) as R[] }
      },
      // eslint-disable-next-line require-yield
      async *streamQuery<R>(): AsyncIterableIterator<{ rows: R[] }> {
        throw new Error('not used')
      },
    }
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => ({
          init: async () => undefined,
          acquireConnection: async () => connection,
          beginTransaction: async (_connection, settings) => { events.push(`begin ${settings.isolationLevel}`) },
          commitTransaction: async () => {
            events.push('commit')
            const code = commitErrors.shift()
            if (code) {
              if (source.deleteAfterConflict) source.deleted = true
              throw Object.assign(new Error('transaction conflict'), { code })
            }
          },
          rollbackTransaction: async () => { events.push('rollback') },
          releaseConnection: async () => undefined,
          destroy: async () => undefined,
        }),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    writeBinding.mockClear()
    vi.mocked(isWorkerDrainRequested).mockReturnValue(false)
    // Succeeds every time: the source changes after the check outside the transaction.
    vi.mocked(assertPreparedSourceCurrent).mockImplementation(async () => {
      events.push('assert-current')
      return {
        id: objectRefId, object_id: objectRefId, object_type: 'chat_message', owner_user_id: userId,
        creator_user_id: userId, source_provider: 'sara-chat', source_hash: sourceHash, source_identity: null,
      }
    })
    vi.mocked(createAtomicContextService).mockReturnValue({ readV2: async () => ({
      current: { units: [{
        assertion: {
          unit_id: unitId, label_key: 'contact.email', unit_type: 'fact', value: { type: 'string', value: 'x' },
          lineage: {
            semantic_fingerprint: 'f'.repeat(64), canonical_meaning_hash: 'c'.repeat(64),
            sources: [{ object_ref_id: objectRefId, source_hash: sourceHash, source_version: '2' }],
          },
        },
        head: { head_key_hash: owner.head_key, head_version: 3, exposure_state: 'active' },
      }] },
      continuation_ref: null,
    }) } as any)
    vi.mocked(PreparedEmbeddingService).mockImplementation(() => ({
      resolveRuntimeForObject: async () => ({
        provider: 'openai', model: 'text-embedding-3-small', version: 1,
        baseUrl: 'https://api.openai.com', credentialId: 'fixture',
      }),
    }) as unknown as PreparedEmbeddingService)
    vi.mocked(AtomicUnitRepresentationStore).mockImplementation(deps => ({
      materialize: async () => {
        events.push('materialize')
        await deps.persistence.updateBinding(
          { id: 'binding', tenant_id: tenantId, binding_version: 1, owner_generation_hash: 'b'.repeat(64) },
          { exposure_state: 'active', embedding_dimensions: 1536 },
        )
        return { outcome: 'active' }
      },
    }) as unknown as AtomicUnitRepresentationStore)
    const result = new PreparedAtomicUnitRepresentationService(db).prepare({
      tenantId, objectRefId,
      ...(door ? { expectedActorUserId: userId } : {}),
      // Same shape as the pipeline's lease renewal.
      onProgress: async (scoped = db) => {
        await scoped.updateTable('prepared_job').set({ updated_at: new Date() }).execute()
      },
    })
    return { events, result }
  }

  it('opens one serializable transaction without the wide recheck or the lease renewal', async () => {
    const { events, result } = await activate()
    await expect(result).resolves.toEqual({ indexedCount: 1, unavailable: false })

    expect(events.filter(event => event.startsWith('begin '))).toEqual(['begin serializable'])
    const inside = events.slice(events.indexOf('begin serializable') + 1, events.indexOf('commit'))
    expect(inside).not.toContain('assert-current')
    expect(inside.filter(event => event.includes('"prepared_job"'))).toEqual([])
    expect(inside.find(event => event.includes('from "object_ref"'))).toMatch(/for share$/)
    expect(events.some(event => event.startsWith('update "prepared_job"'))).toBe(true)
    expect(writeBinding).toHaveBeenCalledTimes(1)
  })

  it.each(['40001', '40P01'])('retries the rolled-back activation after commit conflict %s', async code => {
    const { events, result } = await activate({}, false, [code])
    await expect(result).resolves.toEqual({ indexedCount: 1, unavailable: false })
    expect(events.filter(event => event.startsWith('begin '))).toEqual(['begin serializable', 'begin serializable'])
    const rollback = events.indexOf('rollback')
    const next = events.indexOf('begin serializable', rollback)
    expect(events.slice(rollback + 1, next)).toContain('assert-current')
    expect(events.slice(rollback + 1, next).some(event => event.startsWith('update "prepared_job"'))).toBe(true)
    expect(writeBinding).toHaveBeenCalledTimes(2)
    expect(events.filter(event => event === 'materialize')).toHaveLength(1)
  })

  it('rechecks source deletion in the fresh snapshot after a conflict', async () => {
    const { events, result } = await activate({ deleteAfterConflict: true }, false, ['40001'])
    await expect(result).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE')
    expect(events.filter(event => event.startsWith('begin '))).toEqual(['begin serializable', 'begin serializable'])
    expect(writeBinding).toHaveBeenCalledTimes(1)
  })

  it('propagates a permanent activation error without repeating the transaction', async () => {
    const { events, result } = await activate({}, false, ['42501'])
    await expect(result).rejects.toMatchObject({ code: '42501' })
    expect(events.filter(event => event.startsWith('begin '))).toEqual(['begin serializable'])
    expect(writeBinding).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a deleted source', { deleted: true }, 'POLICY_SOURCE_UNAVAILABLE'],
    ['a NoAI source', { noAi: true }, 'POLICY_SOURCE_UNAVAILABLE'],
    ['a changed source', { hash: 'e'.repeat(64) }, 'STALE_SOURCE_HASH'],
  ])('writes no binding for %s', async (_name, source, code) => {
    const { events, result } = await activate(source)
    await expect(result).rejects.toThrow(code)

    expect(events).toContain('rollback')
    expect(events.filter(event => event.startsWith('update "prepared_chunk_embedding"'))).toEqual([])
    expect(writeBinding).not.toHaveBeenCalled()
  })

  it('rechecks a door author in the publication transaction and rolls back a revoked membership', async () => {
    const { events, result } = await activate({}, true)
    await expect(result).rejects.toThrow('KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE')
    expect(events).toContain('rollback')
    expect(events.filter(event => event.startsWith('update "prepared_chunk_embedding"'))).toEqual([])
    expect(writeBinding).not.toHaveBeenCalled()
  })
})
