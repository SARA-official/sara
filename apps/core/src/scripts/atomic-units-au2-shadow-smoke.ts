import { readKnowledge } from '../db/repositories/knowledgeRead'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import pg from 'pg'

import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
} from '../services/atomic-units/AtomicUnitInitiativePilotService'
import {
  PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
  PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
} from '../services/prepared-work/PreparedAtomicUnitShadowPipelineService'
import { PreparedLaneExecutionService } from '../services/prepared-work/PreparedLaneExecutionService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../services/prepared-work/PreparationLaneRegistry'
import { buildPreparationRequirementPlan } from '../services/prepared-work/PreparationRequirementPlanner'
import { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'

const SMOKE_SCHEMA = 'sara.atomic-units.au2-shadow-smoke.v1' as const

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function numeric(value: unknown): number {
  return Number(typeof value === 'string' ? value : (value ?? 0))
}

async function main(): Promise<void> {
  const adminConnectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (!adminConnectionString) {
    throw new Error('An explicit admin database URL is required for the AU2 shadow smoke.')
  }
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is required for the AU2 shadow smoke.')
  }

  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 1 })
  const tenantId = randomUUID()
  const userId = randomUUID()
  const hatId = randomUUID()
  const initiativeId = randomUUID()
  const objectRefId = randomUUID()
  const runNonce = randomUUID()
  const workerId = `au2-shadow-smoke:${runNonce}`
  const sourceHash = hash(`au2-shadow-source:${runNonce}`)
  const priorWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
  if (!priorWrappingKey?.trim()) {
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
  }

  let output: Record<string, unknown> | null = null
  let cleanupVerified = false

  try {
    await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `atomic-unit-au2-smoke-${runNonce.slice(0, 8)}`,
    ])
    await adminPool.query('INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, $3)', [
      hatId,
      tenantId,
      'AU2 shadow smoke',
    ])
    await adminPool.query(
      `
        INSERT INTO public.initiative (
          id,
          tenant_id,
          hat_id,
          name,
          code,
          definition,
          status,
          type,
          owner_person_id,
          lead_agent_id,
          strategic_theme_id,
          start_date,
          target_date,
          estimated_weeks,
          notes,
          mission_title,
          mission_statement,
          mission_success_criteria,
          mission_support_mode,
          mission_energy_profile,
          budget_planned,
          resource_alloc_pct,
          kpi_snapshot_json,
          end_date,
          budget_external,
          budget_internal,
          budget_tokens,
          kpi_json,
          risk_level,
          priority,
          created_at,
          updated_at,
          archived_at
        ) VALUES (
          $1, $2, $3, $4, 'AU2', $5, 'active', 'standard',
          NULL, NULL, NULL, NULL, $6, 2, $7,
          NULL, NULL, '{}'::jsonb, NULL, NULL, NULL, NULL, '{}'::jsonb,
          NULL, NULL, NULL, NULL, '{}'::jsonb, 'low', 1, NOW(), NOW(), NULL
        )
      `,
      [
        initiativeId,
        tenantId,
        hatId,
        'Atomic Unit AU2 shadow initiative',
        'Tenant-isolated Prepared Work shadow canary.',
        '2026-08-01',
        'This fixture must never produce canonical Atomic Unit rows.',
      ]
    )
    await adminPool.query(
      `
        INSERT INTO public.object_ref (
          id,
          tenant_id,
          object_type,
          object_id,
          source_kind,
          source_hash,
          source_version,
          visibility_scope,
          privacy_flags,
          no_ai_usage,
          ai_enrichment_state,
          created_at,
          updated_at
        ) VALUES (
          $1, $2, 'initiative', $3, 'system_created', $4, 1,
          'tenant', '{}'::jsonb, FALSE, 'completed', NOW(), NOW()
        )
      `,
      [objectRefId, tenantId, initiativeId, sourceHash]
    )

    output = await runWithDatabaseTenantContext(
      {
        tenantId,
        userId,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      async () => {
        const db = getDatabase()
        const now = new Date()
        const plan = buildPreparationRequirementPlan({
          profileKey: 'base',
          sourceHash,
          noAiUsage: false,
          deleted: false,
          requested: ['atomic_units'],
          variants: { atomic_units: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT },
          laneOverrides: { atomic_units: 'prepared.atomic_unit' },
          configVersions: {
            metadata: 'default',
            atomic_units: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
          },
          modelVersions: { metadata: 'none', atomic_units: 'none' },
        })
        const metadata = plan.find((item) => item.requirementKey === 'metadata')
        if (!metadata) throw new Error('AU2 smoke planner omitted the metadata prerequisite.')

        await db
          .insertInto('prepared_object_requirement')
          .values({
            tenant_id: tenantId,
            object_ref_id: objectRefId,
            profile_key: metadata.profileKey,
            requirement_key: metadata.requirementKey,
            lane_id: metadata.laneId,
            lane_variant: metadata.laneVariant,
            lane_version: metadata.laneVersion,
            registry_version: metadata.registryVersion,
            registry_hash: metadata.registryHash,
            source_hash: metadata.sourceHash,
            dependency_fingerprint: metadata.dependencyFingerprint,
            policy_fingerprint: metadata.policyFingerprint,
            config_fingerprint: metadata.configFingerprint,
            model_fingerprint: metadata.modelFingerprint,
            input_fingerprint: metadata.inputFingerprint,
            generation_number: 1,
            is_current: true,
            state: 'satisfied',
            freshness_status: 'current',
            dependency_status: 'ready',
            policy_status: 'allowed',
            retry_status: 'not_applicable',
            readiness_status: 'ready',
            priority_class: 'p4',
            cost_class: metadata.costClass,
            estimated_cost_units: '0',
            actual_cost_units: '0',
            token_usage_json: jsonb({}),
            dependency_keys: metadata.dependencyKeys,
            reason: 'AU2 smoke metadata prerequisite.',
            state_details_json: jsonb({ fixture: SMOKE_SCHEMA }),
            output_fingerprint: hash(`au2-smoke-metadata:${runNonce}`),
            output_verified_at: now,
            evaluated_at: now,
            satisfied_at: now,
          } as any)
          .execute()

        const rollout = await new ToolBrokerRolloutService(db).requestDecision({
          tenantId,
          capabilityId: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
          capabilityVersion: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
          idempotencyKey: `au2-shadow-smoke-rollout:${runNonce}`,
          toStage: 'shadow',
          reason: 'Tenant-isolated AU2 Initiative shadow canary.',
          executionRole: 'fixture',
        })
        if (rollout.decision.decision !== 'applied') {
          throw new Error('AU2 smoke shadow rollout decision was not applied.')
        }

        const ledger = new PreparedWorkLedgerService(db)
        const envelope = await ledger.ensure({
          tenantId,
          objectRefId,
          lane: 'prepared.atomic_unit',
          requirementKey: 'atomic_units',
          requirementProfileKey: 'base',
          requirementVariant: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
          configVersion: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
          modelVersion: 'none',
          sourceHash,
          jobVersion: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
          idempotencyKey: `au2-shadow-smoke-job:${runNonce}`,
          priorityClass: 'p4',
          maxAttempts: 1,
          metrics: { fixture: SMOKE_SCHEMA },
        })
        const execution = new PreparedLaneExecutionService(db)
        const runnable = await execution.discoverRunnable({ tenantIds: [tenantId], limit: 10 })
        if (!runnable.some((item) => item.id === envelope.id)) {
          throw new Error('AU2 smoke job was not discoverable through the canonical dispatcher.')
        }

        const claimed = await ledger.claim({
          tenantId,
          preparedJobId: envelope.id,
          workerId,
          leaseSeconds: 60,
        })
        if (!claimed.claimed || !claimed.envelope) {
          throw new Error(`AU2 smoke job was not claimed: ${claimed.reason}`)
        }
        const result = await execution.executeClaimed({
          tenantId,
          preparedJobId: envelope.id,
          workerId,
          leaseGeneration: claimed.envelope.leaseGeneration,
        })
        if (!result.completed || result.lane !== 'prepared.atomic_unit') {
          throw new Error('AU2 smoke dispatcher did not complete the atomic shadow lane.')
        }

        const job = await db
          .selectFrom('prepared_job')
          .select(['status', 'attempt', 'metrics_json', 'requirement_id'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', envelope.id)
          .executeTakeFirstOrThrow()
        const requirement = await db
          .selectFrom('prepared_object_requirement')
          .select([
            'state',
            'freshness_status',
            'readiness_status',
            'output_fingerprint',
            'output_verified_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', job.requirement_id!)
          .executeTakeFirstOrThrow()
        const candidateCount = await db
          .selectFrom('atomic_unit_candidate')
          .select(({ fn }) => fn.countAll<string>().as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow()
        const unitCount = await readKnowledge('unit').select(db)
          .select(({ fn }) => fn.countAll<string>().as('count'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow()

        const metrics = job.metrics_json
        const passed =
          job.status === 'completed' &&
          job.attempt === 1 &&
          metrics.schema === PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA &&
          metrics.profile === PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT &&
          metrics.status === 'shadowed' &&
          metrics.source_hash === sourceHash &&
          typeof metrics.artifact_fingerprint === 'string' &&
          /^[a-f0-9]{64}$/.test(metrics.artifact_fingerprint) &&
          numeric(metrics.unit_count) > 0 &&
          numeric(metrics.candidate_count) === 0 &&
          metrics.rollout_decision_id === rollout.decision.id &&
          requirement.state === 'satisfied' &&
          requirement.freshness_status === 'current' &&
          requirement.readiness_status === 'ready' &&
          Boolean(requirement.output_fingerprint && requirement.output_verified_at) &&
          numeric(candidateCount.count) === 0 &&
          numeric(unitCount.count) === 0
        if (!passed) throw new Error('AU2 shadow smoke invariants did not pass.')

        return {
          schema: SMOKE_SCHEMA,
          passed: true,
          lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
          profile: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
          rollout_stage: rollout.decision.to_stage,
          job_status: job.status,
          job_attempts: job.attempt,
          requirement_state: requirement.state,
          virtual_unit_count: numeric(metrics.unit_count),
          candidate_count: numeric(candidateCount.count),
          canonical_unit_count: numeric(unitCount.count),
          model_calls: 0,
          provider_calls: 0,
          consumer_reads_enabled: false,
        }
      }
    )

    const key = await adminPool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.atomic_unit_tenant_fingerprint_key WHERE tenant_id = $1',
      [tenantId]
    )
    if (numeric(key.rows[0]?.count) !== 1) {
      throw new Error('AU2 smoke did not provision exactly one tenant fingerprint key.')
    }
    output.fingerprint_key_provisioned = true
  } finally {
    await closeDatabase().catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
      .catch(() => undefined)
    const residual = await adminPool
      .query<{
        tenant_count: string
        job_count: string
        requirement_count: string
        key_count: string
        candidate_count: string
        unit_count: string
      }>(
        `
          SELECT
            (SELECT count(*)::text FROM public.tenant WHERE id = $1) AS tenant_count,
            (SELECT count(*)::text FROM public.prepared_job WHERE tenant_id = $1) AS job_count,
            (SELECT count(*)::text FROM public.prepared_object_requirement WHERE tenant_id = $1) AS requirement_count,
            (SELECT count(*)::text FROM public.atomic_unit_tenant_fingerprint_key WHERE tenant_id = $1) AS key_count,
            (SELECT count(*)::text FROM public.atomic_unit_candidate WHERE tenant_id = $1) AS candidate_count,
            (SELECT count(*)::text FROM ${readKnowledge('unit').qualified} WHERE tenant_id = $1) AS unit_count
        `,
        [tenantId]
      )
      .catch(() => null)
    cleanupVerified = Boolean(
      residual?.rows[0] && Object.values(residual.rows[0]).every((value) => numeric(value) === 0)
    )
    await adminPool.end().catch(() => undefined)
    if (priorWrappingKey === undefined) delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    else process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorWrappingKey
  }

  if (!output) throw new Error('AU2 shadow smoke completed without an output.')
  if (!cleanupVerified) throw new Error('AU2 shadow smoke tenant cleanup could not be verified.')
  output.cleanup_verified = true
  process.stdout.write(`${JSON.stringify(output)}\n`)
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
