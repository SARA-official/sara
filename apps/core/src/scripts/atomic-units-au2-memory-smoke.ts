import { readKnowledge } from '../db/repositories/knowledgeRead'
import { randomBytes, randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import pg from 'pg'

import { closeDatabase, getDatabase, type Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY } from '../services/atomic-units/AtomicUnitMemoryFirewallPilotService'
import type { AtomicUnitCandidateV1 } from '../services/atomic-units/AtomicUnitTypes'
import {
  createMemoryFirewallAtomicUnitShadowHook,
  MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
} from '../services/memory/MemoryFirewallAtomicUnitShadowRuntime'
import { MemoryFirewallService } from '../services/memory/MemoryFirewallService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'

const SMOKE_SCHEMA = 'sara.atomic-units.au2-memory-smoke.v1' as const

export const MEMORY_SMOKE_RESIDUAL_COUNT_KEYS = [
  'tenant_count',
  'object_ref_count',
  'memory_candidate_count',
  'review_event_count',
  'memory_job_count',
  'rollout_decision_count',
  'knowledge_record_count',
  'knowledge_link_count',
  'knowledge_evidence_count',
  'atomic_candidate_count',
  'atomic_candidate_source_count',
  'atomic_candidate_evidence_count',
  'atomic_fingerprint_key_count',
  'atomic_candidate_key_count',
  'memory_promotion_link_count',
  'atomic_derivation_source_count',
  'atomic_evidence_count',
  'atomic_assessment_count',
  'atomic_transition_count',
  'materialization_operation_count',
  'atomic_outbox_count',
  'atomic_unit_count',
  'atomic_head_count',
  'object_relationship_count',
] as const

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function requireExplicitMemoryCanaryActor(value: string | undefined): string {
  const actorUserId = value?.trim()
  if (!actorUserId) {
    throw new Error('SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID is required.')
  }
  if (!UUID_PATTERN.test(actorUserId)) {
    throw new Error('SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID must be a UUID.')
  }
  return actorUserId
}

export function buildMemorySmokeAggregate(input: {
  rolloutStage: string
  primaryRecordCount: number
  primaryReusedOnRetry: boolean
  shadowCandidateCount: number
  canonicalUnitCount: number
  canonicalRelationshipCount: number
  promotionJobAttempts: number
  canonicalPrimaryOnly?: boolean
}) {
  return {
    schema: SMOKE_SCHEMA,
    passed: true,
    rollout_stage: input.rolloutStage,
    primary_record_count: input.primaryRecordCount,
    primary_reused_on_retry: input.primaryReusedOnRetry,
    shadow_candidate_count: input.shadowCandidateCount,
    canonical_unit_count: input.canonicalUnitCount,
    canonical_relationship_count: input.canonicalRelationshipCount,
    promotion_job_attempts: input.promotionJobAttempts,
    ...(input.canonicalPrimaryOnly ? { canonical_primary_only: true as const } : {}),
    primary_write_preceded_shadow: input.canonicalPrimaryOnly ? false : true,
    model_calls: 0,
    provider_calls: 0,
    consumer_reads_enabled: false,
  } as const
}

function numeric(value: unknown): number {
  return Number(typeof value === 'string' ? value : (value ?? 0))
}

export function memorySmokeCleanupVerified(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const residual = value as Record<string, unknown>
  return MEMORY_SMOKE_RESIDUAL_COUNT_KEYS.every(
    (key) => Object.prototype.hasOwnProperty.call(residual, key) && numeric(residual[key]) === 0
  )
}

export async function main(): Promise<void> {
  const actorUserId = requireExplicitMemoryCanaryActor(
    process.env.SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID
  )
  const adminConnectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (!adminConnectionString) {
    throw new Error('An explicit admin database URL is required for the AU2 Memory smoke.')
  }
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is required for the AU2 Memory smoke.')
  }

  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 1 })
  const tenantId = randomUUID()
  const sourceObjectRefId = randomUUID()
  const sourceObjectId = randomUUID()
  const actorObjectRefId = randomUUID()
  const nonce = randomUUID()
  const priorWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
  if (!priorWrappingKey?.trim()) {
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
  }

  let output: ReturnType<typeof buildMemorySmokeAggregate> | null = null
  let cleanupVerified = false

  try {
    const authUser = await adminPool.query<{ exists: boolean }>(
      'SELECT EXISTS(SELECT 1 FROM auth.users WHERE id = $1) AS exists',
      [actorUserId]
    )
    if (authUser.rows[0]?.exists !== true) {
      throw new Error('The configured AU2 Memory canary actor does not exist.')
    }
    await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `atomic-unit-au2-memory-${nonce.slice(0, 8)}`,
    ])
    output = await runWithDatabaseTenantContext(
      { tenantId, userId: actorUserId, tenantRole: 'admin', isPlatformAdmin: false },
      async () => {
        const db = getDatabase()
        const now = new Date()
        await db
          .insertInto('object_ref')
          .values([
            {
              id: sourceObjectRefId,
              tenant_id: tenantId,
              workspace_id: null,
              object_type: 'contact',
              object_id: sourceObjectId,
              source_kind: 'provider_synced',
              source_provider: 'canary',
              source_external_id: sourceObjectId,
              source_account_id: null,
              owner_user_id: null,
              creator_user_id: null,
              active_hat_id: null,
              source_hash: 'a'.repeat(64),
              source_version: 1,
              visibility_scope: 'tenant',
              privacy_flags: {},
              no_ai_usage: false,
              ai_enrichment_state: 'completed',
              enrichment_error: null,
              deleted_at: null,
              created_at: now,
              updated_at: now,
            },
            {
              id: actorObjectRefId,
              tenant_id: tenantId,
              workspace_id: null,
              object_type: 'user',
              object_id: actorUserId,
              source_kind: 'system_created',
              source_provider: null,
              source_external_id: null,
              source_account_id: null,
              owner_user_id: actorUserId,
              creator_user_id: actorUserId,
              active_hat_id: null,
              source_hash: 'c'.repeat(64),
              source_version: 1,
              visibility_scope: 'tenant',
              privacy_flags: {},
              no_ai_usage: false,
              ai_enrichment_state: 'completed',
              enrichment_error: null,
              deleted_at: null,
              created_at: now,
              updated_at: now,
            },
          ])
          .execute()

        const shadow = await new ToolBrokerRolloutService(db).requestDecision({
          tenantId,
          capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
          capabilityVersion: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
          idempotencyKey: `au2-memory-smoke-rollout:${nonce}`,
          toStage: 'shadow',
          reason: 'Tenant-isolated AU2 Memory Firewall materialization canary.',
          executionRole: 'fixture',
        })
        if (shadow.decision.decision !== 'applied') {
          throw new Error('AU2 Memory smoke shadow rollout decision was not applied.')
        }
        const scorecardId = randomUUID()
        const scorecardHash = 'e'.repeat(64)
        await db
          .insertInto('tool_broker_capability_scorecard')
          .values({
            id: scorecardId,
            tenant_id: tenantId,
            capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
            capability_version: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
            eval_run_id: null,
            idempotency_key: `au2-memory-smoke-scorecard:${nonce}`,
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
            created_at: now,
          })
          .execute()
        await db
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
              idempotency_key: `au2-memory-smoke-suite:${nonce}`,
              artifact_hash: 'f'.repeat(64),
              artifact_json: { isolated_fixture: true },
              provenance_json: {},
              created_at: now,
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
              idempotency_key: `au2-memory-smoke-reproduction:${nonce}`,
              artifact_hash: 'a'.repeat(64),
              artifact_json: { isolated_fixture: true, scorecard_hash: scorecardHash },
              provenance_json: {},
              created_at: now,
            },
          ])
          .execute()
        const rollout = await new ToolBrokerRolloutService(db).requestDecision({
          tenantId,
          capabilityId: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
          capabilityVersion: MEMORY_FIREWALL_ATOMIC_UNIT_CAPABILITY_VERSION,
          idempotencyKey: `au2-memory-smoke-canary:${nonce}`,
          expectedDecisionId: shadow.decision.id,
          toStage: 'canary',
          scorecardId,
          reason: 'Enable canonical reviewed-memory materialization for the isolated smoke.',
          executionRole: 'fixture',
        })
        if (rollout.decision.decision !== 'applied') {
          throw new Error('AU2 Memory smoke canary rollout decision was not applied.')
        }

        const evidence = {
          object: {
            tenant_id: tenantId,
            object_type: 'contact' as const,
            object_id: sourceObjectId,
          },
          source_version: '1',
          source_hash: 'a'.repeat(64),
          locator: { type: 'structured_field' as const, field_path: ['memory_text'] },
          role: 'supporting' as const,
          observed_at: now.toISOString(),
          visibility_scope: 'tenant' as const,
          sensitivity: 'normal' as const,
          trust_tier: 'connected_provider' as const,
          allowed_use: ['candidate_generation' as const, 'memory' as const],
        }
        const userRef = {
          tenant_id: tenantId,
          object_type: 'user' as const,
          object_id: actorUserId,
        }
        const proposal: AtomicUnitCandidateV1 = {
          id: randomUUID(),
          tenant_id: tenantId,
          state: 'pending',
          meaning: {
            subject: userRef,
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
            observed_at: now.toISOString(),
          },
          scopes: { primary: { class: 'user', ref: userRef }, additional: [] },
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
        const firewall = new MemoryFirewallService(db, {
          atomicUnitShadow: createMemoryFirewallAtomicUnitShadowHook(db),
        })
        const memoryType = `au2_runtime_${nonce.replaceAll('-', '')}`
        const proposed = await firewall.proposeMemoryCandidate({
          tenantId,
          objectRefId: sourceObjectRefId,
          memoryType,
          memoryText: 'Use concise status updates.',
          evidenceRefs: [`object_ref:${sourceObjectRefId}`],
          sourceObjectRefIds: [sourceObjectRefId],
          confidenceScore: 100,
          atomicUnitSemanticProposal: proposal,
        })
        const reviewed = await firewall.reviewMemoryCandidate({
          tenantId,
          candidateId: proposed.candidate.id,
          actorUserId,
          action: 'accept',
        })
        if (!reviewed?.job) throw new Error('AU2 Memory smoke did not create a promotion job.')

        const execute = async (job: Database['memory_firewall_job'], workerId: string) => {
          const claimed = await firewall.claimJob({
            tenantId,
            jobId: job.id,
            workerId,
            leaseSeconds: 30,
          })
          if (!claimed) throw new Error('AU2 Memory smoke could not claim its promotion job.')
          const result = await firewall.executeClaimedJob({
            tenantId,
            jobId: job.id,
            workerId,
            leaseGeneration: Number(claimed.lease_generation),
          })
          if (
            !('knowledge_record_id' in result) ||
            !('primary_reused' in result) ||
            !('atomic_unit' in result)
          ) {
            throw new Error('AU2 Memory smoke expected a memory-promotion result.')
          }
          return result
        }

        const first = await execute(reviewed.job, `au2-memory-first:${nonce}`)
        if (first.knowledge_record_id !== null || !first.atomic_unit) {
          throw new Error('AU2 Memory first canonical persistence invariant failed.')
        }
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
          .where('id', '=', reviewed.job.id)
          .execute()
        const retry = await execute(reviewed.job, `au2-memory-retry:${nonce}`)
        if (retry.knowledge_record_id !== null || !retry.atomic_unit) {
          throw new Error('AU2 Memory retry canonical persistence invariant failed.')
        }

        const [
          knowledgeRows,
          atomicCandidates,
          atomicUnits,
          canonicalRelationships,
          primaryCandidate,
          job,
        ] = await Promise.all([
          db
            .selectFrom('ai_knowledge_record')
            .select(['id', 'is_current'])
            .where('tenant_id', '=', tenantId)
            .where('record_type', '=', `memory.${memoryType}`)
            .execute(),
          db
            .selectFrom('atomic_unit_candidate')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .execute(),
          readKnowledge('unit').select(db).select('id').where('tenant_id', '=', tenantId).execute(),
          db
            .selectFrom('object_relationship')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .execute(),
          db
            .selectFrom('prepared_memory_candidate')
            .select(['candidate_status', 'policy_state', 'ai_knowledge_record_id'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', proposed.candidate.id)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('memory_firewall_job')
            .select(['status', 'attempt'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', reviewed.job.id)
            .executeTakeFirstOrThrow(),
        ])
        const passed =
          first.primary_reused === false &&
          retry.primary_reused === true &&
          retry.knowledge_record_id === null &&
          first.atomic_unit.operation_id === retry.atomic_unit.operation_id &&
          first.atomic_unit.unit_id === retry.atomic_unit.unit_id &&
          knowledgeRows.length === 0 &&
          atomicCandidates.length === 1 &&
          atomicUnits.length === 1 &&
          canonicalRelationships.length === 0 &&
          primaryCandidate.candidate_status === 'promoted' &&
          primaryCandidate.policy_state === 'promoted' &&
          primaryCandidate.ai_knowledge_record_id === null &&
          job.status === 'completed' &&
          job.attempt === 2
        if (!passed) throw new Error('AU2 Memory smoke aggregate invariants failed.')

        return buildMemorySmokeAggregate({
          rolloutStage: rollout.decision.to_stage,
          primaryRecordCount: knowledgeRows.length,
          primaryReusedOnRetry: retry.primary_reused,
          shadowCandidateCount: atomicCandidates.length,
          canonicalUnitCount: atomicUnits.length,
          canonicalRelationshipCount: canonicalRelationships.length,
          promotionJobAttempts: job.attempt,
          canonicalPrimaryOnly: true,
        })
      }
    )
  } finally {
    await closeDatabase().catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.ai_knowledge_evidence WHERE tenant_id = $1', [tenantId])
      .catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.ai_knowledge_link WHERE tenant_id = $1', [tenantId])
      .catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
      .catch(() => undefined)
    await adminPool
      .query(
        "DELETE FROM public.ai_knowledge_record WHERE tenant_id = $1 AND record_type LIKE 'memory.au2_runtime_%'",
        [tenantId]
      )
      .catch(() => undefined)
    const residual = await adminPool
      .query<Partial<Record<(typeof MEMORY_SMOKE_RESIDUAL_COUNT_KEYS)[number], string>>>(
        `
          SELECT
            (SELECT count(*)::text FROM public.tenant WHERE id = $1) AS tenant_count,
            (SELECT count(*)::text FROM public.object_ref WHERE tenant_id = $1) AS object_ref_count,
            (SELECT count(*)::text FROM public.prepared_memory_candidate WHERE tenant_id = $1) AS memory_candidate_count,
            (SELECT count(*)::text FROM public.prepared_candidate_review_event WHERE tenant_id = $1) AS review_event_count,
            (SELECT count(*)::text FROM public.memory_firewall_job WHERE tenant_id = $1) AS memory_job_count,
            (SELECT count(*)::text FROM public.tool_broker_capability_rollout_decision WHERE tenant_id = $1) AS rollout_decision_count,
            (SELECT count(*)::text FROM public.ai_knowledge_record WHERE tenant_id = $1) AS knowledge_record_count,
            (SELECT count(*)::text FROM public.ai_knowledge_link WHERE tenant_id = $1) AS knowledge_link_count,
            (SELECT count(*)::text FROM public.ai_knowledge_evidence WHERE tenant_id = $1) AS knowledge_evidence_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE tenant_id = $1) AS atomic_candidate_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate_source WHERE tenant_id = $1) AS atomic_candidate_source_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate_evidence WHERE tenant_id = $1) AS atomic_candidate_evidence_count,
            (SELECT count(*)::text FROM public.atomic_unit_tenant_fingerprint_key WHERE tenant_id = $1) AS atomic_fingerprint_key_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate_key_registry WHERE tenant_id = $1) AS atomic_candidate_key_count,
            (SELECT count(*)::text FROM ${readKnowledge('promotion').qualified} WHERE tenant_id = $1) AS memory_promotion_link_count,
            (SELECT count(*)::text FROM ${readKnowledge('source').qualified} WHERE tenant_id = $1) AS atomic_derivation_source_count,
            (SELECT count(*)::text FROM ${readKnowledge('evidence').qualified} WHERE tenant_id = $1) AS atomic_evidence_count,
            (SELECT count(*)::text FROM ${readKnowledge('assessment').qualified} WHERE tenant_id = $1) AS atomic_assessment_count,
            (SELECT count(*)::text FROM ${readKnowledge('transition').qualified} WHERE tenant_id = $1) AS atomic_transition_count,
            (SELECT count(*)::text FROM ${readKnowledge('operation').qualified} WHERE tenant_id = $1) AS materialization_operation_count,
            (SELECT count(*)::text FROM public.atomic_unit_outbox WHERE tenant_id = $1) AS atomic_outbox_count,
            (SELECT count(*)::text FROM ${readKnowledge('unit').qualified} WHERE tenant_id = $1) AS atomic_unit_count,
            (SELECT count(*)::text FROM ${readKnowledge('head').qualified} WHERE tenant_id = $1) AS atomic_head_count,
            (SELECT count(*)::text FROM public.object_relationship WHERE tenant_id = $1) AS object_relationship_count
        `,
        [tenantId]
      )
      .catch(() => null)
    cleanupVerified = memorySmokeCleanupVerified(residual?.rows[0])
    await adminPool.end().catch(() => undefined)
    if (priorWrappingKey === undefined) delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    else process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorWrappingKey
  }

  if (!output) throw new Error('AU2 Memory smoke completed without an output.')
  if (!cleanupVerified) throw new Error('AU2 Memory smoke tenant cleanup could not be verified.')
  process.stdout.write(`${JSON.stringify({ ...output, cleanup_verified: true })}\n`)
}

if (require.main === module) {
  void main().catch((error) => {
    const safeMessages = new Set([
      'SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID is required.',
      'SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID must be a UUID.',
      'An explicit admin database URL is required for the AU2 Memory smoke.',
      'DATABASE_URL is required for the AU2 Memory smoke.',
      'The configured AU2 Memory canary actor does not exist.',
      'AU2 Memory smoke shadow rollout decision was not applied.',
      'AU2 Memory smoke canary rollout decision was not applied.',
      'AU2 Memory smoke did not create a promotion job.',
      'AU2 Memory smoke could not claim its promotion job.',
      'AU2 Memory first canonical persistence invariant failed.',
      'AU2 Memory retry canonical persistence invariant failed.',
      'AU2 Memory smoke aggregate invariants failed.',
      'AU2 Memory smoke completed without an output.',
      'AU2 Memory smoke tenant cleanup could not be verified.',
    ])
    const message =
      error instanceof Error && safeMessages.has(error.message)
        ? error.message
        : 'AU2 Memory smoke failed without emitting tenant data.'
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  })
}
