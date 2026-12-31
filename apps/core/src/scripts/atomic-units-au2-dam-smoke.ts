import { readKnowledge } from '../db/repositories/knowledgeRead'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import pg from 'pg'

import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  atomicUnitDamPreparedRequestFingerprint,
  ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
  type AtomicUnitDamPreparedRequestIdentity,
} from '../services/atomic-units/AtomicUnitDamPreparedMaterializerService'
import {
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
} from '../services/atomic-units/AtomicUnitDamPilotService'
import type { AtomicUnitCandidateV1 } from '../services/atomic-units/AtomicUnitTypes'
import { SIGNATURE_VISUAL_INSPECTION_SCHEMA } from '../services/evidence/SignatureStatusVerificationService'
import {
  PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
  PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
} from '../services/prepared-work/PreparedAtomicUnitShadowPipelineService'
import { PreparedLaneExecutionService } from '../services/prepared-work/PreparedLaneExecutionService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../services/prepared-work/PreparationLaneRegistry'
import { buildPreparationRequirementPlan } from '../services/prepared-work/PreparationRequirementPlanner'
import { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'

const SMOKE_SCHEMA = 'sara.atomic-units.au2-dam-smoke.v1' as const

function digest(value: string): string {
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
    throw new Error('An explicit admin database URL is required for the AU2 DAM smoke.')
  }
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is required for the AU2 DAM smoke.')
  }

  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 1 })
  const tenantId = randomUUID()
  const assetId = randomUUID()
  const assetVersionId = randomUUID()
  const assetObjectRefId = randomUUID()
  const versionObjectRefId = randomUUID()
  const visualPageId = randomUUID()
  const selectionId = randomUUID()
  const proposalId = randomUUID()
  const nonce = randomUUID()
  const workerId = `au2-dam-smoke:${nonce}`
  const assetHash = digest(`au2-dam-asset:${nonce}`)
  const versionHash = digest(`au2-dam-version:${nonce}`)
  const priorWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
  if (!priorWrappingKey?.trim()) {
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
  }

  let output: Record<string, unknown> | null = null
  let cleanupVerified = false

  try {
    const authUser = await adminPool.query<{ id: string }>(
      'SELECT id::text AS id FROM auth.users ORDER BY created_at LIMIT 1'
    )
    const userId = authUser.rows[0]?.id
    if (!userId) throw new Error('The AU2 DAM smoke requires one existing auth user.')

    await adminPool.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `atomic-unit-au2-dam-${nonce.slice(0, 8)}`,
    ])

    output = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      async () => {
        const db = getDatabase()
        const now = new Date()
        await db
          .insertInto('assets')
          .values({
            id: assetId,
            tenant_id: tenantId,
            owner_id: userId,
            title: 'AU2 DAM visual abstention canary',
            description: null,
            original_filename: 'unsigned-contract.pdf',
            mime: 'application/pdf',
            size_bytes: 512,
            read_only: false,
            no_ai_usage: false,
            current_version: 1,
            status: 'ready',
            deleted_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute()
        await db
          .insertInto('asset_versions')
          .values({
            id: assetVersionId,
            asset_id: assetId,
            version_number: 1,
            storage_bucket: 'assets',
            storage_path: `canary/${assetVersionId}/unsigned-contract.pdf`,
            filename: 'unsigned-contract.pdf',
            mime: 'application/pdf',
            size_bytes: 512,
            checksum: versionHash,
            metadata: { author: 'AU2 canary' },
            status: 'ready',
            created_by: userId,
            deleted_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute()
        await db
          .insertInto('object_ref')
          .values([
            {
              id: assetObjectRefId,
              tenant_id: tenantId,
              workspace_id: null,
              object_type: 'asset',
              object_id: assetId,
              source_kind: 'user_created',
              source_provider: 'sara-dam',
              source_external_id: null,
              source_account_id: null,
              owner_user_id: userId,
              creator_user_id: userId,
              active_hat_id: null,
              source_hash: assetHash,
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
              id: versionObjectRefId,
              tenant_id: tenantId,
              workspace_id: null,
              object_type: 'asset_version',
              object_id: assetVersionId,
              source_kind: 'user_created',
              source_provider: 'sara-dam',
              source_external_id: null,
              source_account_id: null,
              owner_user_id: userId,
              creator_user_id: userId,
              active_hat_id: null,
              source_hash: versionHash,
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
        await db
          .insertInto('prepared_visual_evidence_page')
          .values({
            id: visualPageId,
            tenant_id: tenantId,
            asset_id: assetId,
            asset_version_id: assetVersionId,
            page_number: 1,
            render_profile_version: 'visual-evidence.page.v1',
            status: 'available',
            derivative_id: null,
            source_hash: versionHash,
            reason_code: null,
            metadata_json: {
              signature_visual_inspection: {
                schema: SIGNATURE_VISUAL_INSPECTION_SCHEMA,
                performed: true,
                status: 'visibly_signed',
                scope: 'page',
              },
            },
            prepared_at: now,
            invalidated_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute()

        const sourceRef = {
          object: {
            tenant_id: tenantId,
            object_type: 'asset_version' as const,
            object_id: assetVersionId,
          },
          source_version: '1',
          source_hash: versionHash,
          observed_at: now.toISOString(),
          locator: { type: 'whole_object' as const },
          role: 'contextual' as const,
          visibility_scope: 'tenant' as const,
          sensitivity: 'normal' as const,
          trust_tier: 'first_party' as const,
          allowed_use: ['candidate_generation' as const, 'audit' as const],
        }
        const visualRef = {
          ...sourceRef,
          locator: {
            type: 'document_page' as const,
            page_ref: {
              tenant_id: tenantId,
              object_type: 'prepared_document_page' as const,
              object_id: visualPageId,
            },
          },
          role: 'visual_confirmation' as const,
        }
        const proposal: AtomicUnitCandidateV1 = {
          id: proposalId,
          tenant_id: tenantId,
          state: 'pending',
          meaning: {
            subject: sourceRef.object,
            label: { key: 'document.signature_state', version: 1 },
            unit_type: 'observation',
            value: { type: 'enum', value: 'visibly_signed' },
            qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
            observed_at: now.toISOString(),
          },
          scopes: { primary: { class: 'object', ref: sourceRef.object }, additional: [] },
          source_refs: [sourceRef],
          evidence_refs: [visualRef],
          contradiction_refs: [],
          proposed_support: 'supported',
          confidence: { kind: 'model_self_assessment', value: 0.9 },
          persistence_intent: 'object_scoped',
          origin: {
            kind: 'model',
            key: 'dam.document.extractor',
            version: '1',
            model_provider: 'canary',
            model_name: 'no-provider-call',
            prompt_version: 'au2-dam-smoke.v1',
          },
          semantic_fingerprint: '0'.repeat(64),
          idempotency_key: `au2-dam-smoke:${proposalId}`,
          reason_code: 'model_extraction',
          limitations: [],
        }
        const requestIdentity: AtomicUnitDamPreparedRequestIdentity = {
          tenant_id: tenantId,
          profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
          selection_id: selectionId,
          asset_id: assetId,
          asset_version_id: assetVersionId,
          source_object_type: 'asset_version',
          expected_source_version: '1',
          expected_source_hash: versionHash,
          proposals: [{ profile: 'document-visual', proposal }],
        }
        const requestFingerprint = atomicUnitDamPreparedRequestFingerprint(requestIdentity)
        const plan = buildPreparationRequirementPlan({
          profileKey: 'base',
          sourceHash: versionHash,
          noAiUsage: false,
          deleted: false,
          requested: ['atomic_units'],
          variants: { atomic_units: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT },
          laneOverrides: { atomic_units: 'prepared.atomic_unit' },
          configVersions: {
            metadata: 'default',
            atomic_units: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
          },
          modelVersions: { metadata: 'none', atomic_units: 'none' },
        })
        const metadata = plan.find((item) => item.requirementKey === 'metadata')
        if (!metadata) throw new Error('AU2 DAM smoke planner omitted the metadata prerequisite.')
        await db
          .insertInto('prepared_object_requirement')
          .values({
            tenant_id: tenantId,
            object_ref_id: versionObjectRefId,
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
            reason: 'AU2 DAM smoke metadata prerequisite.',
            state_details_json: jsonb({ fixture: SMOKE_SCHEMA }),
            output_fingerprint: digest(`au2-dam-metadata:${nonce}`),
            output_verified_at: now,
            evaluated_at: now,
            satisfied_at: now,
          } as any)
          .execute()

        const rollout = await new ToolBrokerRolloutService(db).requestDecision({
          tenantId,
          capabilityId: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_ID,
          capabilityVersion: ATOMIC_UNIT_DAM_PILOT_CAPABILITY_VERSION,
          idempotencyKey: `au2-dam-smoke-rollout:${nonce}`,
          toStage: 'shadow',
          reason: 'Tenant-isolated AU2 DAM shadow canary.',
          executionRole: 'fixture',
        })
        if (rollout.decision.decision !== 'applied') {
          throw new Error('AU2 DAM smoke shadow rollout decision was not applied.')
        }

        const ledger = new PreparedWorkLedgerService(db)
        const envelope = await ledger.ensure({
          tenantId,
          objectRefId: versionObjectRefId,
          lane: 'prepared.atomic_unit',
          requirementKey: 'atomic_units',
          requirementProfileKey: 'base',
          requirementVariant: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
          configVersion: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
          modelVersion: 'none',
          sourceHash: versionHash,
          jobVersion: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
          idempotencyKey: `au2-dam-smoke-job:${nonce}`,
          priorityClass: 'p4',
          maxAttempts: 1,
          metrics: {
            fixture: SMOKE_SCHEMA,
            atomic_unit_dam_request: {
              ...requestIdentity,
              request_fingerprint: requestFingerprint,
            },
          },
        })
        const execution = new PreparedLaneExecutionService(db)
        const runnable = await execution.discoverRunnable({ tenantIds: [tenantId], limit: 10 })
        if (!runnable.some((item) => item.id === envelope.id)) {
          throw new Error(
            'AU2 DAM smoke job was not discoverable through the canonical dispatcher.'
          )
        }
        const claimed = await ledger.claim({
          tenantId,
          preparedJobId: envelope.id,
          workerId,
          leaseSeconds: 60,
        })
        if (!claimed.claimed || !claimed.envelope) {
          throw new Error(`AU2 DAM smoke job was not claimed: ${claimed.reason}`)
        }
        const result = await execution.executeClaimed({
          tenantId,
          preparedJobId: envelope.id,
          workerId,
          leaseGeneration: claimed.envelope.leaseGeneration,
        })
        if (!result.completed || result.lane !== 'prepared.atomic_unit') {
          throw new Error('AU2 DAM smoke dispatcher did not complete the atomic shadow lane.')
        }

        const [job, candidateCount, unitCount, pageRefCount] = await Promise.all([
          db
            .selectFrom('prepared_job')
            .select(['status', 'attempt', 'metrics_json'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', envelope.id)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('atomic_unit_candidate')
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .where('tenant_id', '=', tenantId)
            .executeTakeFirstOrThrow(),
          readKnowledge('unit').select(db)
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .where('tenant_id', '=', tenantId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('object_ref')
            .select(({ fn }) => fn.countAll<string>().as('count'))
            .where('tenant_id', '=', tenantId)
            .where('object_type', '=', 'prepared_document_page')
            .where('object_id', '=', visualPageId)
            .executeTakeFirstOrThrow(),
        ])
        const metrics = job.metrics_json
        const limitations = Array.isArray(metrics.limitations) ? metrics.limitations : []
        const passed =
          job.status === 'completed' &&
          job.attempt === 1 &&
          metrics.schema === PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA &&
          metrics.profile === PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT &&
          numeric(metrics.unit_count) > 0 &&
          numeric(metrics.candidate_count) === 0 &&
          limitations.includes('CANDIDATE_0_visual_evidence_required') &&
          numeric(candidateCount.count) === 0 &&
          numeric(unitCount.count) === 0 &&
          numeric(pageRefCount.count) === 0
        if (!passed) {
          throw new Error(
            `AU2 DAM smoke invariants did not pass: ${JSON.stringify({
              status: job.status,
              attempts: job.attempt,
              metrics,
              candidate_count: numeric(candidateCount.count),
              unit_count: numeric(unitCount.count),
              page_ref_count: numeric(pageRefCount.count),
            })}`
          )
        }

        return {
          schema: SMOKE_SCHEMA,
          passed: true,
          lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
          rollout_stage: rollout.decision.to_stage,
          job_status: job.status,
          job_attempts: job.attempt,
          virtual_unit_count: numeric(metrics.unit_count),
          candidate_count: numeric(candidateCount.count),
          canonical_unit_count: numeric(unitCount.count),
          visual_page_row_count: 1,
          physical_visual_page_ref_count: numeric(pageRefCount.count),
          visual_abstention: true,
          model_calls: 0,
          provider_calls: 0,
          consumer_reads_enabled: false,
        }
      }
    )
  } finally {
    await closeDatabase().catch(() => undefined)
    await adminPool
      .query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
      .catch(() => undefined)
    const residual = await adminPool
      .query<{
        tenant_count: string
        asset_count: string
        job_count: string
        candidate_count: string
        unit_count: string
      }>(
        `
          SELECT
            (SELECT count(*)::text FROM public.tenant WHERE id = $1) AS tenant_count,
            (SELECT count(*)::text FROM public.assets WHERE tenant_id = $1) AS asset_count,
            (SELECT count(*)::text FROM public.prepared_job WHERE tenant_id = $1) AS job_count,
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

  if (!output) throw new Error('AU2 DAM smoke completed without an output.')
  if (!cleanupVerified) throw new Error('AU2 DAM smoke tenant cleanup could not be verified.')
  output.cleanup_verified = true
  process.stdout.write(`${JSON.stringify(output)}\n`)
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
