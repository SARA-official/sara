/**
 * The representation-inspection route seam (`AU5 C13-b2`).
 *
 * `GET /api/knowledge/units/:unitId/representations` sits between three things it does not own:
 * the governed rollout, the tenant's `atomic_unit` table and the representation store. This file
 * pins what the route does at each of those edges -- with the cell off it issues no representation
 * SQL at all; a failing store is a named omission on a 200, never a 500; the schema-absent SQLSTATEs
 * are told apart from any other failure; and a Unit of another tenant is `unknown`, the same word
 * an id that belongs to nobody gets.
 *
 * The database and the rollout are faked; what is under test is the route's contract, which is
 * this route's decision. The store's own reads are proven in `AtomicUnitRepresentationStore.test.ts`.
 */
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
  type AtomicRetrievalRepresentationOwner,
} from '../../services/atomic-units/AtomicUnitRetrievalRepresentationTypes'

const { TENANT_A, TENANT_B, USER_ID, UNIT_A, UNIT_B, UNIT_NOBODY } = vi.hoisted(() => ({
  TENANT_A: '11111111-1111-4111-8111-111111111111',
  TENANT_B: '99999999-9999-4999-8999-999999999999',
  USER_ID: '33333333-3333-4333-8333-333333333333',
  UNIT_A: '44444444-4444-4444-8444-444444444441',
  UNIT_B: '44444444-4444-4444-8444-444444444442',
  UNIT_NOBODY: '44444444-4444-4444-8444-444444444443',
}))

const state = vi.hoisted(() => ({
  /** Rows the tenant-bound `atomic_unit` lookup can see. */
  units: [] as Array<{ id: string; tenant_id: string }>,
  /** Every table the fake database was asked to read from, in order. */
  tables: [] as string[],
  rollout: {
    enabled: true,
    stage: 'canary_read',
    state: 'decision_applied',
    reason: 'applied',
  } as {
    enabled: boolean
    stage: string
    state: string
    reason: string
  },
  rolloutError: null as unknown,
  /** Whatever the route's `inspectStoredUnitRepresentations` call is allowed to reach. */
  persistence: null as null | Pick<
    import('../../services/atomic-units/AtomicUnitRepresentationStore').AtomicUnitRepresentationPersistence,
    'listBindingsForStoredUnit' | 'readArtifactPreviews'
  >,
  persistenceCalls: 0,
  warnings: [] as Array<{ context: Record<string, unknown>; message: string }>,
  actorTenant: TENANT_A,
}))

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>()
  return {
    ...actual,
    // A workspace manager of the acting tenant; the guard itself stays real and is proven in
    // knowledge-unit-representations-access.spec.ts.
    requireAuth: async (request: {
      tenantId?: string | null
      tenantRole?: string
      user?: { id: string; tenant_id: string | null; tenant_role?: string }
    }) => {
      request.tenantId = state.actorTenant
      request.tenantRole = 'admin'
      request.user = { id: USER_ID, tenant_id: state.actorTenant, tenant_role: 'admin' }
    },
  }
})

vi.mock('../../config/database', () => {
  const builder = (table: string) => {
    const where: Array<[string, unknown]> = []
    const chain: Record<string, unknown> = {}
    const self = () => chain
    Object.assign(chain, {
      select: self,
      selectAll: self,
      orderBy: self,
      limit: self,
      where: (column: string, _operator: string, value: unknown) => {
        where.push([column, value])
        return chain
      },
      executeTakeFirst: async () => {
        if (table !== 'atomic_unit') throw new Error(`unexpected read from ${table}`)
        const tenant = where.find(([column]) => column === 'tenant_id')?.[1]
        const id = where.find(([column]) => column === 'id')?.[1]
        return state.units.find((unit) => unit.tenant_id === tenant && unit.id === id) ?? undefined
      },
      execute: async () => {
        throw new Error(`unexpected list from ${table}`)
      },
    })
    return chain
  }
  return {
    getDatabase: () => ({
      selectFrom: (table: string) => {
        state.tables.push(table)
        return builder(table)
      },
    }),
  }
})

vi.mock('../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({
    getEffectiveRollout: async (key: {
      tenant_id: string
      capability_id: string
      capability_version: string
    }) => {
      if (state.rolloutError) throw state.rolloutError
      return {
        ...key,
        stage: state.rollout.stage,
        enabled: state.rollout.enabled,
        materialization_enabled: state.rollout.enabled,
        state: state.rollout.state,
        reason: state.rollout.reason,
      }
    },
  }),
}))

vi.mock('../../services/atomic-units/AtomicUnitRepresentationStore', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../services/atomic-units/AtomicUnitRepresentationStore')
    >()
  return {
    ...actual,
    KyselyAtomicUnitRepresentationPersistence: vi.fn(
      function KyselyAtomicUnitRepresentationPersistence() {
        state.persistenceCalls += 1
        if (!state.persistence) throw new Error('persistence not configured for this test')
        return state.persistence
      }
    ),
  }
})

