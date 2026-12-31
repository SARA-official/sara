import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

// Queue names resolve from the root-managed runtime identity, captured at import time.
vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
})

import type { Database } from '../config/database'
import { buildPreparedEmbeddingStaleInvalidation } from '../services/prepared-work/PreparedEmbeddingService'

import type { AtomicContextReader } from '../services/atomic-units/AtomicContextService'
import {
  ATOMIC_UNIT_AU5_CAPABILITIES,
  createAtomicUnitAu5RoutingService,
  resolveAtomicUnitAu5Route,
} from '../services/atomic-units/AtomicUnitAu5Routing'
import { AtomicUnitChatContextSemanticSource } from '../services/atomic-units/AtomicUnitChatContextSemanticSource'
import { composeAtomicUnitProductionRuntime } from '../services/atomic-units/AtomicUnitProductionRuntime'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from '../services/atomic-units/AtomicUnitRolloutService'
import { AtomicUnitRolloutService } from '../services/atomic-units/AtomicUnitRolloutService'
import { ChatContextResolver } from '../services/chat/ChatContextResolver'
import type { ContextCacheClient } from '../services/chat/ContextCache'
import {
  ClaimSource,
  ContextMode,
  ContextTier,
  ContextType,
  type ContextClaim,
} from '../services/chat/types'
import { getRetrievalBudgetProfile } from '../services/retrieval/RetrievalBudgetProfiles'
import {
  RETRIEVAL_BRANCH_RESULT_VERSION,
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  type RetrievalBranchKind,
  type RetrievalBranchResult,
  type RetrievalGatewayRequest,
} from '../services/retrieval/RetrievalGatewayContracts'
import {
  RetrievalGatewayService,
  type RetrievalGatewayBranchProvider,
} from '../services/retrieval/RetrievalGatewayService'
import {
  getPreparationLaneDefinitions,
  getPreparationRuntimeAdapter,
} from '../services/prepared-work/PreparationLaneRegistry'
import { repositoryPath } from './repositoryPath'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || !tenantId.trim()) return
    request.tenantId = tenantId
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: tenantId,
    }
  },
}))

import { atomicContextRoutes } from '../routes/atomic-context'
import { KyselyAtomicUnitRepresentationPersistence } from '../services/atomic-units/AtomicUnitRepresentationStore'

const rolloutKey = {
  tenant_id: 'tenant-default-off-fixture',
  capability_id: 'atomic-context.read',
  capability_version: '1.0.0',
}
const routeTenantId = '10000000-0000-4000-8000-000000000001'
const routeObjectRefId = '10000000-0000-4000-8000-000000000003'

function source(relativePath: string): string {
  return readFileSync(repositoryPath('apps/core/src/tests', relativePath), 'utf8')
}

/**
 * Records every statement Kysely hands to the driver. A spec built on it asserts on the SQL the
 * product actually executes, not on the shape of a result, so "no representation SQL" is a
 * measurement of the wire rather than an inference from an empty return value.
 */
class RecordingDriver implements Driver {
  readonly statements: string[] = []

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    const statements = this.statements
    return {
      async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
        statements.push(compiled.sql)
        return { rows: [] }
      },
      async *streamQuery() {},
    }
  }

  async beginTransaction(): Promise<void> {}

  async commitTransaction(): Promise<void> {}

  async rollbackTransaction(): Promise<void> {}

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}

function recordingDb(): { db: Kysely<Database>; driver: RecordingDriver } {
  const driver = new RecordingDriver()
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

/** Every non-test TypeScript module under apps/core/src, as a path relative to that directory. */
function productionModules(): string[] {
  const root = repositoryPath('apps/core/src')
  const found: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) {
        if (entry === 'tests' && directory === root) continue
        walk(path)
        continue
      }
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts')) continue
      if (entry.endsWith('.test.ts') || entry.endsWith('.spec.ts')) continue
      found.push(relative(root, path))
    }
  }
  walk(root)
  return found.sort()
}

/**
 * `DummyDriver` compiles real Kysely queries without a database, so the SQL asserted below is the
 * SQL the product builds rather than a hand-written transcription of it.
 */
