import { createHash } from 'crypto'
import { Kysely, sql, type Selectable } from 'kysely'
import type { Database, ObjectRefTable } from '../../config/database'
import { findObjectRefId, insertObjectRefIfMissing, upsertObjectRef } from '../../db/repositories/objectRef'
import { PreparedMetadataDeterministicService } from './PreparedMetadataDeterministicService'
import { PreparedMetadataRecipeService } from './PreparedMetadataRecipeService'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import {
  preparedSourceArrivedAfter,
  preparedMailKnowledgeSource,
  preparedWorkEffectiveRank,
  preparedDeterministicMetadataSource,
} from '../prepared-work/PreparedWorkAdmissionService'
import { PreparedObjectRequirementService } from '../prepared-work/PreparedObjectRequirementService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../prepared-work/PreparationLaneRegistry'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { MemoryFirewallService } from '../memory/MemoryFirewallService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from '../semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import type {
  EnqueueObjectEnrichmentInput,
  CreateObjectRefIfMissingResult,
  ObjectEnrichmentCoverageByType,
  ObjectEnrichmentCoverageSummary,
  ObjectEnrichmentJobGroup,
  ObjectEnrichmentJobSummary,
  ObjectLayerHealthSummary,
  RegisterObjectRefInput,
} from './types'
import type { EnqueuePreparedObjectRecipeResult } from './PreparedMetadataRecipeService'

export const EXPECTED_PREPARED_OBJECT_SKIP_REASONS = new Set([
  'PREPARED_OBJECTS_AGENTIC_ENABLED=false',
  'PREPARED_OBJECTS_LIGHT_LLM_ENABLED=false',
  'agentic_not_implemented_v1',
  'light_llm_not_implemented_v1',
])