// The rest of the knowledge routes pull in generation, embedding and job services; none of them is
// touched by the route under test, and none of them should have to boot for it.
vi.mock('../../services/KnowledgeRecordService', () => ({ KnowledgeRecordService: class {} }))
vi.mock('../../services/KnowledgeGenerationService', () => ({
  getKnowledgeGenerationService: () => ({}),
  KNOWLEDGE_GENERATION_PROMPT_VERSION: 'test',
  KNOWLEDGE_GENERATION_SYSTEM_PROMPT: 'test',
}))
vi.mock('../../services/KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => ({}),
}))
vi.mock('../../services/KnowledgeRetrievalService', () => ({
  getKnowledgeRetrievalService: () => ({}),
}))
vi.mock('../../services/KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({}) }))

import {
  ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
  AtomicUnitRepresentationStore,
  InMemoryAtomicUnitRepresentationPersistence,
} from '../../services/atomic-units/AtomicUnitRepresentationStore'
import { KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA } from '../../services/KnowledgeRetrievalTracePresentationService'
import { knowledgeRoutes } from '../knowledge'

async function createServer() {
  const server = Fastify()
  server.addHook('onRequest', async (request) => {
    request.log.warn = ((context: Record<string, unknown>, message: string) => {
      state.warnings.push({ context, message })
    }) as typeof request.log.warn
  })
  await server.register(knowledgeRoutes)
  return server
}

async function inspect(unitId: string) {
  const server = await createServer()
  const response = await server.inject({
    method: 'GET',
    url: `/api/knowledge/units/${unitId}/representations`,
  })
  await server.close()
  return response
}

function sqlstateError(code: string): Error & { code: string } {
  return Object.assign(new Error(`relation does not exist (${code})`), { code })
}

function storedOwner(unitId: string): AtomicRetrievalRepresentationOwner {
  return {
    schema: ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA,
    tenant_id: TENANT_A,
    workspace_key: '00000000-0000-0000-0000-000000000000',
    semantic_fingerprint: 'f1'.repeat(32),
    canonical_meaning_hash: 'a7'.repeat(32),
    kind: 'stored_unit',
    atomic_unit_id: unitId,
    head_key: 'head-key-1',
    head_version: 2,
  }
}

/** A real in-memory persistence holding one active representation for UNIT_A. */
async function materializedPersistence(): Promise<InMemoryAtomicUnitRepresentationPersistence> {
  const persistence = new InMemoryAtomicUnitRepresentationPersistence()
  const store = new AtomicUnitRepresentationStore({
    persistence,
    embedder: {
      embed: vi.fn(async (input: { rag_chunk_id: string }) => ({
        rag_chunk_id: input.rag_chunk_id,
        vector_hash: 'v'.repeat(64),
        provider: 'jina',
        model: 'jina-embeddings-v3',
        runtime: 'local.embedding.chunk',
        dimensions: 1024,
        index_contract: ATOMIC_UNIT_REPRESENTATION_EMBEDDING_INDEX_CONTRACT,
      })),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  await store.materialize({
    owner: storedOwner(UNIT_A),
    language: 'en',
    lineage: {
      object_ref_id: '22222222-2222-4222-8222-222222222222',
      source_version: 1,
      source_hash: 'c'.repeat(64),
    },
    unit: {
      label_key: 'travel.arrival',
      unit_type: 'fact',
      sensitivity: 'internal',
      value_json: { type: 'string', value: 'Arrival is at 16:00 in Vienna.' },
    },
    operation_id: 'op-seam-1',
  })
  return persistence
}

beforeEach(() => {
  state.units = [
    { id: UNIT_A, tenant_id: TENANT_A },
    { id: UNIT_B, tenant_id: TENANT_B },
  ]
  state.tables = []
  state.rollout = {
    enabled: true,
    stage: 'canary_read',
    state: 'decision_applied',
    reason: 'applied',
  }
  state.rolloutError = null
  state.persistence = null
  state.persistenceCalls = 0
  state.warnings = []
  state.actorTenant = TENANT_A
})

describe('GET /api/knowledge/units/:unitId/representations -- seam', () => {
  it('lists a materialized representation through the projection when the cell is on', async () => {
    state.persistence = await materializedPersistence()

    const response = await inspect(UNIT_A)

    expect(response.statusCode).toBe(200)
    const payload = response.json()
    expect(payload.schema).toBe(KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA)
    expect(payload.unit_status).toBe('found')
    expect(payload.reader_authority).toBe('workspace_manager')
    expect(payload.capability).toMatchObject({
      id: 'atomic-units.representations',
      version: '1.0.0',
      cell_id: 'au5.representations.v1',
      enabled: true,
      stage: 'canary_read',
    })
    expect(payload.returned_count).toBe(1)
    expect(payload.empty_reason).toBeNull()
    expect(payload.omissions).toEqual([])
    expect(payload.representations[0]).toMatchObject({
      owner_kind: 'stored_unit',
      owner_head_version: 2,
      exposure_state: 'active',
      binding_version: 1,
      artifact: { status: 'available', preview: { status: 'available', truncated: false } },
    })
    // The renderer's own text, verbatim up to the bounded prefix: the panel shows what was indexed.
    expect(payload.representations[0].artifact.preview.text).toBe(
      'travel.arrival (fact): Arrival is at 16:00 in Vienna.'
    )
    expect(state.persistenceCalls).toBe(1)
  })

  it('issues no representation SQL and names the cell when it is off', async () => {
    state.rollout = {
      enabled: false,
      stage: 'disabled',
      state: 'decision_missing',
      reason: 'no decision',
    }
    state.persistence = await materializedPersistence()

    const response = await inspect(UNIT_A)

    expect(response.statusCode).toBe(200)
    const payload = response.json()
    expect(payload.unit_status).toBe('found')
    expect(payload.representations).toEqual([])
    expect(payload.empty_reason).toBe('capability_not_enabled')
    expect(payload.capability).toMatchObject({
      enabled: false,
      stage: 'disabled',
      state: 'decision_missing',
    })
    expect(payload.omissions).toEqual([])
    // The only table read was the tenant-bound unit lookup; the store was never composed.
    expect(state.tables).toEqual(['atomic_unit'])
    expect(state.persistenceCalls).toBe(0)
  })

  it('discloses a store that is not there (SQLSTATE 42P01) as a named omission on a 200', async () => {
    state.persistence = {
      listBindingsForStoredUnit: async () => {
        throw sqlstateError('42P01')
      },
      readArtifactPreviews: async () => [],
    }

    const response = await inspect(UNIT_A)

    expect(response.statusCode).toBe(200)
    const payload = response.json()
    expect(payload.representations).toEqual([])
    expect(payload.empty_reason).toBe('store_absent')
    expect(payload.omissions).toEqual([
      {
        code: 'representation_store_absent',
        reason: 'The representation schema is not applied on this database (SQLSTATE 42P01).',
      },
    ])
    expect(state.warnings.map((entry) => entry.message)).toContain(
      'Representation store read disclosed as omission'
    )
  })

  it('discloses any other failing store read as unavailable, with the SQLSTATE when it has one', async () => {
    state.persistence = {
      listBindingsForStoredUnit: async () => {
        throw sqlstateError('42501')
      },
      readArtifactPreviews: async () => [],
    }
    const denied = (await inspect(UNIT_A)).json()
    expect(denied.empty_reason).toBe('store_unavailable')
    expect(denied.omissions).toEqual([
      {
        code: 'representation_store_unavailable',
        reason: 'The representation store could not be read (SQLSTATE 42501).',
      },
    ])

    state.persistence = {
      listBindingsForStoredUnit: async () => {
        throw new TypeError('connection reset')
      },
      readArtifactPreviews: async () => [],
    }
    const reset = (await inspect(UNIT_A)).json()
    expect(reset.empty_reason).toBe('store_unavailable')
    expect(reset.omissions).toEqual([
      {
        code: 'representation_store_unavailable',
        reason: 'The representation store could not be read (TypeError).',
      },
    ])
    expect(JSON.stringify(reset)).not.toContain('connection reset')
  })

  it('names one unreadable artifact per row and keeps the row', async () => {
    const persistence = await materializedPersistence()
    state.persistence = {
      listBindingsForStoredUnit: (input) => persistence.listBindingsForStoredUnit(input),
      readArtifactPreviews: async () => {
        throw sqlstateError('42703')
      },
    }

    const payload = (await inspect(UNIT_A)).json()
    expect(payload.returned_count).toBe(1)
    expect(payload.representations[0].artifact).toMatchObject({
      status: 'unreadable',
      error_code: '42703',
      preview: { status: 'unavailable', text: null },
    })
    expect(payload.representations[0].artifact.artifact_ref).toMatch(/^rag_chunk:/)
  })

  it('answers unknown for a Unit of another tenant and for a Unit of nobody, with the same words', async () => {
    state.persistence = await materializedPersistence()

    const foreign = (await inspect(UNIT_B)).json()
    const nobody = (await inspect(UNIT_NOBODY)).json()

    for (const payload of [foreign, nobody]) {
      expect(payload.unit_status).toBe('unknown')
      expect(payload.representations).toEqual([])
      expect(payload.empty_reason).toBe('unit_unknown')
      expect(payload.omissions).toEqual([])
    }
    expect(foreign).toEqual({ ...nobody, unit_id: UNIT_B })
    expect(state.persistenceCalls).toBe(0)
  })

  it('reports an unreadable rollout as disabled with a named omission, never as enabled', async () => {
    state.rolloutError = new Error('decision store offline')
    state.persistence = await materializedPersistence()

    const payload = (await inspect(UNIT_A)).json()
    expect(payload.capability).toMatchObject({ enabled: false, state: 'unreadable', stage: null })
    expect(payload.empty_reason).toBe('capability_not_enabled')
    expect(payload.omissions).toEqual([
      {
        code: 'rollout_unreadable',
        reason: 'The governed rollout decision could not be read (Error).',
      },
    ])
    expect(state.persistenceCalls).toBe(0)
  })

  it('rejects an id that is not a UUID with 400 before any read', async () => {
    const response = await inspect('not-a-unit')
    expect(response.statusCode).toBe(400)
    expect(state.tables).toEqual([])
  })
})