function compilerDb(): Kysely<Database> {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function disabledRollout() {
  return vi.fn().mockImplementation(async (key) => ({
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    ...key,
    stage: 'disabled',
    enabled: false,
    shadow_evaluation_enabled: false,
    fixture_evaluation_enabled: false,
    consumer_read_enabled: false,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: null,
    decision_revision: null,
    scorecard_id: null,
    scorecard_input_hash: null,
    state: 'decision_missing',
    reason: 'No governed decision.',
  }))
}

function retrievalRequest(
  budget: RetrievalGatewayRequest['budget_profile']
): RetrievalGatewayRequest {
  return {
    schema: RETRIEVAL_GATEWAY_REQUEST_VERSION,
    tenant_id: routeTenantId,
    capability_id: 'email.research',
    profile_id: 'candidate_discovery',
    mode: 'search',
    query: 'Heinz Schnorr project',
    source_scope: 'prepared_objects',
    object_types: ['email_message'],
    noise_policy: 'evidence_research',
    budget_profile: budget,
    limit: 5,
  }
}

function fixtureBranchResult(branch: RetrievalBranchKind): RetrievalBranchResult {
  const objectRef = `object_ref:${branch}`
  const base: {
    schema: RetrievalBranchResult['schema']
    status: 'success'
    coverage: RetrievalBranchResult['coverage']
    exclusions: RetrievalBranchResult['exclusions']
    error: null
  } = {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    status: 'success' as const,
    coverage: {
      status: 'complete' as const,
      examined_count: 1,
      eligible_count: 1,
      returned_count: 1,
      remaining_estimate: 0,
      next_cursor: null,
      gaps: [],
      limitations: [],
    },
    exclusions: [],
    error: null,
  }
  const hit = {
    candidate_ref: objectRef,
    object_ref: objectRef,
    chunk_ref: null,
    rank: 1,
    score: { kind: 'ranking_score' as const, calibration: 'ranking_only' as const, value: 0.9 },
    source_refs: [
      {
        ref: objectRef,
        kind: 'object' as const,
        object_ref: objectRef,
        source_hash: 'a'.repeat(64),
        version: null,
      },
    ],
    limitations: [],
  }
  if (branch === 'sparse') {
    return {
      ...base,
      branch,
      hits: [{ ...hit, matched_terms: ['Franz'], exact_identifier_match: false }],
    }
  }
  if (branch === 'dense') {
    return { ...base, branch, hits: [{ ...hit, embedding_model: 'fixture', vector_distance: 0.1 }] }
  }
  if (branch === 'graph') {
    return {
      ...base,
      branch,
      hits: [
        {
          ...hit,
          edge_status: 'accepted',
          edge_refs: ['object_relationship:fixture'],
          expansion_reason: 'fixture:human_reviewed',
        },
      ],
    }
  }
  throw new Error(`The atomic branch must never execute while the cell is off (${branch}).`)
}

function fixtureBranchProvider() {
  return {
    sparse: vi.fn(async () => fixtureBranchResult('sparse')),
    dense: vi.fn(async () => fixtureBranchResult('dense')),
    graph: vi.fn(async () => fixtureBranchResult('graph')),
    atomic: vi.fn(async () => fixtureBranchResult('atomic')),
  } satisfies RetrievalGatewayBranchProvider
}

/** Strips the only fields that legitimately differ between two runs of the same retrieval. */
function structural<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (key, item) => (key === 'duration_ms' ? 0 : item))) as T
}