export function isExpectedPreparedObjectSkipReason(reason: string | null | undefined): boolean {
  return Boolean(reason && EXPECTED_PREPARED_OBJECT_SKIP_REASONS.has(reason))
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson)
  }

  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortJson((value as Record<string, unknown>)[key])
        return acc
      }, {})
  }

  return value
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? {})}::jsonb`
}

function contactSourceAiVisibilityForRef(refAlias = 'ref') {
  const objectType = sql.ref(`${refAlias}.object_type`)
  const tenantId = sql.ref(`${refAlias}.tenant_id`)
  const objectId = sql.ref(`${refAlias}.object_id`)
  return sql<boolean>`(
    ${objectType} <> 'contact'
    OR EXISTS (
      SELECT 1
      FROM public.contact AS contact_source
      WHERE contact_source.tenant_id = ${tenantId}
        AND contact_source.id = ${objectId}
        AND contact_source.deleted_at IS NULL
        AND ${connectorContactAiVisibilityPredicate({
          tenantIdColumn: 'contact_source.tenant_id',
          contactIdColumn: 'contact_source.id',
        })}
    )
  )`
}

export interface ObjectEnrichmentExecutionContext {
  tenant_id: string
  object_ref_id: string
  input_hash: string
  object_type: string
  object_id: string
  prepared_job_id: string | null
}

export interface ObjectEnrichmentExecutionOptions {
  workerId?: string
  preparedJobId?: string | null
  leaseGeneration?: number | null
}

// Control-plane reactivation is independent of executor claim concurrency. Reuse the existing
// service bound so one tick can reopen the measured 36-job cohort before any scan clears its gap.
export const PREPARED_METADATA_POLICY_RECOVERY_BATCH_SIZE = 100

export const OBJECT_ENRICH_SOURCE_CUTOFF_DENIED = 'DEMO_OBJECT_ENRICH_SOURCE_CUTOFF_DENIED' as const

/**
 * Demo's arrival fence for object enrichment, over the aliases `job`/`ref` every query here uses.
 *
 * Same comparison as the other prepared lanes (`PreparedLaneExecutionService`,
 * `PreparedWorkLedgerService.recoverExpired`): the source must have arrived STRICTLY after the
 * cutoff, and a source whose arrival is unknown is fenced. Arrival is the source's own:
 *
 *  - a mail arrives when it was received (sent, for the workspace's own mail) -- not when its
 *    object_ref was registered, which also happens for old mail that is merely seen again, and not
 *    `ingested_at`, which a later sync rewrites;
 *  - every other object arrives when its object_ref was created, as in the other lanes.
 *
 * Saved mail-knowledge history also admits its exact deterministic metadata prerequisite.
 * LLM metadata, unrelated recipes and all non-mail work retain the source cutoff.
 */
export function objectEnrichSourceArrivedAfter(sourceCutoffAt: Date) {
  return sql<boolean>`(${preparedSourceArrivedAfter(sourceCutoffAt)} OR EXISTS (
    SELECT 1 FROM public.prepared_job AS mail_metadata_work
    JOIN public.object_enrichment_recipe AS mail_metadata_recipe
      ON mail_metadata_recipe.id = job.recipe_id
    JOIN public.prepared_object_requirement AS mail_metadata_requirement
      ON mail_metadata_requirement.id = mail_metadata_work.requirement_id
      AND mail_metadata_requirement.tenant_id = mail_metadata_work.tenant_id
      AND mail_metadata_requirement.object_ref_id = mail_metadata_work.object_ref_id
    WHERE mail_metadata_work.id = job.prepared_job_id
      AND mail_metadata_work.tenant_id = job.tenant_id AND job.tenant_id = ref.tenant_id
      AND mail_metadata_work.object_ref_id = ref.id
      AND mail_metadata_work.source_job_table = 'object_enrichment_job'
      AND mail_metadata_work.source_job_id = job.id::text
      AND mail_metadata_work.lane = 'prepared.object_enrich'
      AND mail_metadata_work.lane_registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
      AND mail_metadata_work.source_hash = ref.source_hash AND job.input_hash = ref.source_hash
      AND mail_metadata_recipe.recipe_key = 'deterministic.object_ref_v1'
      AND mail_metadata_recipe.prompt_layer = 'deterministic'
      AND mail_metadata_recipe.model_profile_key IS NULL AND mail_metadata_recipe.is_active = TRUE
      AND mail_metadata_work.job_version = mail_metadata_recipe.recipe_key || '@' || mail_metadata_recipe.version::text
      AND mail_metadata_requirement.requirement_key = 'metadata'
      AND mail_metadata_requirement.profile_key = 'base'
      AND mail_metadata_requirement.lane_id = 'prepared.object_enrich'
      AND mail_metadata_requirement.lane_variant = mail_metadata_work.job_version
      AND mail_metadata_requirement.source_hash = ref.source_hash
      AND ${preparedMailKnowledgeSource('ref')}
  ))`
}

export class PreparedObjectMetadataService {
  constructor(
    private db: Kysely<Database>,
    private recipeService = new PreparedMetadataRecipeService(db),
    private deterministicService = new PreparedMetadataDeterministicService(db),
    private preparedWorkLedger = new PreparedWorkLedgerService(db),
    private preparedRequirements = new PreparedObjectRequirementService(db)
  ) {}

  async registerObjectRef(input: RegisterObjectRefInput): Promise<Selectable<ObjectRefTable>> {
    if (input.objectType === 'email_message' && input.sourceKind === 'provider_synced') {
      // Gate judgments are derivatives, not a new native-mail source generation.
      const source = await new KyselyEmailMessageSemanticSourceRepository(this.db)
        .readRegistrationSource({ tenantId: input.tenantId, sourceObjectId: input.objectId })
      if (!source || source.deletedAt) throw new Error('EMAIL_SOURCE_UNAVAILABLE')
      if (input.noAiUsage !== undefined && input.noAiUsage !== source.noAiUsage) {
        throw new Error('EMAIL_SOURCE_POLICY_MISMATCH')
      }
      const registered = await new KyselyEmailSemanticSourceRegistrationRepository(this.db, {
        laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
      }).upsertExact(source)
      if (registered.sourceHash !== source.sourceHash) throw new Error('EMAIL_SOURCE_STALE_OBSERVATION')
      return this.db.updateTable('object_ref').set({ active_hat_id: input.activeHatId ?? null })
        .where('tenant_id', '=', input.tenantId).where('id', '=', registered.id)
        .returningAll().executeTakeFirstOrThrow()
    }
    const sourceHash = hashPayload(input.sourcePayload)
    const previous = await this.db
      .selectFrom('object_ref')
      .select(['id', 'source_hash', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('object_id', '=', input.objectId)
      .executeTakeFirst()
    const effectiveNoAiUsage = input.noAiUsage ?? previous?.no_ai_usage ?? false

    await upsertObjectRef(this.db, input, sourceHash, effectiveNoAiUsage)

    const row = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('object_id', '=', input.objectId)
      .executeTakeFirstOrThrow()

    const sourceChanged = Boolean(previous && previous.source_hash !== sourceHash)
    const policyChanged = Boolean(previous && previous.no_ai_usage !== effectiveNoAiUsage)
    if (sourceChanged || policyChanged) {
      await this.preparedRequirements.invalidateCurrentForObject({
        tenantId: input.tenantId,
        objectRefId: row.id,
        reason: policyChanged ? 'policy_changed' : 'source_hash_changed',
        noAiUsage: effectiveNoAiUsage,
      })
    }
    if (sourceChanged) {
      await this.db
        .updateTable('prepared_object_metadata')
        .set({ processing_status: 'stale', updated_at: new Date() } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', row.id)
        .where('source_hash', '!=', sourceHash)
        .execute()
      await this.db
        .updateTable('prepared_object_projection')
        .set({ status: 'stale', updated_at: new Date() } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', row.id)
        .where('source_hash', '!=', sourceHash)
        .execute()
    }

    if (effectiveNoAiUsage) {
      await this.db
        .updateTable('prepared_object_metadata')
        .set({ processing_status: 'blocked_by_policy', updated_at: new Date() } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', row.id)
        .execute()
    }

    return row as Selectable<ObjectRefTable>
  }

  async createObjectRefIfMissing(
    input: RegisterObjectRefInput
  ): Promise<CreateObjectRefIfMissingResult> {
    if (input.objectType === 'email_message' && input.sourceKind === 'provider_synced') {
      const existing = await findObjectRefId(this.db, input.tenantId, input.objectType, input.objectId)
      if (existing) return { objectRefId: existing.id, created: false }
    }
    const nativeIdentity = input.objectType === 'email_message' && input.sourceKind === 'provider_synced'
      ? await new KyselyEmailMessageSemanticSourceRepository(this.db).readCurrentIdentity({
          tenantId: input.tenantId, sourceObjectId: input.objectId,
        })
      : undefined
    if (input.objectType === 'email_message' && input.sourceKind === 'provider_synced' && !nativeIdentity) {
      throw new Error('EMAIL_SOURCE_UNAVAILABLE')
    }
    const sourceHash = nativeIdentity?.sourceHash ?? hashPayload(input.sourcePayload)

    const inserted = await insertObjectRefIfMissing(this.db, input, sourceHash)

    if (inserted?.id) {
      return { objectRefId: inserted.id, created: true }
    }

    const existing = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('object_id', '=', input.objectId)
      .executeTakeFirstOrThrow()

    return { objectRefId: existing.id, created: false }
  }

  async enqueueObjectEnrichment(input: EnqueueObjectEnrichmentInput): Promise<string | null> {
    const result = await this.enqueueObjectEnrichmentDetailed(input)
    return result.jobId
  }

  async enqueueObjectEnrichmentDetailed(
    input: EnqueueObjectEnrichmentInput
  ): Promise<EnqueuePreparedObjectRecipeResult> {
    const objectRef = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('id', '=', input.objectRefId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    if (!objectRef || objectRef.no_ai_usage) {
      return {
        jobId: null,
        inputHash: null,
        disabledSkipReason: null,
        created: false,
        existingStatus: null,
        preparedJobId: null,
      }
    }

    const result = await this.recipeService.enqueueRecipeJob({
      tenantId: input.tenantId,
      objectRef: objectRef as Selectable<ObjectRefTable>,
      recipeKey: input.recipeKey,
      jobKind: input.jobKind,
      priority: input.priority,
      runAfter: input.runAfter,
      fullEnrichmentEligible: input.fullEnrichmentEligible,
      forceRefresh: input.forceRefresh,
      refreshKey: input.refreshKey,
      traceId: input.traceId,
      parentBrokerRunId: input.parentBrokerRunId,
    })

    if (result.jobId && result.disabledSkipReason) {
      await this.deterministicService.upsertSkippedFullEnrichmentMetadata(
        {
          ...objectRef,
          object_ref_id: objectRef.id,
        },
        'feature_flag_disabled'
      )
    }

    return result
  }

  async discoverPendingJobs(
    limit: number,
    options: {
      tenantIds?: readonly string[] | null
      /** Demo's source arrival boundary; omitted in App/Dev. See `objectEnrichSourceArrivedAfter`. */
      sourceCutoffAt?: Date
    } = {}
  ) {
    const tenantIds = options.tenantIds ?? null
    const now = new Date()
    await this.reconcilePolicyBlockedJobs(tenantIds)
    await this.recoverExpiredPreparedJobs(
      Math.max(1, Math.min(limit, 100)),
      tenantIds,
      options.sourceCutoffAt
    )

    let query = this.db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .innerJoin('prepared_job as work', 'work.id', 'job.prepared_job_id')
      .leftJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .leftJoinLateral(preparedDeterministicMetadataSource('work', now).as('source_order'), (join) =>
        join.onRef('source_order.metadata_id', '=', 'job.id'))
      .select([
        'job.id',
        'job.tenant_id',
        'job.workspace_id',
        'job.object_ref_id',
        'job.prepared_job_id',
        'job.input_hash',
        'ref.object_type',
        'ref.object_id',
        'work.id as prepared_work_id',
        'work.envelope_version as prepared_work_envelope_version',
        'work.object_ref_id as prepared_work_object_ref_id',
        'work.parent_broker_run_id as prepared_work_parent_broker_run_id',
        'work.source_job_table as prepared_work_source_job_table',
        'work.source_job_id as prepared_work_source_job_id',
        'work.lane as prepared_work_lane',
        'work.lane_registry_version as prepared_work_lane_registry_version',
        'work.lane_registry_hash as prepared_work_lane_registry_hash',
        'work.lane_definition_version as prepared_work_lane_definition_version',
        'work.requirement_id as prepared_work_requirement_id',
        'work.source_hash as prepared_work_source_hash',
        'work.source_version as prepared_work_source_version',
        'work.processing_revision as prepared_work_processing_revision',
        'work.admission_policy_revision as prepared_work_admission_policy_revision',
        'work.admission_policy_hash as prepared_work_admission_policy_hash',
        'work.job_version as prepared_work_job_version',
        'work.idempotency_key as prepared_work_idempotency_key',
        'work.priority_class as prepared_work_priority_class',
        'work.attempt as prepared_work_attempt',
        'work.max_attempts as prepared_work_max_attempts',
        'work.lease_generation as prepared_work_lease_generation',
        'work.trace_id as prepared_work_trace_id',
        'recipe.recipe_key',
        'recipe.prompt_layer',
      ])
      .where('job.status', '=', 'pending')
      .where('job.run_after', '<=', now)
      .where('ref.deleted_at', 'is', null)
      .where('ref.no_ai_usage', '=', false)
      .where('work.status', 'in', ['pending', 'retry_scheduled'])
      .where('work.run_after', '<=', now)
      // A job whose source arrived before the cutoff is not runnable on Demo: it is not listed,
      // so it is never claimed, never failed and never counted as an error.
      .$if(Boolean(options.sourceCutoffAt), (fenced) =>
        fenced.where(objectEnrichSourceArrivedAfter(options.sourceCutoffAt!))
      )
      .orderBy(preparedWorkEffectiveRank(now, 'work'), 'asc')
      .orderBy(sql`source_order.source_arrival desc nulls last`)
      .orderBy('work.run_after', 'asc')
      .orderBy('work.created_at', 'asc')
      .orderBy('work.id', 'asc')
      .limit(limit)

    if (tenantIds && tenantIds.length > 0) {
      query = query.where('job.tenant_id', 'in', [...tenantIds])
    }

    return query.execute()
  }

  /** Reopen only metadata work cancelled by the completed semantic policy refresh, never history. */
  async recoverPolicyInvalidatedJobs(input: {
    tenantIds: readonly string[] | null
    limit: number
    sourceCutoffAt: Date
  }): Promise<{ recovered: number; hasMore: boolean }> {
    // Demo requires a finite intersection of its Prepared Work and backfill tenant gates.
    if (!input.tenantIds?.length) return { recovered: 0, hasMore: false }
    const tenantIds = [...new Set(input.tenantIds)]
    const limit = Math.max(1, Math.min(input.limit, PREPARED_METADATA_POLICY_RECOVERY_BATCH_SIZE))
    const now = new Date()
    const recover = async (trx: Kysely<Database>) => {
      const query = trx
        .selectFrom('object_enrichment_job as job')
        .innerJoin('prepared_job as work', (join) =>
          join
            .onRef('work.id', '=', 'job.prepared_job_id')
            .onRef('work.tenant_id', '=', 'job.tenant_id')
        )
        .innerJoin('prepared_object_requirement as requirement', (join) =>
          join
            .onRef('requirement.id', '=', 'work.requirement_id')
            .onRef('requirement.tenant_id', '=', 'work.tenant_id')
        )
        .innerJoin('object_ref as ref', (join) =>
          join
            .onRef('ref.id', '=', 'job.object_ref_id')
            .onRef('ref.tenant_id', '=', 'job.tenant_id')
        )
        .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
        .innerJoin('semantic_source_admission_checkpoint as checkpoint', (join) =>
          join
            .onRef('checkpoint.tenant_id', '=', 'ref.tenant_id')
            .onRef('checkpoint.source_family', '=', 'ref.object_type')
        )
        .select([
          'work.id',
          'work.tenant_id',
          'work.object_ref_id',
          'work.parent_broker_run_id',
          'work.source_job_table',
          'work.source_job_id',
          'work.source_hash',
          'work.source_version',
          'work.processing_revision',
          'work.job_version',
          'work.idempotency_key',
          'work.priority_class',
          'work.max_attempts',
          'work.run_after',
          'work.trace_id',
          'work.requirement_id',
          'job.id as metadata_job_id',
          'recipe.model_profile_key',
          'checkpoint.admission_policy_revision',
          'checkpoint.admission_policy_hash',
          preparedWorkEffectiveRank(now, 'work').as('reprocess_rank'),
          sql<string>`work.run_after::text`.as('cursor_run_after'),
          sql<string>`work.created_at::text`.as('cursor_created_at'),
        ])
        .where('job.tenant_id', 'in', tenantIds)
        .where('job.status', 'in', ['pending', 'running'])
        .where((eb) => eb.or([eb('job.status', '=', 'pending'), eb('job.lease_until', '<=', now)]))
        .where('job.run_after', '<=', now)
        .where('work.status', '=', 'cancelled')
        .where('work.lane', '=', 'prepared.object_enrich')
        .where('work.run_after', '<=', now)
        .where('work.lane_registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
        .where('work.source_job_table', '=', 'object_enrichment_job')
        .whereRef('work.source_job_id', '=', sql<string>`job.id::text`)
        .where(
          sql<boolean>`work.error_json->>'code' = 'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED'`
        )
        .where('requirement.is_current', '=', false)
        .where('requirement.state', '=', 'stale')
        .where('requirement.blocker_code', '=', 'SOURCE_POLICY_REPROCESS_REQUIRED')
        .where('requirement.requirement_key', '=', 'metadata')
        .where('requirement.profile_key', '=', 'base')
        .where('requirement.lane_id', '=', 'prepared.object_enrich')
        .where('requirement.registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
        .whereRef('requirement.object_ref_id', '=', 'ref.id')
        .whereRef('requirement.lane_variant', '=', 'work.job_version')
        .whereRef('requirement.source_hash', '=', 'ref.source_hash')
        .whereRef('work.source_hash', '=', 'ref.source_hash')
        .where('work.source_version', 'is', null)
        .where('work.processing_revision', 'is', null)
        .where('work.admission_policy_revision', 'is', null)
        .where('work.admission_policy_hash', 'is', null)
        .where('requirement.admission_policy_hash', 'is', null)
        .where(sql<boolean>`cardinality(requirement.dependency_keys) = 0`)
        .where('recipe.is_active', '=', true)
        .where(sql<boolean>`work.job_version = recipe.recipe_key || '@' || recipe.version::text`)
        .where('ref.object_type', 'in', ['email_message', 'email_thread', 'email_attachment'])
        .where('ref.deleted_at', 'is', null)
        .where('ref.no_ai_usage', '=', false)
        .where(objectEnrichSourceArrivedAfter(input.sourceCutoffAt))
        .where('checkpoint.scope_kind', '=', 'tenant')
        .where('checkpoint.owner_user_id', 'is', null)
        .where('checkpoint.source_account_id', 'is', null)
        .where('checkpoint.external_container_id', 'is', null)
        .where('checkpoint.control_state', '=', 'active')
        .where('checkpoint.coverage_state', 'in', ['partial', 'scanning'])
        .where('checkpoint.policy_change_kind', 'in', ['profile_change', 'expansion'])
        .where(sql<boolean>`'source_discovery_pending' = ANY(checkpoint.gap_codes)`)
        .where(
          sql<boolean>`NOT EXISTS (
          SELECT 1 FROM public.prepared_object_requirement current_requirement
          WHERE current_requirement.tenant_id = requirement.tenant_id
            AND current_requirement.object_ref_id = requirement.object_ref_id
            AND current_requirement.profile_key = requirement.profile_key
            AND current_requirement.requirement_key = requirement.requirement_key
            AND current_requirement.lane_id = requirement.lane_id
            AND current_requirement.lane_variant = requirement.lane_variant
            AND current_requirement.is_current
        )`
        )
        .orderBy(preparedWorkEffectiveRank(now, 'work'), 'asc')
        .orderBy('work.run_after', 'asc')
        .orderBy('work.created_at', 'asc')
        .orderBy('work.id', 'asc')
        .forUpdate(['job', 'work', 'requirement'])
        .forShare(['ref', 'recipe', 'checkpoint'])
      const ledger = new PreparedWorkLedgerService(trx)
      const admission = createSemanticSourceAdmissionService(trx)
      let recovered = 0
      let hasMore = true
      let cursor: { rank: number; runAfter: string; createdAt: string; id: string } | undefined
      // Page over the exact invalidated job set. Denied rows advance the cursor instead of
      // hiding an admissible tail. The admitted-work budget remains bounded by limit.
      while (hasMore && recovered < limit) {
        const after = cursor
        const rows = await query
          .$if(Boolean(after), (q) =>
            q.where(sql<boolean>`(
          ${preparedWorkEffectiveRank(now, 'work')}, work.run_after, work.created_at, work.id
        ) > (${after?.rank}, ${after?.runAfter}::timestamptz, ${after?.createdAt}::timestamptz, ${after?.id}::uuid)`)
          )
          .limit(limit + 1)
          .execute()
        hasMore = rows.length > limit
        for (const [index, row] of rows.slice(0, limit).entries()) {
          cursor = {
            rank: row.reprocess_rank,
            runAfter: row.cursor_run_after,
            createdAt: row.cursor_created_at,
            id: row.id,
          }
          if (!row.object_ref_id) continue
          const current = await admission.read({
            tenantId: row.tenant_id,
            objectRefId: row.object_ref_id,
          })
          if (
            !current?.admitted ||
            current.object.sourceHash !== row.source_hash ||
            current.policyRevision !== row.admission_policy_revision ||
            current.policyHash !== row.admission_policy_hash
          )
            continue
          const envelope = await ledger.ensure({
            tenantId: row.tenant_id,
            objectRefId: row.object_ref_id,
            parentBrokerRunId: row.parent_broker_run_id,
            sourceJobTable: row.source_job_table,
            sourceJobId: row.source_job_id,
            lane: 'object.enrich',
            requirementKey: 'metadata',
            requirementProfileKey: 'base',
            requirementVariant: row.job_version,
            requirementDependencyKeys: [],
            configVersion: row.job_version,
            modelVersion: row.model_profile_key ?? 'none',
            sourceHash: row.source_hash,
            jobVersion: row.job_version,
            idempotencyKey: row.idempotency_key,
            priorityClass: row.priority_class,
            maxAttempts: row.max_attempts,
            runAfter: row.run_after,
            traceId: row.trace_id,
            reactivateCancelled: true,
          })
          // The old exact generation must be reused. A different identity is not this recovery.
          if (envelope.id !== row.id || envelope.requirementId !== row.requirement_id) {
            throw new Error('PREPARED_METADATA_POLICY_REPROCESS_IDENTITY_CHANGED')
          }
          // ensure() retains an existing job's requirement_id even if its planner chose another
          // generation. Verify the selected old generation itself was actually reopened.
          const reopened = await trx
            .selectFrom('prepared_job as reopened')
            .innerJoin('prepared_object_requirement as reopened_requirement', (join) =>
              join
                .onRef('reopened_requirement.id', '=', 'reopened.requirement_id')
                .onRef('reopened_requirement.tenant_id', '=', 'reopened.tenant_id')
            )
            .select('reopened.id')
            .where('reopened.tenant_id', '=', row.tenant_id)
            .where('reopened.id', '=', row.id)
            .where('reopened.status', '=', 'pending')
            .where('reopened_requirement.id', '=', row.requirement_id!)
            .where('reopened_requirement.is_current', '=', true)
            .where('reopened_requirement.state', '=', 'pending')
            .where('reopened_requirement.policy_status', '=', 'allowed')
            .where('reopened_requirement.source_hash', '=', row.source_hash)
            .executeTakeFirst()
          if (!reopened)
            throw new Error('PREPARED_METADATA_POLICY_REPROCESS_GENERATION_NOT_REOPENED')
          await trx
            .updateTable('object_enrichment_job')
            .set({ status: 'pending', lease_owner: null, lease_until: null, updated_at: now })
            .where('tenant_id', '=', row.tenant_id)
            .where('id', '=', row.metadata_job_id)
            .execute()
          recovered += 1
          if (recovered === limit) {
            hasMore ||= index + 1 < rows.length
            break
          }
        }
      }
      return { recovered, hasMore }
    }
    return this.db.isTransaction ? recover(this.db) : this.db.transaction().execute(recover)
  }

  async claimJob(params: {
    jobId: string
    workerId: string
    leaseSeconds: number
    /** Demo's source arrival boundary; a job behind it is refused before any claim is written. */
    sourceCutoffAt?: Date
  }): Promise<{
    claimed: boolean
    reason?: string
    lease_until?: Date
    prepared_job_id?: string
    lease_generation?: number
  }> {
    if (
      params.sourceCutoffAt &&
      !(await this.sourceArrivedAfterCutoff(params.jobId, params.sourceCutoffAt))
    ) {
      return { claimed: false }
    }
    const job = await this.db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .leftJoin('prepared_job as work', 'work.id', 'job.prepared_job_id')
      .select([
        'job.id',
        'job.tenant_id',
        'job.prepared_job_id',
        'job.status',
        'job.run_after',
        'ref.no_ai_usage',
        'ref.source_hash',
        contactSourceAiVisibilityForRef().as('connector_source_ai_visible'),
        'work.source_hash as prepared_source_hash',
      ])
      .where('job.id', '=', params.jobId)
      .executeTakeFirst()

    if (!job?.prepared_job_id) return { claimed: false }

    if (job.no_ai_usage) {
      await this.recipeService.markJobSkipped(job.id, 'blocked_by_policy:no_ai_usage')
      await this.preparedWorkLedger.skip({
        tenantId: job.tenant_id,
        preparedJobId: job.prepared_job_id,
        reason: 'blocked_by_policy:no_ai_usage',
      })
      return { claimed: false }
    }

    if (!job.connector_source_ai_visible) {
      const reason = 'blocked_by_policy:connector_source_unavailable'
      await this.recipeService.markJobSkipped(job.id, reason)
      await this.preparedWorkLedger.skip({
        tenantId: job.tenant_id,
        preparedJobId: job.prepared_job_id,
        reason,
      })
      return { claimed: false }
    }

    if (!job.prepared_source_hash || job.prepared_source_hash !== job.source_hash) {
      await this.recipeService.markJobSkipped(job.id, 'source_hash_changed')
      await this.preparedWorkLedger.skip({
        tenantId: job.tenant_id,
        preparedJobId: job.prepared_job_id,
        reason: 'source_hash_changed',
      })
      return { claimed: false }
    }

    const preparedClaim = await this.preparedWorkLedger.claim({
      tenantId: job.tenant_id,
      preparedJobId: job.prepared_job_id,
      workerId: params.workerId,
      leaseSeconds: params.leaseSeconds,
      ...(params.sourceCutoffAt ? { sourceCutoffAt: params.sourceCutoffAt } : {}),
    })

    if (!preparedClaim.claimed || !preparedClaim.envelope || !preparedClaim.leaseUntil) {
      return { claimed: false, reason: preparedClaim.reason }
    }

    const sourceClaim = await this.db
      .updateTable('object_enrichment_job')
      .set({
        status: 'running',
        lease_owner: params.workerId,
        lease_until: preparedClaim.leaseUntil,
        attempt: sql`attempt + 1`,
        started_at: new Date(),
        updated_at: new Date(),
      } as any)
      .where('id', '=', params.jobId)
      .where('tenant_id', '=', job.tenant_id)
      .where('status', '=', 'pending')
      .where('run_after', '<=', new Date())
      .returning('id')
      .executeTakeFirst()

    if (!sourceClaim?.id) {
      const currentSource = await this.db
        .selectFrom('object_enrichment_job')
        .select(['status'])
        .where('id', '=', params.jobId)
        .where('tenant_id', '=', job.tenant_id)
        .executeTakeFirst()

      if (currentSource?.status === 'completed') {
        await this.preparedWorkLedger.complete({
          tenantId: job.tenant_id,
          preparedJobId: job.prepared_job_id,
          workerId: params.workerId,
          leaseGeneration: preparedClaim.envelope.leaseGeneration,
          metrics: { source_status_reconciled: 'completed' },
        })
      } else {
        await this.preparedWorkLedger.releaseUnstartedClaim({
          tenantId: job.tenant_id,
          preparedJobId: job.prepared_job_id,
          workerId: params.workerId,
          leaseGeneration: preparedClaim.envelope.leaseGeneration,
          reason: 'object_enrichment_job_not_claimable',
          runAfter: new Date(Date.now() + 5_000),
        })
      }
      return { claimed: false }
    }

    return {
      claimed: true,
      lease_until: preparedClaim.leaseUntil,
      prepared_job_id: job.prepared_job_id,
      lease_generation: preparedClaim.envelope.leaseGeneration,
    }
  }

  private async reconcilePolicyBlockedJobs(tenantIds: readonly string[] | null): Promise<void> {
    const tenantPredicate =
      tenantIds && tenantIds.length > 0
        ? sql`AND job.tenant_id IN (${sql.join(
            tenantIds.map((tenantId) => sql`${tenantId}::uuid`)
          )})`
        : sql``
    const blocked = await sql<{ id: string; tenant_id: string; prepared_job_id: string | null }>`
      UPDATE public.object_enrichment_job AS job
      SET
        status = 'skipped',
        skip_reason = 'blocked_by_policy:no_ai_usage',
        lease_owner = NULL,
        lease_until = NULL,
        completed_at = NOW(),
        output_summary = jsonb_build_object(
          'skipped', true,
          'reason', 'blocked_by_policy:no_ai_usage'
        ),
        updated_at = NOW()
      FROM public.object_ref AS ref
      WHERE job.object_ref_id = ref.id
        AND job.status = 'pending'
        AND ref.no_ai_usage = TRUE
        ${tenantPredicate}
      RETURNING job.id::text, job.tenant_id::text, job.prepared_job_id::text
    `.execute(this.db)

    for (const row of blocked.rows) {
      if (!row.prepared_job_id) continue
      await this.preparedWorkLedger.skip({
        tenantId: row.tenant_id,
        preparedJobId: row.prepared_job_id,
        reason: 'blocked_by_policy:no_ai_usage',
      })
    }
  }

  private async recoverExpiredPreparedJobs(
    limit: number,
    tenantIds: readonly string[] | null,
    sourceCutoffAt?: Date
  ): Promise<void> {
    const scopedTenantIds = tenantIds && tenantIds.length > 0 ? [...tenantIds] : [null]
    const recovered = (
      await Promise.all(
        scopedTenantIds.map((tenantId) =>
          this.preparedWorkLedger.recoverExpired({
            tenantId,
            limit,
            // This recovery is not limited to one lane, so on Demo it must carry the same source
            // boundary `prepared.advance` passes -- otherwise it would revive expired leases of
            // fenced work on every enrichment tick.
            ...(sourceCutoffAt ? { sourceCutoffAt } : {}),
          })
        )
      )
    ).flat()
    for (const recoveredJob of recovered) {
      const retry = recoveredJob.status === 'retry_scheduled'
      await this.db
        .updateTable('object_enrichment_job')
        .set({
          status: retry ? 'pending' : 'failed',
          lease_owner: null,
          lease_until: null,
          run_after: new Date(),
          completed_at: retry ? null : new Date(),
          error: jsonb({
            code: 'PREPARED_WORK_LEASE_EXPIRED',
            message: 'Prepared work lease expired before terminal completion.',
          }),
          updated_at: new Date(),
        } as any)
        .where('prepared_job_id', '=', recoveredJob.id)
        .where('status', '=', 'running')
        .execute()
    }
  }

  /** Whether the job's source arrived strictly after the cutoff; an unknown source is fenced. */
  async sourceArrivedAfterCutoff(jobId: string, sourceCutoffAt: Date): Promise<boolean> {
    const row = await this.db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_ref as ref', (join) =>
        join.onRef('ref.id', '=', 'job.object_ref_id').onRef('ref.tenant_id', '=', 'job.tenant_id')
      )
      .select('job.id')
      .where('job.id', '=', jobId)
      .where(objectEnrichSourceArrivedAfter(sourceCutoffAt))
      .executeTakeFirst()
    return Boolean(row?.id)
  }

  /**
   * Gives back a claim on a job whose source is behind the Demo cutoff. Nothing is recorded as
   * failed: both ledgers return to waiting and the attempts the claim counted are refunded.
   */
  async releaseFencedClaim(params: {
    jobId: string
    workerId: string
    preparedJobId: string | null
    leaseGeneration: number | null
  }): Promise<void> {
    const released = await this.db
      .updateTable('object_enrichment_job')
      .set({
        status: 'pending',
        lease_owner: null,
        lease_until: null,
        attempt: sql`GREATEST(attempt - 1, 0)`,
        started_at: null,
        updated_at: new Date(),
      } as any)
      .where('id', '=', params.jobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', params.workerId)
      .returning(['tenant_id'])
      .executeTakeFirst()
    if (!released || !params.preparedJobId || params.leaseGeneration === null) return
    await this.preparedWorkLedger.releaseUnstartedClaim({
      tenantId: released.tenant_id,
      preparedJobId: params.preparedJobId,
      workerId: params.workerId,
      leaseGeneration: params.leaseGeneration,
      reason: OBJECT_ENRICH_SOURCE_CUTOFF_DENIED,
    })
  }

  async getExecutionContext(jobId: string): Promise<ObjectEnrichmentExecutionContext | null> {
    const row = await this.db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .select([
        'job.tenant_id',
        'job.object_ref_id',
        'job.input_hash',
        'job.prepared_job_id',
        'ref.object_type',
        'ref.object_id',
      ])
      .where('job.id', '=', jobId)
      .executeTakeFirst()

    return row ?? null
  }

  async extendJobLease(params: {
    jobId: string
    workerId: string
    preparedJobId: string
    leaseGeneration: number
    leaseSeconds: number
  }): Promise<Date | null> {
    const now = new Date()
    const leaseUntil = new Date(now.getTime() + params.leaseSeconds * 1000)
    const sourceLease = await this.db
      .updateTable('object_enrichment_job')
      .set({ lease_until: leaseUntil, updated_at: now } as any)
      .where('id', '=', params.jobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', params.workerId)
      .returning(['tenant_id'])
      .executeTakeFirst()

    if (!sourceLease?.tenant_id) return null

    const preparedLease = await this.preparedWorkLedger.extendLease({
      tenantId: sourceLease.tenant_id,
      preparedJobId: params.preparedJobId,
      workerId: params.workerId,
      leaseGeneration: params.leaseGeneration,
      leaseSeconds: params.leaseSeconds,
      now,
    })

    return preparedLease
  }

  async skipJob(jobId: string, reason: string): Promise<void> {
    const job = await this.db
      .selectFrom('object_enrichment_job')
      .select(['id', 'tenant_id', 'prepared_job_id'])
      .where('id', '=', jobId)
      .executeTakeFirst()

    if (!job) return

    await this.recipeService.markJobSkipped(job.id, reason)
    if (job.prepared_job_id) {
      await this.preparedWorkLedger.skip({
        tenantId: job.tenant_id,
        preparedJobId: job.prepared_job_id,
        reason,
      })
    }
  }

  async executeJob(
    jobId: string,
    options: ObjectEnrichmentExecutionOptions = {}
  ): Promise<ObjectEnrichmentJobSummary> {
    const job = await this.db
      .selectFrom('object_enrichment_job as job')
      .innerJoin('object_ref as ref', 'ref.id', 'job.object_ref_id')
      .leftJoin('prepared_job as work', 'work.id', 'job.prepared_job_id')
      .leftJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .select([
        'job.id',
        'job.tenant_id',
        'job.workspace_id',
        'job.object_ref_id',
        'job.prepared_job_id',
        'job.input_hash',
        'job.attempt',
        'job.output_summary',
        'ref.object_type',
        'ref.object_id',
        'ref.source_hash',
        'ref.source_kind',
        'ref.no_ai_usage',
        contactSourceAiVisibilityForRef().as('connector_source_ai_visible'),
        'work.source_hash as prepared_source_hash',
        'recipe.recipe_key',
        'recipe.prompt_layer',
        'recipe.feature_flag',
      ])
      .where('job.id', '=', jobId)
      .executeTakeFirstOrThrow()

    const base = {
      id: job.id,
      tenant_id: job.tenant_id,
      workspace_id: job.workspace_id,
      object_ref_id: job.object_ref_id,
      object_type: job.object_type,
      object_id: job.object_id,
      recipe_key: job.recipe_key ?? null,
      prompt_layer: job.prompt_layer ?? null,
      input_hash: job.input_hash,
    }

    const preparedJobId = options.preparedJobId ?? job.prepared_job_id
    const completePreparedWork = async (): Promise<boolean> => {
      if (!preparedJobId) return true
      if (
        options.workerId &&
        options.leaseGeneration !== undefined &&
        options.leaseGeneration !== null
      ) {
        return this.preparedWorkLedger.complete({
          tenantId: job.tenant_id,
          preparedJobId,
          workerId: options.workerId,
          leaseGeneration: options.leaseGeneration,
          metrics: { object_enrichment_job_id: job.id },
        })
      }
      return this.preparedWorkLedger.completeUnclaimed({
        tenantId: job.tenant_id,
        preparedJobId,
        metrics: { object_enrichment_job_id: job.id },
      })
    }
    const skipPreparedWork = async (reason: string) => {
      if (!preparedJobId) return
      await this.preparedWorkLedger.skip({
        tenantId: job.tenant_id,
        preparedJobId,
        reason,
      })
    }

    if (job.no_ai_usage) {
      await this.db
        .updateTable('object_ref')
        .set({ ai_enrichment_state: 'blocked_by_policy', updated_at: new Date() } as any)
        .where('id', '=', job.object_ref_id)
        .where('tenant_id', '=', job.tenant_id)
        .execute()
      await this.recipeService.markJobSkipped(job.id, 'blocked_by_policy:no_ai_usage')
      await skipPreparedWork('blocked_by_policy:no_ai_usage')
      return { ...base, status: 'skipped', skip_reason: 'blocked_by_policy:no_ai_usage' }
    }

    if (!job.connector_source_ai_visible) {
      const reason = 'blocked_by_policy:connector_source_unavailable'
      await this.recipeService.markJobSkipped(job.id, reason)
      await skipPreparedWork(reason)
      return { ...base, status: 'skipped', skip_reason: reason }
    }

    if (job.prepared_source_hash && job.prepared_source_hash !== job.source_hash) {
      await this.recipeService.markJobSkipped(job.id, 'source_hash_changed')
      await skipPreparedWork('source_hash_changed')
      return { ...base, status: 'skipped', skip_reason: 'source_hash_changed' }
    }

    const routingContext = job.output_summary?.routing_context as
      | { full_enrichment_eligible?: boolean }
      | undefined
      | null
    const jobWithRouting = {
      ...job,
      full_enrichment_eligible: routingContext?.full_enrichment_eligible,
    }

    const disabledSkipReason = this.recipeService.getDisabledSkipReason(job)
    if (disabledSkipReason) {
      await this.deterministicService.upsertSkippedFullEnrichmentMetadata(
        jobWithRouting,
        'feature_flag_disabled'
      )
      await this.recipeService.markJobSkipped(job.id, disabledSkipReason)
      await skipPreparedWork(disabledSkipReason)
      return { ...base, status: 'skipped', skip_reason: disabledSkipReason }
    }

    if (job.prompt_layer === 'light_llm' || job.prompt_layer === 'agentic') {
      await this.deterministicService.upsertSkippedFullEnrichmentMetadata(
        jobWithRouting,
        'implementation_pending'
      )
      await this.recipeService.markJobSkipped(job.id, `${job.prompt_layer}_not_implemented_v1`)
      await skipPreparedWork(`${job.prompt_layer}_not_implemented_v1`)
      return { ...base, status: 'skipped', skip_reason: `${job.prompt_layer}_not_implemented_v1` }
    }

    try {
      await this.deterministicService.upsertDeterministicMetadata(jobWithRouting)
      const preparedWorkCompleted = await completePreparedWork()
      if (!preparedWorkCompleted) {
        return {
          ...base,
          status: 'failed',
          error: 'Prepared work lease was lost before terminal completion.',
        }
      }
      const sourceJobCompleted = await this.recipeService.markJobCompleted({
        jobId: job.id,
        outputSummary: { processing_status: 'partial', enrichment_level: 'deterministic' },
        workerId: options.workerId,
      })
      if (!sourceJobCompleted) {
        return {
          ...base,
          status: 'failed',
          error: 'Object enrichment source job lease was lost before terminal completion.',
        }
      }
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error))
      const retryAt = new Date(Date.now() + 60_000)
      await this.recipeService.markJobFailure({
        jobId: job.id,
        error: normalizedError,
        retryAt,
      })
      if (
        preparedJobId &&
        options.workerId &&
        options.leaseGeneration !== undefined &&
        options.leaseGeneration !== null
      ) {
        await this.preparedWorkLedger.fail({
          tenantId: job.tenant_id,
          preparedJobId,
          workerId: options.workerId,
          leaseGeneration: options.leaseGeneration,
          // A budget refusal is recognised by the ledger and parks the job (finding F38).
          cause: error,
          error: {
            code: 'OBJECT_ENRICH_EXECUTION_FAILED',
            message: normalizedError.message,
          },
          retryAt,
        })
      }
      return { ...base, status: 'failed', error: normalizedError.message }
    }

    return { ...base, status: 'completed' }
  }

  async markJobFailure(params: { jobId: string; error: Error; retryAt?: Date | null }) {
    await this.recipeService.markJobFailure(params)
  }

  async createRelationCandidate(input: {
    tenantId: string
    sourceObjectRefId: string
    relationType: string
    relationLabel: string
    targetObjectRefId?: string | null
    targetObjectType?: string | null
    targetObjectId?: string | null
    confidenceScore?: number
    candidateSource?: 'system_rule' | 'sara_inferred' | 'manual_admin' | 'user_explicit'
    evidence?: Record<string, unknown>
  }): Promise<string> {
    if (input.targetObjectRefId) {
      const evidenceRefs = Array.isArray(input.evidence?.evidence_refs)
        ? input.evidence.evidence_refs.filter((value): value is string => typeof value === 'string')
        : [`object_ref:${input.sourceObjectRefId}`, `object_ref:${input.targetObjectRefId}`]
      const proposed = await new MemoryFirewallService(this.db).proposeIdentityCandidate({
        tenantId: input.tenantId,
        sourceObjectRefId: input.sourceObjectRefId,
        targetObjectRefId: input.targetObjectRefId,
        relationType: input.relationType,
        relationLabel: input.relationLabel,
        resolutionTier:
          input.candidateSource === 'system_rule' ? 'deterministic' : 'contextual_link',
        evidenceRefs,
        confidenceScore: input.confidenceScore,
        deterministicKey:
          input.candidateSource === 'system_rule'
            ? `${input.relationType}:${input.sourceObjectRefId}:${input.targetObjectRefId}`
            : null,
        candidateSource: input.candidateSource,
      })
      if (!proposed.candidate) {
        throw new Error(`POLICY_BLOCKED: ${proposed.decision.reason}`)
      }
      return proposed.candidate.id
    }
    const evidenceRefs = Array.isArray(input.evidence?.evidence_refs)
      ? input.evidence.evidence_refs.filter(
          (value): value is string => typeof value === 'string' && value.startsWith('object_ref:')
        )
      : []
    const proposed = await new MemoryFirewallService(this.db).proposeUnresolvedIdentityCandidate({
      tenantId: input.tenantId,
      sourceObjectRefId: input.sourceObjectRefId,
      targetObjectType: input.targetObjectType ?? null,
      targetObjectId: input.targetObjectId ?? null,
      relationType: input.relationType,
      relationLabel: input.relationLabel,
      resolutionTier: input.candidateSource === 'system_rule' ? 'deterministic' : 'contextual_link',
      evidenceRefs,
      confidenceScore: input.confidenceScore,
      candidateSource: input.candidateSource,
      evidenceMetadata: input.evidence,
    })
    return proposed.candidate.id
  }

  async createMemoryCandidate(input: {
    tenantId: string
    objectRefId: string
    memoryType: string
    memoryText: string
    confidenceScore?: number
    candidateSource?: 'system_rule' | 'sara_inferred' | 'manual_admin' | 'user_explicit'
    evidence?: Record<string, unknown>
  }): Promise<string | null> {
    const evidenceRefs = Array.isArray(input.evidence?.evidence_refs)
      ? input.evidence.evidence_refs.filter((value): value is string => typeof value === 'string')
      : [`object_ref:${input.objectRefId}`]
    const proposed = await new MemoryFirewallService(this.db).proposeMemoryCandidate({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      memoryType: input.memoryType,
      memoryText: input.memoryText,
      confidenceScore: input.confidenceScore,
      candidateSource: input.candidateSource,
      evidenceRefs,
    })
    return proposed.candidate.id
  }

  async getAdminCoverageSummary(tenantId: string): Promise<ObjectEnrichmentCoverageSummary> {
    const result = await sql<ObjectEnrichmentCoverageSummary>`
      SELECT
        COUNT(*)::integer AS total_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'completed')::integer AS completed_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'partial')::integer AS partial_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'pending')::integer AS pending_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'failed')::integer AS failed_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'blocked_by_policy')::integer AS blocked_refs,
        COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'stale')::integer AS stale_refs,
        COALESCE((SELECT COUNT(*) FROM object_enrichment_job job WHERE job.tenant_id = ${tenantId}::uuid AND job.status = 'pending'), 0)::integer AS pending_jobs,
        COALESCE((SELECT COUNT(*) FROM object_enrichment_job job WHERE job.tenant_id = ${tenantId}::uuid AND job.status = 'failed'), 0)::integer AS failed_jobs,
        COALESCE((SELECT COUNT(*) FROM object_enrichment_job job WHERE job.tenant_id = ${tenantId}::uuid AND job.status = 'skipped'), 0)::integer AS skipped_jobs,
        COALESCE((SELECT COUNT(*) FROM prepared_object_metadata meta WHERE meta.tenant_id = ${tenantId}::uuid AND meta.expires_at < NOW()), 0)::integer AS stale_metadata,
        COALESCE((SELECT SUM(job.cost_units) FROM object_enrichment_job job WHERE job.tenant_id = ${tenantId}::uuid), 0)::numeric AS cost_units
      FROM object_ref ref
      WHERE ref.tenant_id = ${tenantId}::uuid
    `.execute(this.db)

    const row = result.rows[0]
    return {
      total_refs: Number(row?.total_refs ?? 0),
      completed_refs: Number(row?.completed_refs ?? 0),
      partial_refs: Number(row?.partial_refs ?? 0),
      pending_refs: Number(row?.pending_refs ?? 0),
      failed_refs: Number(row?.failed_refs ?? 0),
      blocked_refs: Number(row?.blocked_refs ?? 0),
      stale_refs: Number(row?.stale_refs ?? 0),
      pending_jobs: Number(row?.pending_jobs ?? 0),
      failed_jobs: Number(row?.failed_jobs ?? 0),
      skipped_jobs: Number(row?.skipped_jobs ?? 0),
      stale_metadata: Number(row?.stale_metadata ?? 0),
      cost_units: Number(row?.cost_units ?? 0),
    }
  }

  async getAdminCoverageByObjectType(tenantId: string): Promise<ObjectEnrichmentCoverageByType[]> {
    const result = await sql<ObjectEnrichmentCoverageByType>`
      WITH refs AS (
        SELECT
          ref.object_type,
          COUNT(*)::integer AS registered_count,
          COUNT(*) FILTER (WHERE ref.ai_enrichment_state = 'stale')::integer AS stale_ref_count,
          MAX(ref.created_at) AS last_registered_at
        FROM object_ref ref
        WHERE ref.tenant_id = ${tenantId}::uuid
          AND ref.deleted_at IS NULL
        GROUP BY ref.object_type
      ),
      meta AS (
        SELECT
          meta.object_type,
          COUNT(*)::integer AS current_metadata_count,
          COUNT(*) FILTER (WHERE meta.expires_at IS NOT NULL AND meta.expires_at < NOW())::integer AS stale_metadata_count
        FROM prepared_object_metadata meta
        WHERE meta.tenant_id = ${tenantId}::uuid
        GROUP BY meta.object_type
      ),
      jobs AS (
        SELECT
          ref.object_type,
          COUNT(*) FILTER (WHERE job.status = 'pending')::integer AS pending_jobs,
          COUNT(*) FILTER (WHERE job.status = 'skipped')::integer AS skipped_jobs,
          COUNT(*) FILTER (WHERE job.status = 'failed')::integer AS failed_jobs,
          MAX(job.updated_at) AS last_job_at
        FROM object_enrichment_job job
        JOIN object_ref ref ON ref.id = job.object_ref_id
        WHERE job.tenant_id = ${tenantId}::uuid
        GROUP BY ref.object_type
      )
      SELECT
        refs.object_type,
        refs.registered_count,
        COALESCE(meta.current_metadata_count, 0)::integer AS current_metadata_count,
        COALESCE(jobs.pending_jobs, 0)::integer AS pending_jobs,
        COALESCE(jobs.skipped_jobs, 0)::integer AS skipped_jobs,
        COALESCE(jobs.failed_jobs, 0)::integer AS failed_jobs,
        (refs.stale_ref_count + COALESCE(meta.stale_metadata_count, 0))::integer AS stale_count,
        refs.last_registered_at,
        jobs.last_job_at
      FROM refs
      LEFT JOIN meta ON meta.object_type = refs.object_type
      LEFT JOIN jobs ON jobs.object_type = refs.object_type
      ORDER BY refs.object_type ASC
    `.execute(this.db)

    return result.rows.map((row) => ({
      object_type: row.object_type,
      registered_count: Number(row.registered_count ?? 0),
      current_metadata_count: Number(row.current_metadata_count ?? 0),
      pending_jobs: Number(row.pending_jobs ?? 0),
      skipped_jobs: Number(row.skipped_jobs ?? 0),
      failed_jobs: Number(row.failed_jobs ?? 0),
      stale_count: Number(row.stale_count ?? 0),
      last_registered_at: row.last_registered_at ?? null,
      last_job_at: row.last_job_at ?? null,
    }))
  }

  async getObjectLayerHealth(tenantId: string): Promise<ObjectLayerHealthSummary> {
    const [
      missingMetadata,
      staleProjections,
      failedJobs,
      relationCandidates,
      warningCounts,
      extractionFailures,
    ] = await Promise.all([
      sql<{ object_type: string; count: number }>`
        SELECT ref.object_type, COUNT(*)::integer AS count
        FROM object_ref ref
        LEFT JOIN prepared_object_metadata meta
          ON meta.tenant_id = ref.tenant_id
         AND meta.object_ref_id = ref.id
        WHERE ref.tenant_id = ${tenantId}::uuid
          AND ref.deleted_at IS NULL
          AND meta.id IS NULL
        GROUP BY ref.object_type
        ORDER BY ref.object_type ASC
      `.execute(this.db),
      sql<{ object_type: string; count: number }>`
        SELECT ref.object_type, COUNT(*)::integer AS count
        FROM object_ref ref
        LEFT JOIN prepared_object_projection projection
          ON projection.tenant_id = ref.tenant_id
         AND projection.object_ref_id = ref.id
         AND projection.projection_key = 'agent_context_v1'
        WHERE ref.tenant_id = ${tenantId}::uuid
          AND ref.deleted_at IS NULL
          AND (
            projection.id IS NULL
            OR projection.source_hash IS DISTINCT FROM ref.source_hash
            OR projection.status <> 'active'
          )
        GROUP BY ref.object_type
        ORDER BY ref.object_type ASC
      `.execute(this.db),
      sql<{ object_type: string; count: number }>`
        SELECT ref.object_type, COUNT(*)::integer AS count
        FROM object_enrichment_job job
        JOIN object_ref ref ON ref.id = job.object_ref_id
        WHERE job.tenant_id = ${tenantId}::uuid
          AND job.status = 'failed'
          AND ref.deleted_at IS NULL
        GROUP BY ref.object_type
        ORDER BY ref.object_type ASC
      `.execute(this.db),
      sql<{ object_type: string; count: number }>`
        SELECT ref.object_type, COUNT(*)::integer AS count
        FROM prepared_object_relation_candidate candidate
        JOIN object_ref ref ON ref.id = candidate.source_object_ref_id
        WHERE candidate.tenant_id = ${tenantId}::uuid
          AND candidate.candidate_status IN ('pending', 'candidate')
          AND ref.deleted_at IS NULL
        GROUP BY ref.object_type
        ORDER BY ref.object_type ASC
      `.execute(this.db),
      sql<{
        source_quality_warning_count: number
        answerability_warning_count: number
        identity_warning_count: number
      }>`
        SELECT
          COUNT(*) FILTER (WHERE item_type = 'source_quality_warning')::integer AS source_quality_warning_count,
          COUNT(*) FILTER (WHERE item_type = 'answerability_warning')::integer AS answerability_warning_count,
          COUNT(*) FILTER (WHERE item_type = 'identity_warning')::integer AS identity_warning_count
        FROM prepared_object_item
        WHERE tenant_id = ${tenantId}::uuid
      `.execute(this.db),
      sql<{ count: number }>`
        SELECT COUNT(*)::integer AS count
        FROM asset_text_extraction_attempt
        WHERE tenant_id = ${tenantId}::uuid
          AND (
            status IN ('failed', 'error')
            OR quality_state IN ('failed', 'error')
          )
      `.execute(this.db),
    ])

    const toCounts = (rows: Array<{ object_type: string; count: number }>) =>
      rows.map((row) => ({ object_type: row.object_type, count: Number(row.count ?? 0) }))
    const candidateRows = toCounts(relationCandidates.rows)
    const warningRow = warningCounts.rows[0]

    return {
      missing_metadata_by_type: toCounts(missingMetadata.rows),
      stale_projection_by_type: toCounts(staleProjections.rows),
      failed_jobs_by_type: toCounts(failedJobs.rows),
      relation_candidates_by_type: candidateRows,
      relation_candidate_count: candidateRows.reduce((sum, row) => sum + row.count, 0),
      source_quality_warning_count: Number(warningRow?.source_quality_warning_count ?? 0),
      answerability_warning_count: Number(warningRow?.answerability_warning_count ?? 0),
      identity_warning_count: Number(warningRow?.identity_warning_count ?? 0),
      extraction_failure_count: Number(extractionFailures.rows[0]?.count ?? 0),
    }
  }

  async getAdminJobGroups(tenantId: string): Promise<ObjectEnrichmentJobGroup[]> {
    const result = await sql<{
      status: string
      skip_reason: string | null
      recipe_key: string | null
      prompt_layer: any
      object_type: string
      count: number
      latest_updated_at: Date | string | null
    }>`
      SELECT
        job.status,
        job.skip_reason,
        recipe.recipe_key,
        recipe.prompt_layer,
        ref.object_type,
        COUNT(*)::integer AS count,
        MAX(job.updated_at) AS latest_updated_at
      FROM object_enrichment_job job
      JOIN object_ref ref ON ref.id = job.object_ref_id
      LEFT JOIN object_enrichment_recipe recipe ON recipe.id = job.recipe_id
      WHERE job.tenant_id = ${tenantId}::uuid
        AND job.status IN ('pending', 'running', 'failed', 'skipped')
      GROUP BY job.status, job.skip_reason, recipe.recipe_key, recipe.prompt_layer, ref.object_type
      ORDER BY
        CASE job.status
          WHEN 'failed' THEN 0
          WHEN 'pending' THEN 1
          WHEN 'running' THEN 2
          WHEN 'skipped' THEN 3
          ELSE 4
        END,
        COUNT(*) DESC,
        MAX(job.updated_at) DESC
    `.execute(this.db)

    return result.rows.map((row) => ({
      status: row.status,
      skip_reason: row.skip_reason ?? null,
      recipe_key: row.recipe_key ?? null,
      prompt_layer: row.prompt_layer ?? null,
      object_type: row.object_type,
      count: Number(row.count ?? 0),
      latest_updated_at: row.latest_updated_at ?? null,
      expected: row.status === 'skipped' && isExpectedPreparedObjectSkipReason(row.skip_reason),
    }))
  }
}
