import { randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createDatabase, type Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { AtomicUnitCandidateV1 } from '../atomic-units/AtomicUnitTypes'
import {
  MemoryFirewallService,
  type MemoryFirewallAtomicUnitShadowHook,
} from './MemoryFirewallService'
import { MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY } from '../atomic-units/AtomicUnitMemoryFirewallPilotService'
import {
  createMemoryFirewallAtomicUnitShadowHook,
  MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
} from './MemoryFirewallAtomicUnitShadowRuntime'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'

const tenantId = randomUUID()
const sourceRefId = randomUUID()
const runtimeSourceRefId = randomUUID()
const runtimeSourceObjectId = randomUUID()
const actorUserRefId = randomUUID()
const targetRefId = randomUUID()
const alternateTargetRefId = randomUUID()
const otherTenantId = randomUUID()
const otherTenantRefId = randomUUID()
const relationType = `m11_test_${tenantId.replaceAll('-', '').slice(0, 12)}`
const pool = new pg.Pool({
  connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
const tenantDb = createDatabase()
const service = new MemoryFirewallService(db)
let actorUserId: string
let runtimeSourceObservedAt: string

function objectRow(
  id: string,
  objectId: string,
  rowTenantId = tenantId,
  sourceHash = `hash-${objectId}`
) {
  return {
    id,
    tenant_id: rowTenantId,
    workspace_id: null,
    object_type: 'contact',
    object_id: objectId,
    source_kind: 'provider_synced' as const,
    source_provider: 'fixture',
    source_external_id: objectId,
    source_account_id: null,
    owner_user_id: null,
    creator_user_id: null,
    active_hat_id: null,
    source_hash: sourceHash,
    source_version: 1,
    visibility_scope: 'tenant',
    privacy_flags: sql`'{}'::jsonb`,
    no_ai_usage: false,
    ai_enrichment_state: 'completed' as const,
    last_enriched_at: null,
    next_enrichment_after: null,
    enrichment_error: null,
    deleted_at: null,
  }
}

async function provisionLegacyPrimaryWriterControl(): Promise<void> {
  await sql`
    INSERT INTO public.atomic_unit_projection_writer_control (
      tenant_id, object_family, capability_id, capability_version, stage,
      decision_id, decision_revision, reason
    ) VALUES (
      ${tenantId}::uuid,
      'contact',
      'atomic-units.compatibility.contact',
      '1.0.0',
      'legacy_primary',
      ${randomUUID()}::uuid,
      '1',
      'AU4_MEMORY_SHADOW_TEST_FIXTURE'
    )
  `.execute(db)
}

function atomicMemoryProposal(): AtomicUnitCandidateV1 {
  const user = {
    tenant_id: tenantId,
    object_type: 'user' as const,
    object_id: actorUserId,
  }
  const evidence = {
    object: {
      tenant_id: tenantId,
      object_type: 'contact' as const,
      object_id: runtimeSourceObjectId,
    },
    source_version: '1',
    source_hash: 'a'.repeat(64),
    locator: { type: 'structured_field' as const, field_path: ['memory_text'] },
    role: 'supporting' as const,
    observed_at: runtimeSourceObservedAt,
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'connected_provider' as const,
    allowed_use: ['candidate_generation' as const, 'memory' as const],
  }
  return {
    id: randomUUID(),
    tenant_id: tenantId,
    state: 'pending',
    meaning: {
      subject: user,
      label: { key: 'user.communication_preference', version: 1 },
      unit_type: 'preference',
      value: {
        type: 'structured',
        schema_id: 'preference.v1',
        fields: { dimension: 'communication', preference: 'Use concise status updates' },
      },
      qualifiers: {
        schema_id: 'preference.v1',
        schema_version: 1,
        fields: { dimension: 'communication' },
      },
      observed_at: evidence.observed_at,
    },
    scopes: { primary: { class: 'user', ref: user }, additional: [] },
    source_refs: [evidence],
    evidence_refs: [evidence],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'cross_scope_candidate',
    origin: { kind: 'memory_firewall', key: 'attached-review', version: '1' },
    semantic_fingerprint: 'b'.repeat(64),
    idempotency_key: 'attached-review-placeholder',
    reason_code: 'memory_firewall_promotion',
    limitations: [],
  }
}

async function claimAndExecute(
  firewall: MemoryFirewallService,
  job: Database['memory_firewall_job'],
  workerId: string
) {
  const claimed = await firewall.claimJob({
    tenantId,
    jobId: job.id,
    workerId,
    leaseSeconds: 30,
  })
  expect(claimed).not.toBeNull()
  return firewall.executeClaimedJob({
    tenantId,
    jobId: job.id,
    workerId,
    leaseGeneration: Number(claimed!.lease_generation),
  })
}

async function claimAndExecuteMemory(
  firewall: MemoryFirewallService,
  job: Database['memory_firewall_job'],
  workerId: string
) {
  const result = await claimAndExecute(firewall, job, workerId)
  if (!('knowledge_record_id' in result) || !('atomic_unit' in result)) {
    throw new Error('Expected a memory-promotion result.')
  }
  return result
}

function persistedCanonicalPromotion(operationId = randomUUID(), unitId = randomUUID()) {
  return {
    status: 'persisted' as const,
    candidate: {} as never,
    materialization_operation_id: operationId,
    atomic_unit_id: unitId,
  }
}

describe('M11 Memory Firewall end-to-end lifecycle', () => {
  beforeAll(async () => {
    const user = await pool.query<{ id: string }>(
      'SELECT id FROM auth.users ORDER BY created_at LIMIT 1'
    )
    actorUserId = user.rows[0]!.id
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `m11-${tenantId.slice(0, 8)}` } as any)
      .execute()
    await db
      .insertInto('tenant')
      .values({ id: otherTenantId, name: `m11-${otherTenantId.slice(0, 8)}` } as any)
      .execute()
    await provisionLegacyPrimaryWriterControl()
    await db
      .insertInto('object_ref')
      .values([
        objectRow(sourceRefId, randomUUID()),
        objectRow(runtimeSourceRefId, runtimeSourceObjectId, tenantId, 'a'.repeat(64)),
        objectRow(targetRefId, randomUUID()),
        objectRow(alternateTargetRefId, randomUUID()),
        objectRow(otherTenantRefId, randomUUID(), otherTenantId),
        {
          ...objectRow(actorUserRefId, actorUserId, tenantId, 'c'.repeat(64)),
          object_type: 'user',
          source_kind: 'system_created' as const,
          source_provider: null,
          source_external_id: null,
        },
      ] as any)
      .execute()
    runtimeSourceObservedAt = (
      await db
        .selectFrom('object_ref')
        .select('updated_at')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runtimeSourceRefId)
        .executeTakeFirstOrThrow()
    ).updated_at.toISOString()
    await db
      .insertInto('relationship_type_definition')
      .values({
        relationship_type: relationType,
        label: 'M11 fixture relation',
        inverse_relationship_type: null,
        allowed_source_types: ['contact'],
        allowed_target_types: ['contact'],
        description: 'Temporary M11 integration fixture',
        auto_confirm_policy: 'deterministic_only',
        is_active: true,
      } as any)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.deleteFrom('tenant').where('id', '=', otherTenantId).execute()
    await db
      .deleteFrom('relationship_type_definition')
      .where('relationship_type', '=', relationType)
      .execute()
    await tenantDb.destroy()
    await db.destroy()
  })

  it('persists idempotent deterministic candidates and promotes only through a leased worker job', async () => {
    const first = await service.proposeIdentityCandidate({
      tenantId,
      sourceObjectRefId: sourceRefId,
      targetObjectRefId: targetRefId,
      relationType,
      relationLabel: 'Fixture relation',
      resolutionTier: 'deterministic',
      deterministicKey: 'fixture:exact:1',
      evidenceRefs: [`object_ref:${sourceRefId}`, `object_ref:${targetRefId}`],
      confidenceScore: 100,
    })
    const duplicate = await service.proposeIdentityCandidate({
      tenantId,
      sourceObjectRefId: sourceRefId,
      targetObjectRefId: targetRefId,
      relationType,
      relationLabel: 'Fixture relation',
      resolutionTier: 'deterministic',
      deterministicKey: 'fixture:exact:1',
      evidenceRefs: [`object_ref:${sourceRefId}`, `object_ref:${targetRefId}`],
      confidenceScore: 100,
    })
    expect(duplicate.candidate?.id).toBe(first.candidate?.id)
    expect(first.candidate?.policy_state).toBe('auto_accept_eligible')
    expect(
      await db
        .selectFrom('object_relationship')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).toHaveLength(0)

    const job = (await service.discoverJobs(10)).find(
      (item) => item.candidate_id === first.candidate!.id
    )!
    const claimed = await service.claimJob({
      tenantId,
      jobId: job.id,
      workerId: 'm11-test',
      leaseSeconds: 30,
    })
    expect(claimed?.status).toBe('running')
    await service.executeClaimedJob({
      tenantId,
      jobId: job.id,
      workerId: 'm11-test',
      leaseGeneration: Number(claimed!.lease_generation),
    })
    expect(
      await db
        .selectFrom('object_relationship')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute()
    ).toHaveLength(1)
  })

  it('remembers rejected identity pairs and does not repropose them', async () => {
    const proposed = await service.proposeIdentityCandidate({
      tenantId,
      sourceObjectRefId: sourceRefId,
      targetObjectRefId: alternateTargetRefId,
      relationType,
      relationLabel: 'Ambiguous fixture relation',
      resolutionTier: 'contextual_link',
      evidenceRefs: [`object_ref:${sourceRefId}`],
      confidenceScore: 70,
    })
    await service.reviewRelationCandidate({
      tenantId,
      candidateId: proposed.candidate!.id,
      actorUserId,
      action: 'reject',
      reason: 'Not the same entity',
    })
    const repeated = await service.proposeIdentityCandidate({
      tenantId,
      sourceObjectRefId: sourceRefId,
      targetObjectRefId: alternateTargetRefId,
      relationType,
      relationLabel: 'Ambiguous fixture relation',
      resolutionTier: 'contextual_link',
      evidenceRefs: [`object_ref:${sourceRefId}`],
      confidenceScore: 90,
    })
    expect(repeated.candidate).toBeNull()
    expect(repeated.decision.reason).toBe('previously_rejected_identity_pair')
  })

  it('keeps unresolved identity candidates review-only until a human supplies a real target', async () => {
    const proposed = await service.proposeUnresolvedIdentityCandidate({
      tenantId,
      sourceObjectRefId: targetRefId,
      targetObjectType: 'contact',
      targetObjectId: randomUUID(),
      targetLabel: 'Unresolved fixture contact',
      relationType,
      relationLabel: 'Unresolved fixture relation',
      resolutionTier: 'contextual_link',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 70,
    })

    expect(proposed.decision).toMatchObject({ disposition: 'review', auto_accept: false })
    await expect(
      service.reviewRelationCandidate({
        tenantId,
        candidateId: proposed.candidate.id,
        actorUserId,
        action: 'accept',
      })
    ).rejects.toThrow('requires a resolved target object')

    const reviewed = await service.reviewRelationCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
      resolvedTargetObjectRefId: alternateTargetRefId,
    })
    expect(reviewed?.candidate).toMatchObject({
      candidate_status: 'accepted',
      target_object_ref_id: alternateTargetRefId,
    })

    const rejected = await service.proposeUnresolvedIdentityCandidate({
      tenantId,
      sourceObjectRefId: targetRefId,
      targetObjectType: 'contact',
      targetObjectId: randomUUID(),
      targetLabel: 'Rejected unresolved fixture contact',
      relationType,
      relationLabel: 'Rejected unresolved fixture relation',
      resolutionTier: 'contextual_link',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 40,
    })
    const rejectedResult = await service.reviewRelationCandidate({
      tenantId,
      candidateId: rejected.candidate.id,
      actorUserId,
      action: 'reject',
      reason: 'No canonical target exists.',
    })
    expect(rejectedResult?.candidate.candidate_status).toBe('rejected')
  })

  it('promotes reviewed memory through the worker and invalidates it on source drift', async () => {
    const hook: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn(),
      promoteCanonical: vi.fn().mockResolvedValue(persistedCanonicalPromotion()),
    }
    const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
    const proposed = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: sourceRefId,
      memoryType: 'working_context',
      memoryText: 'The contact is associated with the temporary integration fixture.',
      evidenceRefs: [`object_ref:${sourceRefId}`],
      sourceObjectRefIds: [sourceRefId],
      confidenceScore: 95,
      decayAfter: new Date(Date.now() + 86_400_000),
      atomicUnitSemanticProposal: atomicMemoryProposal(),
    })
    const reviewed = await firewall.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })
    const job = reviewed!.job!
    const claimed = await firewall.claimJob({
      tenantId,
      jobId: job.id,
      workerId: 'm11-test',
      leaseSeconds: 30,
    })
    await firewall.executeClaimedJob({
      tenantId,
      jobId: job.id,
      workerId: 'm11-test',
      leaseGeneration: Number(claimed!.lease_generation),
    })
    const promoted = await db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('id', '=', proposed.candidate.id)
      .executeTakeFirstOrThrow()
    expect(promoted.candidate_status).toBe('promoted')
    expect(promoted.ai_knowledge_record_id).toBeNull()

    await db
      .updateTable('object_ref')
      .set({ source_version: 2, source_hash: 'changed-source-hash' })
      .where('id', '=', sourceRefId)
      .execute()
    const invalidated = await firewall.invalidateStaleCandidates(tenantId, sourceRefId)
    expect(invalidated).toEqual({ relations: 0, memories: 0 })
    const staleCandidate = await db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('id', '=', proposed.candidate.id)
      .executeTakeFirstOrThrow()
    expect(staleCandidate.candidate_status).toBe('stale')
    expect(staleCandidate.invalidated_at).not.toBeNull()
    const records = await db
      .selectFrom('ai_knowledge_record')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('record_type', '=', `memory.${proposed.candidate.memory_type}`)
      .execute()
    expect(records).toHaveLength(0)
  })

  it('marks the candidate promoted only after canonical Atomic Unit materialization succeeds', async () => {
    const materialization = persistedCanonicalPromotion()
    const hook: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn(),
      promoteCanonical: vi.fn(async (input) => {
        const candidate = await db
          .selectFrom('prepared_memory_candidate')
          .select(['candidate_status', 'policy_state', 'ai_knowledge_record_id'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', input.candidateId)
          .executeTakeFirstOrThrow()
        expect(candidate).toEqual({
          candidate_status: 'accepted',
          policy_state: 'accepted',
          ai_knowledge_record_id: null,
        })
        return materialization
      }),
    }
    const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
    const proposed = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: targetRefId,
      memoryType: `au_ordering_${randomUUID()}`,
      memoryText: 'Reviewed structured memory fixture.',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 95,
      atomicUnitSemanticProposal: atomicMemoryProposal(),
    })
    const reviewed = await firewall.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })

    const result = await claimAndExecuteMemory(firewall, reviewed!.job!, 'au-ordering-worker')

    expect(result).toMatchObject({
      candidate_id: proposed.candidate.id,
      knowledge_record_id: null,
      primary_reused: false,
      atomic_unit: {
        operation_id: materialization.materialization_operation_id,
        unit_id: materialization.atomic_unit_id,
      },
    })
    expect(hook.promoteCanonical).toHaveBeenCalledTimes(1)
    expect(hook.afterPrimaryPromotion).not.toHaveBeenCalled()
  })

  it('fails visibly without a structured Atomic Unit proposal', async () => {
    const hook: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn(),
      promoteCanonical: vi.fn(),
    }
    const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
    const proposed = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: targetRefId,
      memoryType: `au_missing_${randomUUID()}`,
      memoryText: 'Compatibility-only memory fixture.',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 95,
    })
    const reviewed = await firewall.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })

    await expect(
      claimAndExecute(firewall, reviewed!.job!, 'au-missing-worker')
    ).rejects.toThrow('POLICY_BLOCKED: reviewed memory has no structured Atomic Unit proposal.')
    const [candidate, job] = await Promise.all([
      db
        .selectFrom('prepared_memory_candidate')
        .select(['candidate_status', 'ai_knowledge_record_id'])
        .where('id', '=', proposed.candidate.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('memory_firewall_job')
        .select('status')
        .where('id', '=', reviewed!.job!.id)
        .executeTakeFirstOrThrow(),
    ])
    expect(candidate).toEqual({ candidate_status: 'accepted', ai_knowledge_record_id: null })
    expect(job.status).toBe('skipped')
    expect(hook.promoteCanonical).not.toHaveBeenCalled()
    expect(hook.afterPrimaryPromotion).not.toHaveBeenCalled()
  })

  it('replays one canonical promotion key on worker retry', async () => {
    const materialization = persistedCanonicalPromotion()
    const hook: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn(),
      promoteCanonical: vi.fn().mockResolvedValue(materialization),
    }
    const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
    const memoryType = `au_retry_${randomUUID()}`
    const proposed = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: alternateTargetRefId,
      memoryType,
      memoryText: 'Exact retry fixture.',
      evidenceRefs: [`object_ref:${alternateTargetRefId}`],
      confidenceScore: 95,
      atomicUnitSemanticProposal: atomicMemoryProposal(),
    })
    const reviewed = await firewall.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })
    const first = await claimAndExecuteMemory(firewall, reviewed!.job!, 'au-retry-worker-1')
    await db
      .updateTable('memory_firewall_job')
      .set({
        status: 'retry_scheduled',
        run_after: new Date(),
        completed_at: null,
        result_json: sql`'{}'::jsonb`,
        lease_owner: null,
        lease_until: null,
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', reviewed!.job!.id)
      .execute()
    const retry = await claimAndExecuteMemory(firewall, reviewed!.job!, 'au-retry-worker-2')

    expect(first).toMatchObject({ primary_reused: false })
    expect(retry).toMatchObject({
      candidate_id: proposed.candidate.id,
      knowledge_record_id: null,
      primary_reused: true,
      atomic_unit: {
        operation_id: materialization.materialization_operation_id,
        unit_id: materialization.atomic_unit_id,
      },
    })
    expect(hook.promoteCanonical).toHaveBeenCalledTimes(2)
    const firstHook = vi.mocked(hook.promoteCanonical!).mock.calls[0]![0]
    const retryHook = vi.mocked(hook.promoteCanonical!).mock.calls[1]![0]
    expect(retryHook.promotionIdempotencyKey).toBe(firstHook.promotionIdempotencyKey)
    expect(
      await db
        .selectFrom('ai_knowledge_record')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('record_type', '=', `memory.${memoryType}`)
        .where('source_hash', '=', proposed.candidate.source_hash)
        .execute()
    ).toHaveLength(0)
  })

  it('promotes reviewed memory only to the canonical Atomic Unit and replays one producer key', async () => {
    const priorWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    if (!priorWrappingKey?.trim()) {
      process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
    }
    try {
      await runWithDatabaseTenantContext(
        {
          tenantId,
          userId: actorUserId,
          tenantRole: 'admin',
          isPlatformAdmin: false,
        },
        async () => {
          const scopedDb = tenantDb
          const shadow = await new ToolBrokerRolloutService(scopedDb).requestDecision({
            tenantId,
            capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
            capabilityVersion: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
            idempotencyKey: `memory-au-shadow:${tenantId}`,
            toStage: 'shadow',
            reason: 'Tenant-isolated Memory Firewall Atomic Unit integration test.',
            executionRole: 'fixture',
          })
          expect(shadow.decision.decision).toBe('applied')

          const scorecardId = randomUUID()
          const scorecardHash = 'e'.repeat(64)
          await scopedDb
            .insertInto('tool_broker_capability_scorecard')
            .values({
              id: scorecardId,
              tenant_id: tenantId,
              capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
              capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
              eval_run_id: null,
              idempotency_key: `memory-au-canary-scorecard:${tenantId}`,
              scorecard_schema_version: 'sara.toolbroker.scorecard.v1',
              scorecard_hash: scorecardHash,
              status: 'passed',
              sample_size: 1,
              critical_regression_count: 0,
              metrics_json: { fixture: 'canonical-memory-primary' },
              gates_json: sql<[]>`
                '[{"gate_key":"memory-canary-fixture","passed":true,"critical":true,"comparator":"eq","threshold":true}]'::jsonb
              `,
              failures_json: sql<[]>`'[]'::jsonb`,
              created_at: new Date(),
            })
            .execute()
          await scopedDb
            .insertInto('tool_broker_evaluation_artifact')
            .values([
              {
                id: randomUUID(),
                tenant_id: tenantId,
                capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
                capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
                eval_run_id: null,
                scorecard_id: scorecardId,
                artifact_kind: 'representative_suite',
                schema_version: 'fixture.v1',
                idempotency_key: `memory-au-canary-suite:${tenantId}`,
                artifact_hash: 'f'.repeat(64),
                artifact_json: { isolated_fixture: true },
                provenance_json: {},
                created_at: new Date(),
              },
              {
                id: randomUUID(),
                tenant_id: tenantId,
                capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
                capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
                eval_run_id: null,
                scorecard_id: scorecardId,
                artifact_kind: 'scorecard_reproduction',
                schema_version: 'fixture.v1',
                idempotency_key: `memory-au-canary-reproduction:${tenantId}`,
                artifact_hash: 'a'.repeat(64),
                artifact_json: { isolated_fixture: true, scorecard_hash: scorecardHash },
                provenance_json: {},
                created_at: new Date(),
              },
            ])
            .execute()
          const canary = await new ToolBrokerRolloutService(scopedDb).requestDecision({
            tenantId,
            capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
            capabilityVersion: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
            idempotencyKey: `memory-au-canary:${tenantId}`,
            expectedDecisionId: shadow.decision.id,
            toStage: 'canary',
            scorecardId,
            reason: 'Enable canonical reviewed-memory materialization for the isolated fixture.',
            executionRole: 'fixture',
          })
          expect(canary.decision).toMatchObject({ decision: 'applied', to_stage: 'canary' })

          const proposal = atomicMemoryProposal()
          const firewall = new MemoryFirewallService(scopedDb, {
            atomicUnitShadow: createMemoryFirewallAtomicUnitShadowHook(scopedDb),
          })
          const memoryType = `au_runtime_${randomUUID()}`
          const proposed = await firewall.proposeMemoryCandidate({
            tenantId,
            objectRefId: runtimeSourceRefId,
            memoryType,
            memoryText: 'Use concise status updates.',
            evidenceRefs: [`object_ref:${runtimeSourceRefId}`],
            sourceObjectRefIds: [runtimeSourceRefId],
            confidenceScore: 100,
            atomicUnitSemanticProposal: proposal,
          })
          const reviewed = await firewall.reviewMemoryCandidate({
            tenantId,
            candidateId: proposed.candidate.id,
            actorUserId,
            action: 'accept',
          })
          const first = await claimAndExecuteMemory(
            firewall,
            reviewed!.job!,
            'au-runtime-worker-1'
          )

          expect(first).toMatchObject({
            candidate_id: proposed.candidate.id,
            knowledge_record_id: null,
            primary_reused: false,
            atomic_unit: {
              operation_id: expect.any(String),
              unit_id: expect.any(String),
            },
          })
          expect(
            await scopedDb
              .selectFrom('prepared_memory_candidate')
              .select(['candidate_status', 'policy_state', 'ai_knowledge_record_id'])
              .where('tenant_id', '=', tenantId)
              .where('id', '=', proposed.candidate.id)
              .executeTakeFirstOrThrow()
          ).toEqual({
            candidate_status: 'promoted',
            policy_state: 'promoted',
            ai_knowledge_record_id: null,
          })
          expect(
            await scopedDb
              .selectFrom('ai_knowledge_record')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .where('record_type', '=', `memory.${memoryType}`)
              .execute()
          ).toHaveLength(0)
          expect(
            await scopedDb
              .selectFrom('atomic_unit_memory_promotion_link')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .where('prepared_memory_candidate_id', '=', proposed.candidate.id)
              .execute()
          ).toHaveLength(0)

          await scopedDb
            .updateTable('memory_firewall_job')
            .set({
              status: 'retry_scheduled',
              run_after: new Date(),
              completed_at: null,
              result_json: sql`'{}'::jsonb`,
              lease_owner: null,
              lease_until: null,
            } as any)
            .where('tenant_id', '=', tenantId)
            .where('id', '=', reviewed!.job!.id)
            .execute()
          const retry = await claimAndExecuteMemory(
            firewall,
            reviewed!.job!,
            'au-runtime-worker-2'
          )
          expect(retry).toMatchObject({
            candidate_id: proposed.candidate.id,
            knowledge_record_id: null,
            primary_reused: true,
            atomic_unit: first.atomic_unit,
          })
          expect(
            await scopedDb
              .selectFrom('atomic_unit_candidate')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .execute()
          ).toHaveLength(1)
          expect(
            await scopedDb
              .selectFrom('atomic_unit')
              .select('id')
              .where('tenant_id', '=', tenantId)
              .execute()
          ).toHaveLength(1)
        }
      )
    } finally {
      if (priorWrappingKey === undefined) delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
      else process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorWrappingKey
    }
  })

  it('keeps the candidate unpromoted when canonical Atomic Unit materialization fails', async () => {
    const hook: MemoryFirewallAtomicUnitShadowHook = {
      afterPrimaryPromotion: vi.fn(),
      promoteCanonical: vi.fn().mockRejectedValue(new Error('materializer unavailable')),
    }
    const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
    const proposed = await firewall.proposeMemoryCandidate({
      tenantId,
      objectRefId: sourceRefId,
      memoryType: `au_failure_${randomUUID()}`,
      memoryText: 'Shadow failure isolation fixture.',
      evidenceRefs: [`object_ref:${sourceRefId}`],
      confidenceScore: 95,
      atomicUnitSemanticProposal: atomicMemoryProposal(),
    })
    const reviewed = await firewall.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })

    await expect(
      claimAndExecute(firewall, reviewed!.job!, 'au-failure-worker')
    ).rejects.toThrow('materializer unavailable')
    const [candidate, job] = await Promise.all([
      db
        .selectFrom('prepared_memory_candidate')
        .select(['candidate_status', 'ai_knowledge_record_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', proposed.candidate.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('memory_firewall_job')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', reviewed!.job!.id)
        .executeTakeFirstOrThrow(),
    ])
    expect(candidate).toEqual({
      candidate_status: 'accepted',
      ai_knowledge_record_id: null,
    })
    expect(job.status).toBe('retry_scheduled')
  })

  it.each([
    [
      'unreviewed',
      {
        candidate_status: 'pending',
        policy_state: 'review_required',
        reviewed_by: null,
        reviewed_at: null,
      },
    ],
    ['rejected', { candidate_status: 'rejected', policy_state: 'rejected' }],
    [
      'superseded',
      { candidate_status: 'superseded', policy_state: 'stale', invalidated_at: new Date() },
    ],
    [
      'invalidated',
      { candidate_status: 'accepted', policy_state: 'accepted', invalidated_at: new Date() },
    ],
    [
      'expired',
      {
        candidate_status: 'accepted',
        policy_state: 'accepted',
        valid_until: new Date(Date.now() - 1_000),
      },
    ],
  ] as const)(
    'blocks %s candidates before canonical promotion',
    async (_state, update) => {
      const hook: MemoryFirewallAtomicUnitShadowHook = {
        afterPrimaryPromotion: vi.fn(),
        promoteCanonical: vi.fn(),
      }
      const firewall = new MemoryFirewallService(db, { atomicUnitShadow: hook })
      const memoryType = `au_block_${_state}_${randomUUID()}`
      const proposed = await firewall.proposeMemoryCandidate({
        tenantId,
        objectRefId: targetRefId,
        memoryType,
        memoryText: `${_state} lifecycle fixture.`,
        evidenceRefs: [`object_ref:${targetRefId}`],
        confidenceScore: 95,
        atomicUnitSemanticProposal: atomicMemoryProposal(),
      })
      const reviewed = await firewall.reviewMemoryCandidate({
        tenantId,
        candidateId: proposed.candidate.id,
        actorUserId,
        action: 'accept',
      })
      await db
        .updateTable('prepared_memory_candidate')
        .set(update as any)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', proposed.candidate.id)
        .execute()

      await expect(claimAndExecute(firewall, reviewed!.job!, `au-block-${_state}`)).rejects.toThrow(
        'POLICY_BLOCKED'
      )
      expect(hook.promoteCanonical).not.toHaveBeenCalled()
      expect(hook.afterPrimaryPromotion).not.toHaveBeenCalled()
      expect(
        await db
          .selectFrom('ai_knowledge_record')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('record_type', '=', `memory.${memoryType}`)
          .execute()
      ).toHaveLength(0)
    }
  )

  it('rejects cross-tenant evidence and object targets before candidate persistence', async () => {
    await expect(
      service.proposeIdentityCandidate({
        tenantId,
        sourceObjectRefId: targetRefId,
        targetObjectRefId: otherTenantRefId,
        relationType,
        relationLabel: 'Cross-tenant relation',
        resolutionTier: 'deterministic',
        deterministicKey: 'cross-tenant',
        evidenceRefs: [`object_ref:${targetRefId}`],
      })
    ).rejects.toThrow('POLICY_BLOCKED')

    await expect(
      service.proposeMemoryCandidate({
        tenantId,
        objectRefId: targetRefId,
        memoryType: 'cross_tenant',
        memoryText: 'This must never persist.',
        evidenceRefs: [`object_ref:${otherTenantRefId}`],
      })
    ).rejects.toThrow('POLICY_BLOCKED')

    expect(
      await db
        .selectFrom('prepared_memory_candidate')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('memory_type', '=', 'cross_tenant')
        .execute()
    ).toHaveLength(0)
  })

  it('keeps rejected and secret-bearing memory outside the review and promotion path', async () => {
    const proposed = await service.proposeMemoryCandidate({
      tenantId,
      objectRefId: targetRefId,
      memoryType: 'credential',
      memoryText: 'api_key=super-secret-value-123456',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 100,
      sensitiveCategory: 'credential',
    })

    expect(proposed.decision.reason).toBe('credential_secret_detected')
    expect(proposed.candidate.candidate_status).toBe('rejected')
    expect(proposed.candidate.memory_text).not.toContain('super-secret-value')
    await expect(
      service.reviewMemoryCandidate({
        tenantId,
        candidateId: proposed.candidate.id,
        actorUserId,
        action: 'accept',
        explicitSensitiveConfirmation: true,
      })
    ).rejects.toThrow('no longer reviewable')
  })

  it('delays future-valid memory and sweeps due decay without user interaction', async () => {
    const validFrom = new Date(Date.now() + 3_600_000)
    const proposed = await service.proposeMemoryCandidate({
      tenantId,
      objectRefId: targetRefId,
      memoryType: 'future_context',
      memoryText: 'This context becomes valid later.',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 90,
      validFrom,
      decayAfter: new Date(Date.now() + 7_200_000),
    })
    const reviewed = await service.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })
    expect(reviewed!.job!.run_after.getTime()).toBe(validFrom.getTime())
    expect((await service.discoverJobs(100)).some((job) => job.id === reviewed!.job!.id)).toBe(
      false
    )

    await db
      .updateTable('prepared_memory_candidate')
      .set({ decay_after: new Date(Date.now() - 1_000) })
      .where('id', '=', proposed.candidate.id)
      .execute()
    expect(await service.sweepDueLifecycle()).toBeGreaterThanOrEqual(1)
    const stale = await db
      .selectFrom('prepared_memory_candidate')
      .selectAll()
      .where('id', '=', proposed.candidate.id)
      .executeTakeFirstOrThrow()
    expect(stale.candidate_status).toBe('stale')
  })

  it('recovers expired promotion leases instead of leaving jobs permanently running', async () => {
    const proposed = await service.proposeMemoryCandidate({
      tenantId,
      objectRefId: targetRefId,
      memoryType: 'lease_recovery',
      memoryText: 'Temporary lease recovery fixture.',
      evidenceRefs: [`object_ref:${targetRefId}`],
      confidenceScore: 90,
    })
    const reviewed = await service.reviewMemoryCandidate({
      tenantId,
      candidateId: proposed.candidate.id,
      actorUserId,
      action: 'accept',
    })
    await db
      .updateTable('memory_firewall_job')
      .set({
        status: 'running',
        attempt: 1,
        lease_owner: 'expired-worker',
        lease_until: new Date(Date.now() - 60_000),
      })
      .where('id', '=', reviewed!.job!.id)
      .execute()

    const discovered = await service.discoverJobs(20)
    expect(discovered.some((job) => job.id === reviewed!.job!.id)).toBe(true)
    const recovered = await db
      .selectFrom('memory_firewall_job')
      .selectAll()
      .where('id', '=', reviewed!.job!.id)
      .executeTakeFirstOrThrow()
    expect(recovered.status).toBe('retry_scheduled')
    expect(recovered.lease_owner).toBeNull()
  })
})