describe('Atomic Units feature-disabled contract equivalence', () => {
  it('authorizes no fixture, producer, or consumer execution without a governed decision', async () => {
    const findEffectiveDecision = vi.fn().mockResolvedValue(null)
    const rollout = new AtomicUnitRolloutService({ findEffectiveDecision })

    const permissions = await Promise.all(
      (['fixture', 'shadow', 'consumer'] as const).map((role) =>
        rollout.isExecutionAllowed(rolloutKey, role)
      )
    )

    expect(permissions).toEqual([false, false, false])
    expect(findEffectiveDecision).toHaveBeenCalledTimes(3)
  })

  it('keeps projection inert while the shadow producer remains rollout-gated', () => {
    const atomicLanes = getPreparationLaneDefinitions().filter((lane) =>
      ['prepared.atomic_unit', 'prepared.projection'].includes(lane.id)
    )

    expect(atomicLanes).toHaveLength(2)
    expect(atomicLanes.find((lane) => lane.id === 'prepared.atomic_unit')?.status).toBe('active')
    expect(getPreparationRuntimeAdapter('prepared.atomic_unit')).toMatchObject({
      discriminator: 'atomic_unit_shadow',
    })
    expect(atomicLanes.find((lane) => lane.id === 'prepared.projection')?.status).toBe('declared')
    expect(getPreparationRuntimeAdapter('prepared.projection')).toBeNull()
  })

  it('keeps the registered API fail-closed before reading without a governed decision', async () => {
    const findEffectiveDecision = vi.fn().mockResolvedValue(null)
    const rollout = new AtomicUnitRolloutService({ findEffectiveDecision })
    const read = vi.fn(async (_input: Parameters<AtomicContextReader['read']>[0]) => undefined)
    const app = Fastify()

    try {
      await app.register(atomicContextRoutes, {
        createService: () => ({ read }),
        rollout,
      })

      const result = await app.inject({
        method: 'GET',
        url: `/api/atomic-context/${routeObjectRefId}`,
        headers: { 'x-test-tenant-id': routeTenantId },
      })

      expect(result.statusCode).toBe(403)
      expect(result.json()).toMatchObject({
        error: {
          code: 'ATOMIC_CONTEXT_DISABLED',
          rollout: { state: 'decision_missing', stage: 'disabled' },
        },
      })
      expect(findEffectiveDecision).toHaveBeenCalledWith({
        tenant_id: routeTenantId,
        capability_id: 'atomic-context.read.profile.current',
        capability_version: '1.0.0',
      })
      expect(read).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('keeps atomic-unit backfill and replay entry points absent', () => {
    const packageJson = JSON.parse(source('../../package.json')) as {
      scripts?: Record<string, string>
    }

    const scripts = Object.entries(packageJson.scripts ?? {})
    const atomicBackfills = scripts.filter(
      ([name, command]) =>
        /atomic.?unit/i.test(`${name} ${command}`) && /backfill|replay/i.test(command)
    )
    expect(atomicBackfills).toEqual([])
  })

  it('keeps Atomic Unit representations (AU-M05 / C9) default-off behind their own cell', async () => {
    expect(ATOMIC_UNIT_AU5_CAPABILITIES.representations).toEqual({
      id: 'atomic-units.representations',
      version: '1.0.0',
      cellId: 'au5.representations.v1',
    })
    expect(ATOMIC_UNIT_AU5_CAPABILITIES.representations.cellId).not.toBe(
      ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.cellId
    )

    const getEffectiveRollout = vi.fn().mockImplementation(async (key) => ({
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      ...key,
      stage: 'disabled',
      enabled: false,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      consumer_read_enabled: false,
      fallback_allowed: false,
      emergency_disabled: false,
      decision_id: null,
      decision_revision: null,
      scorecard_id: null,
      scorecard_input_hash: null,
      state: 'decision_missing',
      reason: 'No governed decision.',
    }))
    const routing = createAtomicUnitAu5RoutingService({ getEffectiveRollout })
    const route = await resolveAtomicUnitAu5Route(routing, 'representations', {
      tenantId: routeTenantId,
      cohort: 'control',
    })

    expect(route).toMatchObject({ primary_read: 'legacy', shadow_read_enabled: false })
    expect(route.cell.cell_id).toBe('au5.representations.v1')
    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: routeTenantId,
      capability_id: 'atomic-units.representations',
      capability_version: '1.0.0',
    })

    // No production composition instantiates the representation store or its embedder outside
    // of a governed route decision: the only construction sites are the store's own tests.
    const productionSources = source('../services/atomic-units/AtomicUnitProductionRuntime.ts')
      .concat(source('../services/atomic-units/AtomicUnitProductionAdapters.ts'))
      .concat(source('../services/atomic-units/AtomicUnitRuntimeFactory.ts'))
    expect(productionSources).not.toMatch(/AtomicUnitRepresentationStore|embedRepresentationChunk/)
  })

  it('leaves prepare() byte-identical while the representation cell is off', () => {
    const scope = {
      tenantId: routeTenantId,
      objectRefId: routeObjectRefId,
      sourceHash: 'source-hash-fixture',
      provider: 'jina',
      model: 'jina-embeddings-v3',
      now: new Date('2026-09-06T00:00:00.000Z'),
    }
    const db = compilerDb()

    const off = buildPreparedEmbeddingStaleInvalidation(db, scope).compile()

    // The pre-C9 statement, byte for byte. `prepare()` is always-on for every tenant, and
    // `rag_chunk.owner_kind` exists only where the representation migration has been applied,
    // so the default path must not name the column at all.
    expect(off.sql).toBe(
      'update "prepared_chunk_embedding" set "status" = $1, "is_current" = $2, ' +
        '"invalidated_at" = $3, "updated_at" = $4 where "tenant_id" = $5 and ' +
        '"object_ref_id" = $6 and "is_current" = $7 and ("source_hash" != $8 or ' +
        '"embedding_provider" != $9 or "embedding_model" != $10)'
    )
    expect(off.sql).not.toMatch(/owner_kind|rag_chunk/)
    expect(
      buildPreparedEmbeddingStaleInvalidation(db, {
        ...scope,
        representationFenceEnabled: false,
      }).compile().sql
    ).toBe(off.sql)

    // The fence exists, and it is reachable only through the explicit cell-gated opt-in.
    const on = buildPreparedEmbeddingStaleInvalidation(db, {
      ...scope,
      representationFenceEnabled: true,
    }).compile()
    expect(on.sql).toMatch(/"rag_chunk"[\s\S]*"owner_kind" = \$/)
    expect(on.sql).not.toBe(off.sql)

    // No always-on caller opts in: only the cell-gated representation runtime may.
    expect(source('../services/prepared-work/PreparedRetrievalPipelineService.ts')).not.toMatch(
      /representationFenceEnabled/
    )
  })

  it('B7: keeps the Retrieval Gateway identical to dev while the retrieval cell is off (AU-M05 / C10)', async () => {
    expect(ATOMIC_UNIT_AU5_CAPABILITIES.retrieval).toEqual({
      id: 'atomic-units.retrieval-gateway',
      version: '1.0.0',
      cellId: 'au5.c9.retrieval-gateway.v1',
    })

    // The dev-equivalent read: the gateway without any Atomic Unit composition around it.
    const reference = fixtureBranchProvider()
    const referenceResults = await Promise.all(
      (['fast', 'balanced', 'deep', 'forensic'] as const).map((budget) =>
        new RetrievalGatewayService(reference).retrieve(retrievalRequest(budget))
      )
    )

    // The production composition with the cell off.
    const hosted = fixtureBranchProvider()
    const getEffectiveRollout = disabledRollout()
    const runtime = composeAtomicUnitProductionRuntime({
      rollout: { getEffectiveRollout },
      atomicContext: { read: vi.fn() },
      atomicChat: { read: vi.fn() },
      retrieval: new RetrievalGatewayService(hosted),
      shadowMetrics: { persist: vi.fn() },
    })
    const hostedResults = await Promise.all(
      (['fast', 'balanced', 'deep', 'forensic'] as const).map((budget) =>
        runtime.retrievalGateway.retrieve(retrievalRequest(budget))
      )
    )

    expect(getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: routeTenantId,
      capability_id: 'atomic-units.retrieval-gateway',
      capability_version: '1.0.0',
    })
    expect(reference.atomic).not.toHaveBeenCalled()
    expect(hosted.atomic).not.toHaveBeenCalled()
    for (const [index, result] of hostedResults.entries()) {
      expect(structural(result)).toEqual(structural(referenceResults[index]))
      expect(result.execution.requested_branches).not.toContain('atomic')
      expect(result.fusion.coverage.requested_branches).not.toContain('atomic')
      expect(result.fusion.coverage.branch_coverage.map((item) => item.branch)).not.toContain(
        'atomic'
      )
      expect(result.coverage_gaps.filter((gap) => gap.branch === 'atomic')).toEqual([])
      expect(result.exclusions.filter((item) => item.branch === 'atomic')).toEqual([])
    }
    // The static budget profile lists the branch; the gateway withholds it unless admitted.
    expect(getRetrievalBudgetProfile('deep').branches).toContain('atomic')
    expect(hostedResults[2]?.execution.requested_branches).toEqual(['sparse', 'dense', 'graph'])

    // The one shape difference to dev that cannot be gated on admission: the fused
    // `branch_weights` and `score_breakdown` are type-exhaustive over every branch kind, and
    // fusion rejects a non-positive weight (`RETRIEVAL_FUSION_WEIGHT_INVALID`). The declared
    // weight is inert while the branch is withheld: no fused candidate carries an atomic
    // component, so no ranking score moves.
    for (const result of hostedResults) {
      expect(result.fusion.fusion.branch_weights.atomic).toBe(1.2)
      for (const candidate of result.fusion.results) {
        expect(candidate.score_breakdown.atomic).toBeNull()
        expect(candidate.components.map((component) => component.branch)).not.toContain('atomic')
      }
    }
  })

  it('C3: chat context with the tier-3 cell off is byte-identical to the legacy resolver, with no facade call and no Broker run', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-06T03:00:00.000Z'))
    try {
      const findEffectiveDecision = vi.fn().mockResolvedValue(null)
      const routing = createAtomicUnitAu5RoutingService(
        new AtomicUnitRolloutService({ findEffectiveDecision })
      )
      const facadeResolve = vi.fn()
      const brokerRuns = {
        record: vi.fn(async () => 'never'),
        attachAgentSessionRun: vi.fn(async () => undefined),
      }
      const semantic = new AtomicUnitChatContextSemanticSource({
        routing,
        facade: { resolve: facadeResolve },
        subjects: { resolve: vi.fn(async () => [routeObjectRefId]) },
        brokerRuns,
      })
      const noCache: ContextCacheClient = {
        get: vi.fn(async () => null),
        set: vi.fn(async () => undefined),
      }
      const legacyClaim: ContextClaim = {
        id: 'legacy-1',
        relevance: 0.9,
        source: ClaimSource.RAG,
        tier: ContextTier.TIER_3,
        entity_ref: { type: ContextType.PROJECT, id: routeObjectRefId },
        text: 'legacy tier-3 context',
      }
      const stub = (resolver: ChatContextResolver) => {
        vi.spyOn(resolver as any, 'loadTier1Claims').mockResolvedValue([])
        vi.spyOn(resolver as any, 'loadTier2Claims').mockResolvedValue([])
        vi.spyOn(resolver as any, 'loadLegacyTier3Claims').mockResolvedValue([legacyClaim])
        return resolver
      }
      const withCell = stub(new ChatContextResolver(semantic, noCache))
      const withoutCell = stub(new ChatContextResolver(undefined, noCache))
      const request = {
        tenant_id: routeTenantId,
        user_id: '10000000-0000-4000-8000-000000000002',
        context_type: ContextType.PROJECT,
        context_id: routeObjectRefId,
        mode: ContextMode.EXTENDED,
        message: 'What is current?',
        conversation_history: [
          {
            role: 'user' as const,
            content: 'earlier question',
            timestamp: new Date('2026-09-06T02:59:00Z'),
          },
        ],
      }
      const options = {
        as_of: new Date('2026-09-06T02:59:59.000Z'),
        atomic_unit_cohort: 'control' as const,
      }

      const gated = await withCell.resolve(request, options)
      const legacy = await withoutCell.resolve(request, options)

      expect(JSON.stringify(gated)).toBe(JSON.stringify(legacy))
      expect(gated.atomic).toBeNull()
      expect(facadeResolve).not.toHaveBeenCalled()
      expect(brokerRuns.record).not.toHaveBeenCalled()
      expect(findEffectiveDecision).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the additive migration data-empty and free of consumer registration', () => {
    const migrationSource = source('../../../../database/archive/core-ts-chain-2026-05/migrations/20260712_atomic_units_shadow_foundation_v1.ts')

    expect(migrationSource).not.toMatch(/INSERT\s+INTO\s+public\.atomic_unit\b[\s\S]*?SELECT/i)
    expect(migrationSource).not.toMatch(/ai_knowledge_record|rag_chunk|chat_message/i)
    expect(migrationSource).not.toMatch(
      /CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER[^;]+(?:object_ref|ai_knowledge|chat)/i
    )
  })

  it('issues no SQL that names the representation schema while the representation cell is off', async () => {
    // Anything the migration 20260912030000_atomic_unit_representation_ownership_v1 introduces:
    // the binding table, and the owner tag on rag_chunk. That migration is staged behind the
    // lineage slot, so on dev neither exists yet, and the C9 code merged ahead of it must be
    // dark: no executed statement may name either until the cell is on.
    const representationSchema = /atomic_unit_representation|owner_kind/
    const scope = {
      tenantId: routeTenantId,
      objectRefId: routeObjectRefId,
      sourceHash: 'source-hash-fixture',
      provider: 'jina',
      model: 'jina-embeddings-v3',
      now: new Date('2026-09-06T00:00:00.000Z'),
    }

    // 1. The always-on path. `prepare()` runs for every tenant on every prepared-object refresh;
    //    its source-readiness invalidation is the one statement C9 changed. Executed here exactly
    //    as PreparedEmbeddingService.prepare() executes it (builder + .execute()), with the cell
    //    off in both spellings, through a driver that records the wire.
    const dark = recordingDb()
    await buildPreparedEmbeddingStaleInvalidation(dark.db, scope).execute()
    await buildPreparedEmbeddingStaleInvalidation(dark.db, {
      ...scope,
      representationFenceEnabled: false,
    }).execute()
    expect(dark.driver.statements).toHaveLength(2)
    for (const statement of dark.driver.statements) {
      expect(statement).not.toMatch(representationSchema)
      expect(statement).not.toMatch(/rag_chunk/)
    }

    // 2. Positive control: the same recorder sees representation SQL the moment it is issued —
    //    the store's first read, its artifact read, and the fenced form of prepare(). An empty
    //    finding above is therefore a measurement, not a spy that cannot see.
    const lit = recordingDb()
    const persistence = new KyselyAtomicUnitRepresentationPersistence(lit.db)
    await persistence.findBinding({
      tenant_id: routeTenantId,
      workspace_key: 'workspace-fixture',
      owner_key: 'owner-fixture',
      representation_kind: 'canonical',
      language: 'en',
    })
    await persistence.readArtifact({ tenant_id: routeTenantId, rag_chunk_id: routeObjectRefId })
    await buildPreparedEmbeddingStaleInvalidation(lit.db, {
      ...scope,
      representationFenceEnabled: true,
    }).execute()
    expect(lit.driver.statements).toHaveLength(3)
    expect(lit.driver.statements[0]).toMatch(/from "atomic_unit_representation_binding"/)
    expect(lit.driver.statements[1]).toMatch(/from "rag_chunk"[\s\S]*"owner_kind" != \$/)
    expect(lit.driver.statements[2]).toMatch(/"rag_chunk"[\s\S]*"owner_kind" = \$/)
    // Before the migration is applied, those three are exactly the statements that fail: the
    // binding reads with SQLSTATE 42P01 (undefined_table), the two rag_chunk predicates with
    // 42703 (undefined_column). Nothing in this tree can reach them without the cell (3. below);
    // the read-side consumer that discloses them once a cell-gated branch exists is the
    // `representation_store_unreadable` coverage gap of the Retrieval Gateway (AU-M05 / C10).

    // 3. Structural: the store is the only module that issues representation SQL, and nothing
    //    in production composes it, its embedder, or the prepare() fence. A new module naming
    //    the representation schema must appear here with the cell proof that gates it.
    const modules = productionModules()
    const read = (module: string) => readFileSync(repositoryPath('apps/core/src', module), 'utf8')
    expect(modules.length).toBeGreaterThan(100)
    expect(modules.filter((module) => representationSchema.test(read(module)))).toEqual([
      // Table and column types only; issues no SQL.
      'config/database.ts',
      // The representation inspection projection (AU5 C13-b2): carries owner_kind on the
      // whitelisted per-representation view; type imports only, issues no SQL.
      'services/KnowledgeRetrievalTracePresentationService.ts',
      // The cell-gated store: every representation statement lives here.
      'services/atomic-units/AtomicUnitRepresentationStore.ts',
      // Owner-kind row types and the stored/virtual admission rule; issues no SQL.
      'services/atomic-units/AtomicUnitRetrievalBranchService.ts',
      // The fenced branch of prepare(), reachable only through representationFenceEnabled.
      'services/prepared-work/PreparedEmbeddingService.ts',
      // Carries owner_kind on fused hits; issues no SQL.
      'services/retrieval/RetrievalFusionService.ts',
      // Contract types only; issues no SQL.
      'services/retrieval/RetrievalGatewayContracts.ts',
      // The atomic branch read (binding JOIN owner-tagged rag_chunk), reachable only through the
      // au5.retrieval.v1 cell: B7 above proves the branch is neither requested nor executed
      // with it off, and representation_store_unreadable discloses 42501/42P01/42703 with it on.
      'services/retrieval/RetrievalGatewayService.ts',
    ])
    expect(
      modules.filter((module) =>
        /AtomicUnitRepresentationStore|KyselyAtomicUnitRepresentationPersistence|createPreparedEmbeddingRepresentationEmbedder|embedRepresentationChunk|representationFenceEnabled/.test(
          read(module)
        )
      )
    ).toEqual([
      // The representation inspection route (AU5 C13-b2). It composes the store's persistence only
      // inside `inspectStoredUnitRepresentations`, and only after the governed
      // au5.representations.v1 cell answered enabled for the tenant -- with the cell off the route
      // issues no representation SQL, and a failed read is a named omission on the payload
      // (routes/__tests__/knowledge-unit-representations-seam.spec.ts proves both).
      'routes/knowledge.ts',
      // See above; names the store only through its type imports.
      'services/KnowledgeRetrievalTracePresentationService.ts',
      'services/atomic-units/AtomicUnitRepresentationStore.ts',
      'services/prepared-work/PreparedEmbeddingService.ts',
    ])
  })
})
