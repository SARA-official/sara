import { CHAT_MEMORY_APPLY_VERSION, lockChatMemoryApplyTenant, chatMemoryApplyTenantBusy, chatMemoryApplySourceAfterCutoff } from './PreparedChatMemoryApply'
import { mailAdmitted, storedMailAdmission } from '../email-index/EmailVerdict'
import { EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE } from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  CONTACT_OVERVIEW_REFRESH_VERSION,
  preparedContactOverviewAfterCutoff,
} from './PreparedContactOverviewRefresh'
import { chatMemoryPassSourceAfterCutoff } from '../chat/memory-pass/ChatMemoryPassSource'
import { Kysely, sql, type RawBuilder } from 'kysely'
import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { getCapturedRootManagedRuntimeIdentity } from '../../config/runtimeEnvironment'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  getPreparationLaneOperationalPolicy,
  getPreparationConcurrencyConfigured,
  resolvePreparationLane,
} from './PreparationLaneRegistry'

export { originalMailArrivedAfter } from './originalMailArrivedAfter'
import { originalMailArrivedAfter } from './originalMailArrivedAfter'
import { mailFileAllowsModel } from './MailFileModelAdmission'

/** Reuses the source-time rule shared with enrichment; aliases are server-owned constants. */
export function preparedSourceArrivedAfter(cutoff: Date, refAlias = 'ref') {
  return sql<boolean>`CASE
    WHEN ${sql.ref(`${refAlias}.object_type`)} = 'email_message' THEN COALESCE((
      SELECT ${originalMailArrivedAfter(cutoff, 'arrival_mail')}
      FROM public.email_message AS arrival_mail
      WHERE arrival_mail.tenant_id = ${sql.ref(`${refAlias}.tenant_id`)}
        AND arrival_mail.id = ${sql.ref(`${refAlias}.object_id`)}
    ), FALSE)
    ELSE ${sql.ref(`${refAlias}.created_at`)} > ${cutoff}
  END`
}

/** Registered original chat content is searchable across history (1.16), without learning
 * historical knowledge. Only tracked source-index stages qualify; unit representations use
 * untracked embedding jobs and chat knowledge uses prepared.atomic_unit, neither qualifies.
 * Source/requirement authorization, current generations and worker scope still apply.
 */
export function preparedChatSourceIndexWork(jobAlias = 'prepared_job', refAlias = 'ref') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const ref = (column: string) => sql.ref(`${refAlias}.${column}`)
  return sql<boolean>`COALESCE((
    ${job('tenant_id')} = ${ref('tenant_id')} AND ${job('object_ref_id')} = ${ref('id')}
    AND ${job('source_hash')} = ${ref('source_hash')}
    AND (${job('source_version')} IS NULL OR ${job('source_version')} = ${ref('source_version')})
    AND ${ref('object_type')} = 'chat_message' AND ${ref('source_provider')} = 'sara-chat'
    AND ${ref('deleted_at')} IS NULL AND ${ref('no_ai_usage')} = FALSE
    AND ${job('requirement_id')} IS NOT NULL
    AND ${job('lane')} IN ('prepared.chunk', 'prepared.embedding', 'prepared.retrieval_index')
  ), FALSE)`
}

/** Saved semantic-memory settings are the sole mail-knowledge history boundary.
 * Aliases are server-owned. No setting means mail intake is disabled (the product default).
 * This predicate does not replace source admission, rollout, mailbox or provider policy.
 */
export function mailKnowledgeSettingsPermit(mailAlias = 'message', includeAutomated = false) {
  const mail = (column: string) => sql.ref(`${mailAlias}.${column}`)
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.tenant_settings AS memory_setting
    WHERE memory_setting.tenant_id = ${mail('tenant_id')}
      AND memory_setting.key = 'semantic_memory.sources.v1'
      AND EXISTS (SELECT 1 FROM public.tenant_settings AS memory_permission
        WHERE memory_permission.tenant_id = memory_setting.tenant_id
          AND memory_permission.key = 'semantic_memory.email_processing_allowed.v1'
          AND memory_permission.value = 'true'::jsonb)
      AND memory_setting.value->>'enabled' = 'true'
      AND memory_setting.value #>> '{email,enabled}' = 'true'
      AND ${mail('deleted_at')} IS NULL
      AND ${mail('sync_state')} IS DISTINCT FROM 'tombstoned'
      ${includeAutomated ? sql`` : sql`AND ${mail('is_auto_generated')} IS NOT TRUE`}
      AND ${mail('folder_role')} IS DISTINCT FROM 'drafts'
      AND (memory_setting.value #>> '{email,defaultHistoryStartAt}' IS NULL
        OR COALESCE(${mail('received_at')}, ${mail('sent_at')}) >=
          (memory_setting.value #>> '{email,defaultHistoryStartAt}')::timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(
          COALESCE(memory_setting.value #> '{email,defaultExcludedContainers}', '[]'::jsonb)
        ) AS excluded(name)
        WHERE lower(excluded.name) = lower(COALESCE(${mail('folder_role')}, ''))
          OR EXISTS (
            SELECT 1 FROM public.email_message_container AS memory_link
            JOIN public.external_container AS memory_container
              ON memory_container.id = memory_link.external_container_id
              AND memory_container.tenant_id = ${mail('tenant_id')}
              AND memory_container.source_account_id = ${mail('source_account_id')}
              AND memory_container.product = 'mail' AND memory_container.deleted_at IS NULL
            WHERE memory_link.email_message_id = ${mail('id')}
              AND lower(excluded.name) IN (lower(memory_container.name),
                lower(memory_container.source_container_id), lower(memory_container.id::text))
          )
      )
  )`
}

/** Current, visible mail or attachment; callers still apply the canonical admission policy. */
export function preparedMailKnowledgeSource(refAlias = 'ref', requireVerdict = false) {
  const ref = (column: string) => sql.ref(`${refAlias}.${column}`)
  return sql<boolean>`(
    ${ref('deleted_at')} IS NULL AND ${ref('no_ai_usage')} = FALSE
    AND (
      (${ref('object_type')} = 'email_message' AND EXISTS (
        SELECT 1 FROM public.email_message AS memory_mail
        WHERE memory_mail.tenant_id = ${ref('tenant_id')}
          AND memory_mail.id = ${ref('object_id')}
          AND ${mailKnowledgeSettingsPermit('memory_mail', true)}
          ${requireVerdict ? sql`AND ${mailAdmitted(storedMailAdmission('memory_mail'))}` : sql``}
      ))
      OR (${ref('object_type')} = 'email_attachment' AND EXISTS (
        SELECT 1 FROM public.email_attachment AS memory_attachment
        JOIN public.tenant_settings AS attachment_setting
          ON attachment_setting.tenant_id = memory_attachment.tenant_id
          AND attachment_setting.key = 'semantic_memory.sources.v1'
          AND attachment_setting.value #>> '{email,includeAttachments}' = 'true'
        JOIN public.email_message AS memory_mail
          ON memory_mail.tenant_id = memory_attachment.tenant_id
          AND memory_mail.id = memory_attachment.email_message_id
        WHERE memory_attachment.tenant_id = ${ref('tenant_id')}
          AND memory_attachment.id = ${ref('object_id')}
          AND EXISTS (SELECT 1 FROM public.object_ref AS memory_parent
            WHERE memory_parent.tenant_id = memory_mail.tenant_id
              AND memory_parent.object_type = 'email_message' AND memory_parent.object_id = memory_mail.id
              AND memory_parent.deleted_at IS NULL AND memory_parent.no_ai_usage = FALSE)
          AND ${mailKnowledgeSettingsPermit('memory_mail', false)}
      ))
    )
  )`
}

/** The cutoff exception is attached to a persisted knowledge job, never queue metadata. */
export function preparedMailKnowledgeWork(jobAlias = 'prepared_job', refAlias = 'ref') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const ref = (column: string) => sql.ref(`${refAlias}.${column}`)
  return sql<boolean>`(
    ${job('tenant_id')} = ${ref('tenant_id')} AND ${job('object_ref_id')} = ${ref('id')}
    AND ${job('source_hash')} = ${ref('source_hash')}
    AND (${job('source_version')} IS NULL OR ${job('source_version')} = ${ref('source_version')})
    AND (
      (${job('lane')} = 'prepared.atomic_unit'
        AND ((${ref('object_type')} = 'email_message' AND ${job('job_version')} = 'email-message-materialization.v1')
          OR (${ref('object_type')} = 'email_attachment' AND ${job('job_version')} = 'email-attachment-materialization.v1')))
      OR (${job('lane')} = 'prepared.object_enrich' AND EXISTS (
        SELECT 1 FROM public.prepared_object_requirement AS memory_metadata
        WHERE memory_metadata.id = ${job('requirement_id')} AND memory_metadata.tenant_id = ${job('tenant_id')}
          AND memory_metadata.object_ref_id = ${job('object_ref_id')} AND memory_metadata.is_current = TRUE
          AND memory_metadata.requirement_key = 'metadata' AND memory_metadata.profile_key = 'base'
          AND memory_metadata.policy_status = 'allowed'
          AND ${job('job_version')} LIKE 'deterministic.object_ref_v1@%'
      ))
    ) AND ${preparedMailKnowledgeSource(refAlias)}
  )`
}

/** Policy contraction must still run when the setting disables mail intake. */
export function mailKnowledgePolicyCheckpoint(checkpointAlias = 'checkpoint') {
  const checkpoint = (column: string) => sql.ref(`${checkpointAlias}.${column}`)
  return sql<boolean>`(
    ${checkpoint('source_family')} IN ('email_message', 'email_attachment')
    AND EXISTS (
      SELECT 1 FROM public.tenant_settings AS memory_policy_setting
      WHERE memory_policy_setting.tenant_id = ${checkpoint('tenant_id')}
        AND memory_policy_setting.key = 'semantic_memory.sources.v1'
        AND (${checkpoint('policy_change_kind')} = 'contraction'
          OR memory_policy_setting.value #>> '{email,defaultHistoryStartAt}' IS NULL
          OR ${checkpoint('scan_floor_at')} >=
            (memory_policy_setting.value #>> '{email,defaultHistoryStartAt}')::timestamptz)
    )
  )`
}

/** Pausing mail settings also fences already queued work, regardless of Demo cutoff. */
export function preparedMailKnowledgeCurrentSettings(jobAlias = 'prepared_job', refAlias = 'ref') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const ref = (column: string) => sql.ref(`${refAlias}.${column}`)
  return sql<boolean>`(
    ${job('lane')} <> 'prepared.atomic_unit'
    OR ${ref('object_type')} NOT IN ('email_message', 'email_attachment')
    OR ${preparedMailKnowledgeSource(refAlias)}
  )`
}

/**
 * Jobs waiting on a verdict stay in their existing queue. Check at discovery and direct claim
 * so missing/noise jobs consume neither an attempt nor a source-family queue position.
 */
export function preparedMailVerdictAllowsWork(jobAlias: string, refAlias: string) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const ref = (column: string) => sql.ref(`${refAlias}.${column}`)
  return sql<boolean>`CASE WHEN ${ref('object_type')} = 'email_message' AND (
    ${job('lane')} IN ('prepared.chunk', 'prepared.embedding')
    OR (${job('lane')} = 'prepared.atomic_unit' AND ${job('job_version')} = ${EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE})
  ) THEN EXISTS (
    SELECT 1 FROM public.email_message AS work_mail
    WHERE work_mail.tenant_id = ${ref('tenant_id')} AND work_mail.id = ${ref('object_id')}
      AND work_mail.deleted_at IS NULL
      AND ${mailAdmitted(storedMailAdmission('work_mail'))}
  ) WHEN ${ref('object_type')} = 'asset' AND ${job('lane')} = 'prepared.embedding'
    AND ${job('job_version')} = 'prepared-embedding.v1'
  THEN ${mailFileAllowsModel({ tenantId: ref('tenant_id'), assetId: ref('object_id') })}
  ELSE TRUE END`
}

/** Mail retries respect the saved switch without pausing unrelated prepared work. */
export function preparedMailKnowledgeRetryAllowed(jobAlias = 'prepared_job', refAlias = 'ref') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  return sql<boolean>`(
    ${job('status')} <> 'retry_scheduled'
    OR ${job('lane')} <> 'prepared.atomic_unit'
    OR ${sql.ref(`${refAlias}.object_type`)} NOT IN ('email_message', 'email_attachment')
    OR EXISTS (SELECT 1 FROM public.tenant_settings AS retry_setting
      WHERE retry_setting.tenant_id = ${job('tenant_id')} AND retry_setting.key = 'semantic_memory.sources.v1'
        AND retry_setting.value #>> '{processing,retryFailedRetryable}' = 'true')
  )`
}

/** Canonical source arrival for ordering; unknown mail time stays unknown. */
export function preparedSourceArrival(refAlias = 'ref', joinedMailAlias?: string) {
  const mailAlias = joinedMailAlias ?? 'arrival_mail'
  const mailArrival = sql`COALESCE(${sql.ref(`${mailAlias}.received_at`)}, ${sql.ref(`${mailAlias}.sent_at`)})`
  return sql<Date | null>`CASE
    WHEN ${sql.ref(`${refAlias}.object_type`)} = 'email_message' THEN ${joinedMailAlias ? mailArrival : sql`(
      SELECT ${mailArrival}
      FROM public.email_message AS arrival_mail
      WHERE arrival_mail.tenant_id = ${sql.ref(`${refAlias}.tenant_id`)}
        AND arrival_mail.id = ${sql.ref(`${refAlias}.object_id`)}
    )`}
    ELSE ${sql.ref(`${refAlias}.created_at`)}
  END`
}

/** The same tracked eligibility in discovery, family ordering and admission's ahead count. */
export function preparedTrackedWorkEligibility(input: {
  jobAlias: string
  requirementAlias: string
  refAlias: string
  sourceCutoffAt?: Date
  tenantIds?: readonly string[] | null
  lanes?: readonly string[] | null
}) {
  const job = (column: string) => sql.ref(`${input.jobAlias}.${column}`)
  const requirement = (column: string) => sql.ref(`${input.requirementAlias}.${column}`)
  const ref = (column: string) => sql.ref(`${input.refAlias}.${column}`)
  return sql<boolean>`(
    ${requirement('is_current')} = TRUE
    AND ${requirement('state')} IN ('pending', 'retry_scheduled')
    AND ${requirement('policy_status')} = 'allowed'
    AND ${requirement('object_ref_id')} = ${job('object_ref_id')}
    AND ${ref('deleted_at')} IS NULL AND ${ref('no_ai_usage')} = FALSE
    AND ${ref('source_hash')} = ${job('source_hash')}
    AND ${requirement('source_hash')} = ${job('source_hash')}
    AND (${job('source_version')} IS NULL OR ${ref('source_version')} = ${job('source_version')})
    AND ${requirement('source_version')} IS NOT DISTINCT FROM ${job('source_version')}
    AND ${requirement('processing_revision')} IS NOT DISTINCT FROM ${job('processing_revision')}
    AND ${requirement('admission_policy_revision')} IS NOT DISTINCT FROM ${job('admission_policy_revision')}
    AND ${requirement('admission_policy_hash')} IS NOT DISTINCT FROM ${job('admission_policy_hash')}
    ${input.sourceCutoffAt ? sql`AND (${preparedSourceArrivedAfter(input.sourceCutoffAt, input.refAlias)} OR ${preparedMailKnowledgeWork(input.jobAlias, input.refAlias)}
      OR ${preparedChatSourceIndexWork(input.jobAlias, input.refAlias)})` : sql``}
    AND ${preparedMailVerdictAllowsWork(input.jobAlias, input.refAlias)}
    AND ${preparedMailKnowledgeCurrentSettings(input.jobAlias, input.refAlias)}
    AND ${preparedMailKnowledgeRetryAllowed(input.jobAlias, input.refAlias)}
    AND ${preparedWorkDiscoveryScope(input)}
  )`
}

/** Explicit empty rollout scopes remain empty, including the admission aggregate. */
function preparedWorkDiscoveryScope(input: {
  jobAlias: string
  tenantIds?: readonly string[] | null
  lanes?: readonly string[] | null
}) {
  const field = (column: string) => sql.ref(`${input.jobAlias}.${column}`)
  const tenants = input.tenantIds == null ? sql`TRUE` : input.tenantIds.length
    ? sql`${field('tenant_id')} IN (${sql.join(input.tenantIds.map(id => sql`${id}::uuid`))})`
    : sql`FALSE`
  const lanes = input.lanes == null ? sql`TRUE` : input.lanes.length
    ? sql`${field('lane')} IN (${sql.join(input.lanes)})`
    : sql`FALSE`
  return sql<boolean>`(${tenants} AND ${lanes})`
}

/** Same canonical recipe/source/requirement identity used by four-slot admission. */
export function preparedDeterministicMetadataSource(workAlias: string, now: Date) {
  const work = (column: string) => sql.ref(`${workAlias}.${column}`)
  return sql<{ metadata_id: string; source_arrival: Date | null }>`(
    SELECT metadata.id AS metadata_id, ${preparedSourceArrival('source_ref')} AS source_arrival
    FROM public.object_enrichment_job AS metadata
    JOIN public.object_enrichment_recipe AS recipe ON recipe.id = metadata.recipe_id
    JOIN public.prepared_object_requirement AS requirement
      ON requirement.id = ${work('requirement_id')}
      AND requirement.tenant_id = ${work('tenant_id')}
      AND requirement.object_ref_id = ${work('object_ref_id')}
    JOIN public.object_ref AS source_ref
      ON source_ref.id = ${work('object_ref_id')}
      AND source_ref.tenant_id = ${work('tenant_id')}
    WHERE ${work('status')} IN ('pending', 'retry_scheduled') AND ${work('run_after')} <= ${now}
      AND metadata.id = CASE
        WHEN ${work('source_job_id')} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN ${work('source_job_id')}::uuid END
      AND metadata.prepared_job_id = ${work('id')}
      AND metadata.tenant_id = ${work('tenant_id')}
      AND metadata.object_ref_id = ${work('object_ref_id')}
      AND ${work('lane')} = 'prepared.object_enrich'
      AND ${work('lane_registry_hash')} = ${PREPARATION_LANE_REGISTRY_HASH}
      AND ${work('source_job_table')} = 'object_enrichment_job'
      AND ${work('source_job_id')} = metadata.id::text
      AND recipe.recipe_key = 'deterministic.object_ref_v1'
      AND recipe.prompt_layer = 'deterministic'
      AND recipe.model_profile_key IS NULL
      AND recipe.is_active = TRUE
      AND ${work('job_version')} = recipe.recipe_key || '@' || recipe.version::text
      AND requirement.requirement_key = 'metadata' AND requirement.profile_key = 'base'
      AND requirement.lane_id = 'prepared.object_enrich'
      AND requirement.registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
      AND requirement.lane_variant = ${work('job_version')}
      AND requirement.is_current = TRUE AND requirement.policy_status = 'allowed'
      AND requirement.source_hash = ${work('source_hash')}
      AND source_ref.source_hash = ${work('source_hash')}
      AND source_ref.deleted_at IS NULL AND source_ref.no_ai_usage = FALSE
  )`
}

/** Ascending tuple equivalent to arrival DESC NULLS LAST, then the existing stable ties. */
export function preparedWorkSourceOrderTie(jobAlias: string, arrivalAlias: string) {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  const arrival = sql.ref(arrivalAlias)
  return sql`${arrival} IS NULL, -COALESCE(EXTRACT(EPOCH FROM ${arrival}), 0),
    ${job('run_after')}, ${job('created_at')}, ${job('id')}`
}

/**
 * A policy refresh has no object ref: its immutable boundary is the canonical checkpoint's scan
 * floor. Match the current policy generation as well, so no other objectless refresh is admitted.
 * Mail-knowledge checkpoints use their saved history setting; other families retain Demo cutoff.
 */
export function preparedPolicyCheckpointAfterCutoff(cutoff: Date | undefined, jobAlias = 'prepared_job') {
  const job = (column: string) => sql.ref(`${jobAlias}.${column}`)
  return sql<boolean>`(
    ${job('lane')} = 'prepared.refresh'
    AND ${job('job_version')} = 'semantic-source-policy.v1'
    AND ${job('source_job_table')} = 'semantic_source_admission_checkpoint'
    AND ${job('object_ref_id')} IS NULL
    AND ${job('metrics_json')} #>> '{semantic_source_policy,schema}' =
      'sara.prepared-semantic-source-policy-job.v1'
    AND EXISTS (
      SELECT 1 FROM public.semantic_source_admission_checkpoint AS checkpoint
      WHERE checkpoint.tenant_id = ${job('tenant_id')}
        AND checkpoint.id::text = ${job('source_job_id')}
        AND checkpoint.id::text = ${job('metrics_json')} #>> '{semantic_source_policy,checkpoint_id}'
        AND checkpoint.scope_kind = 'tenant'
        AND checkpoint.owner_user_id IS NULL
        AND checkpoint.control_state = 'active'
        AND ${cutoff ? sql`(checkpoint.scan_floor_at >= ${cutoff} OR ${mailKnowledgePolicyCheckpoint()})` : mailKnowledgePolicyCheckpoint()}
        AND checkpoint.admission_policy_revision = ${job('admission_policy_revision')}
        AND checkpoint.admission_policy_hash = ${job('admission_policy_hash')}
        AND checkpoint.admission_policy_revision = ${job('metrics_json')} #>> '{semantic_source_policy,policy,revision}'
        AND checkpoint.admission_policy_hash = ${job('metrics_json')} #>> '{semantic_source_policy,policy,hash}'
        AND checkpoint.source_family = ${job('metrics_json')} #>> '{semantic_source_policy,source_family}'
        AND checkpoint.policy_change_kind IN ('contraction', 'expansion', 'profile_change')
        AND checkpoint.policy_change_kind = ${job('metrics_json')} #>> '{semantic_source_policy,change_kind}'
    )
  )`
}

export type PreparedWorkAdmissionReason =
  | 'admitted'
  | 'legacy_untracked'
  | 'tenant_queue_limit'
  | 'global_queue_limit'
  | 'tenant_concurrency_limit'
  | 'global_concurrency_limit'
  | 'interactive_capacity_reserved'
  | 'lane_unregistered'
  | 'outside_discovery_scope'

export interface PreparedWorkAdmissionDecision {
  admitted: boolean
  reason: PreparedWorkAdmissionReason
  effectivePriority: PreparedJobPriorityClass
  counts: {
    tenantQueued: number
    globalQueued: number
    tenantRunning: number
    globalRunning: number
    interactiveQueued: number
    tenantAhead: number
    globalAhead: number
  }
}

const priorityOrder: PreparedJobPriorityClass[] = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']

export function effectivePreparedWorkPriority(input: {
  priority: PreparedJobPriorityClass
  createdAt: Date
  now?: Date
}): PreparedJobPriorityClass {
  const ageHours = Math.max(
    0,
    ((input.now ?? new Date()).getTime() - input.createdAt.getTime()) / 3_600_000
  )
  const rank = priorityOrder.indexOf(input.priority)
  if (rank <= 1) return input.priority
  const promotionSteps = Math.floor(ageHours / (input.priority === 'p5' ? 24 : 12))
  return priorityOrder[Math.max(1, rank - promotionSteps)]
}

/** Discovery and queue admission must offer the same aged priority before applying their limit. */
export function preparedWorkEffectiveRank(now: Date, jobAlias = 'prepared_job') {
  const createdAt = sql.ref(`${jobAlias}.created_at`)
  return sql<number>`CASE ${sql.ref(`${jobAlias}.priority_class`)}
    WHEN 'p0' THEN 0
    WHEN 'p1' THEN 1
    WHEN 'p2' THEN GREATEST(1, 2 - FLOOR(EXTRACT(EPOCH FROM (${now} - ${createdAt})) / 43200)::int)
    WHEN 'p3' THEN GREATEST(1, 3 - FLOOR(EXTRACT(EPOCH FROM (${now} - ${createdAt})) / 43200)::int)
    WHEN 'p4' THEN GREATEST(1, 4 - FLOOR(EXTRACT(EPOCH FROM (${now} - ${createdAt})) / 43200)::int)
    ELSE GREATEST(1, 5 - FLOOR(EXTRACT(EPOCH FROM (${now} - ${createdAt})) / 86400)::int)
  END`
}

/**
 * One order for native chunk and source embedding discovery and admission. The measured chat
 * backlog occupied capacity while current mail/assets waited. Configured priority stays first;
 * families share each round, least recently served first, with the existing age/FIFO order inside each family.
 * Service times are grouped once from the existing ledger, never a per-candidate history scan.
 */
export function preparedSourceFamilyQueue(input: {
  lanes: readonly ('prepared.chunk' | 'prepared.embedding')[]
  tenantIds?: readonly string[] | null
  now: Date
  sourceCutoffAt?: Date
  eligibleSource?: 'discovery_eligible'
}) {
  const tenantScope = input.tenantIds
    ? input.tenantIds.length
      ? sql`AND job.tenant_id IN (${sql.join(input.tenantIds.map((id) => sql`${id}::uuid`))})`
      : sql`AND FALSE`
    : sql``
  const family = input.eligibleSource ? sql`job.object_type` : sql`ref.object_type`
  const source = input.eligibleSource
    ? sql`discovery_eligible job`
    : sql`public.prepared_job job
      JOIN public.prepared_object_requirement requirement
        ON requirement.tenant_id=job.tenant_id AND requirement.id=job.requirement_id
      JOIN public.object_ref ref ON ref.tenant_id=job.tenant_id AND ref.id=job.object_ref_id`
  const dueFilter = input.eligibleSource
    ? sql`job.lane IN (${sql.join(input.lanes)}) AND job.lane_registry_hash=${PREPARATION_LANE_REGISTRY_HASH}`
    : sql`job.lane IN (${sql.join(input.lanes)}) AND job.requirement_id IS NOT NULL
        AND job.lane_registry_hash=${PREPARATION_LANE_REGISTRY_HASH}
        AND job.status IN ('pending','retry_scheduled') AND job.run_after<=${input.now}
        AND ${preparedTrackedWorkEligibility({
          jobAlias: 'job', requirementAlias: 'requirement', refAlias: 'ref',
          sourceCutoffAt: input.sourceCutoffAt, tenantIds: input.tenantIds, lanes: input.lanes,
        })}`
  return sql<{ id: string; tenant_id: string; family_position: string }>`
    WITH served AS MATERIALIZED (
      SELECT job.lane,job.tenant_id,job.priority_class,ref.object_type AS source_family,
        max(job.updated_at) AS last_served_at
      FROM public.prepared_job job
      JOIN public.object_ref ref ON ref.tenant_id=job.tenant_id AND ref.id=job.object_ref_id
      WHERE job.lane IN (${sql.join(input.lanes)}) AND job.requirement_id IS NOT NULL
        AND job.lane_registry_hash=${PREPARATION_LANE_REGISTRY_HASH}
        AND job.status IN ('running','completed') AND job.attempt>0
        ${tenantScope}
      GROUP BY job.lane,job.tenant_id,job.priority_class,ref.object_type
    ), due AS (
      SELECT job.id,job.lane,job.tenant_id,job.priority_class,job.run_after,job.created_at,
        ${family} AS source_family,served.last_served_at,
        ${preparedWorkEffectiveRank(input.now, 'job')} AS effective_rank,
        ROW_NUMBER() OVER (
          PARTITION BY job.lane,job.tenant_id,job.priority_class,${family}
          ORDER BY ${preparedWorkEffectiveRank(input.now, 'job')},job.run_after,job.created_at,job.id
        ) AS family_round
      FROM ${source}
      LEFT JOIN served ON served.lane=job.lane AND served.tenant_id=job.tenant_id
        AND served.priority_class=job.priority_class AND served.source_family=${family}
      WHERE ${dueFilter}
    )
    SELECT id,tenant_id,ROW_NUMBER() OVER (
      PARTITION BY lane,priority_class
      ORDER BY family_round,last_served_at NULLS FIRST,source_family,tenant_id,
        effective_rank,run_after,created_at,id
    ) AS family_position FROM due
  `
}

/** Sample the DB statement clock after the claim's admission lock, not the caller's old time. */
export function preparedWorkHasActiveLease() {
  const now = sql<Date>`statement_timestamp()`
  return sql<boolean>`lease_until > ${now}`
}

function emptyCounts(): PreparedWorkAdmissionDecision['counts'] {
  return {
    tenantQueued: 0,
    globalQueued: 0,
    tenantRunning: 0,
    globalRunning: 0,
    interactiveQueued: 0,
    tenantAhead: 0,
    globalAhead: 0,
  }
}

export class PreparedWorkAdmissionService {
  constructor(private readonly db: Kysely<Database>) {}

  async evaluate(input: {
    tenantId: string
    preparedJobId: string
    now?: Date
    enforceQueueLimits?: boolean
    tenantIds?: readonly string[] | null
    lanes?: readonly string[] | null
    /**
     * Demo's source arrival boundary. A waiting job whose source is behind it can never run there,
     * so it must not count as "ahead": 26 such jobs held the first 26 places of
     * `prepared.atomic_unit`, the queue limit admits only the first 10, and every runnable job was
     * refused for capacity on every tick (finding F67). Same comparison as runnable discovery.
     */
    sourceCutoffAt?: Date
  }): Promise<PreparedWorkAdmissionDecision> {
    const runtimeIdentity = getCapturedRootManagedRuntimeIdentity()
    // Current contact-overview requests have no requirement row. On the exact Demo worker,
    // apply their existing lane policy instead of admitting the whole discovered batch. CASE
    // keeps the canonical projection lookup off other lanes, recipes and terminal history.
    const demoContactOverview = (eligibleProjection?: RawBuilder<boolean>) =>
      runtimeIdentity.runtimeEnvironment === 'demo' &&
      runtimeIdentity.processName === 'sara-core-worker-demo' &&
      input.sourceCutoffAt
        ? sql<boolean>`CASE WHEN
            prepared_job.lane = 'prepared.refresh'
            AND prepared_job.job_version = ${CONTACT_OVERVIEW_REFRESH_VERSION}
            AND prepared_job.requirement_id IS NULL
            AND prepared_job.lane_registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
            AND prepared_job.status IN ('pending', 'retry_scheduled', 'running')
          THEN ${preparedContactOverviewAfterCutoff(input.sourceCutoffAt, 'prepared_job', eligibleProjection)} ELSE FALSE END`
        : sql<boolean>`FALSE`
    const job = await this.db
      .selectFrom('prepared_job')
      .select([
        'id',
        'lane',
        'priority_class',
        'created_at',
        'run_after',
        'requirement_id',
        'lane_registry_hash',
        'job_version',
        'source_job_table',
        'source_job_id',
      ])
      .select(demoContactOverview().as('demo_contact_overview'))
      .select(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM public.object_ref AS mail_work_ref
        WHERE mail_work_ref.tenant_id = prepared_job.tenant_id AND mail_work_ref.id = prepared_job.object_ref_id
          AND NOT ${preparedMailVerdictAllowsWork('prepared_job', 'mail_work_ref')}
      )`.as('mail_verdict_allows_work'))
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .executeTakeFirstOrThrow()
    const effectivePriority = effectivePreparedWorkPriority({
      priority: job.priority_class,
      createdAt: job.created_at,
      now: input.now,
    })
    if (job.mail_verdict_allows_work === false ||
        (input.tenantIds != null && !input.tenantIds.includes(input.tenantId)) ||
        (input.lanes != null && !input.lanes.some((id) =>
          (resolvePreparationLane(id)?.id ?? id) === (resolvePreparationLane(job.lane)?.id ?? job.lane)))) {
      return { admitted: false, reason: 'outside_discovery_scope', effectivePriority, counts: emptyCounts() }
    }
    if (input.sourceCutoffAt && job.lane === 'prepared.atomic_unit' && job.job_version === 'chat_memory_pass') {
      const source = await this.db.selectFrom('prepared_job').select('id')
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId)
        .where(chatMemoryPassSourceAfterCutoff(input.sourceCutoffAt)).executeTakeFirst()
      if (!source) return { admitted: false, reason: 'outside_discovery_scope', effectivePriority, counts: emptyCounts() }
    }
    if (job.lane === 'prepared.atomic_unit' && job.job_version === CHAT_MEMORY_APPLY_VERSION) {
      // The canonical claim already holds the global admission lock. Do not let legacy untracked
      // admission bypass the per-tenant apply domain, including when the registry hash changed.
      await lockChatMemoryApplyTenant(this.db, input.tenantId)
      if (input.sourceCutoffAt) {
        const source = await this.db.selectFrom('prepared_job').select('id')
          .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId)
          .where(chatMemoryApplySourceAfterCutoff(input.sourceCutoffAt)).executeTakeFirst()
        if (!source) return { admitted: false, reason: 'outside_discovery_scope', effectivePriority, counts: emptyCounts() }
      }
      if (await chatMemoryApplyTenantBusy(this.db, input.tenantId, input.preparedJobId)) {
        return { admitted: false, reason: 'tenant_concurrency_limit', effectivePriority, counts: emptyCounts() }
      }
    }
    const legacy = (!job.requirement_id && job.demo_contact_overview !== true) ||
      job.lane_registry_hash !== PREPARATION_LANE_REGISTRY_HASH
    const lane = resolvePreparationLane(job.lane)
    if (legacy && lane?.id !== 'prepared.object_enrich') {
      return {
        admitted: true,
        reason: 'legacy_untracked',
        effectivePriority,
        counts: emptyCounts(),
      }
    }

    if (!lane) {
      return {
        admitted: false,
        reason: 'lane_unregistered',
        effectivePriority,
        counts: emptyCounts(),
      }
    }
    const policy = getPreparationLaneOperationalPolicy(lane.id)
    // Only the canonical, active deterministic recipe gets four claim slots. Recipe names or
    // cost claims in metrics/payloads never grant capacity; preserve the shared registry/hash.
    const deterministicMetadata = !legacy && lane.id === 'prepared.object_enrich' &&
      job.source_job_table === 'object_enrichment_job' && job.source_job_id &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job.source_job_id)
      ? Boolean(await this.db
          .selectFrom('object_enrichment_job as metadata')
          .innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'metadata.recipe_id')
          .innerJoin('prepared_job as work', (join) => join
            .onRef('work.id', '=', 'metadata.prepared_job_id')
            .onRef('work.tenant_id', '=', 'metadata.tenant_id')
            .onRef('work.object_ref_id', '=', 'metadata.object_ref_id'))
          .innerJoin('prepared_object_requirement as requirement', (join) => join
            .onRef('requirement.id', '=', 'work.requirement_id')
            .onRef('requirement.tenant_id', '=', 'work.tenant_id')
            .onRef('requirement.object_ref_id', '=', 'work.object_ref_id'))
          .innerJoin('object_ref as ref', (join) => join
            .onRef('ref.id', '=', 'work.object_ref_id')
            .onRef('ref.tenant_id', '=', 'work.tenant_id'))
          .select('metadata.id')
          .where('metadata.tenant_id', '=', input.tenantId)
          .where('metadata.id', '=', job.source_job_id)
          .where('work.id', '=', job.id)
          .where('work.lane', '=', 'prepared.object_enrich')
          .where('work.lane_registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
          .where('work.source_job_table', '=', 'object_enrichment_job')
          .whereRef('work.source_job_id', '=', sql<string>`metadata.id::text`)
          .where('recipe.recipe_key', '=', 'deterministic.object_ref_v1')
          .where('recipe.prompt_layer', '=', 'deterministic')
          .where('recipe.model_profile_key', 'is', null)
          .where('recipe.is_active', '=', true)
          .whereRef('work.job_version', '=', sql<string>`recipe.recipe_key || '@' || recipe.version::text`)
          .where('requirement.requirement_key', '=', 'metadata')
          .where('requirement.profile_key', '=', 'base')
          .where('requirement.lane_id', '=', 'prepared.object_enrich')
          .where('requirement.registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
          .whereRef('requirement.lane_variant', '=', 'work.job_version')
          .where('requirement.is_current', '=', true)
          .where('requirement.policy_status', '=', 'allowed')
          .whereRef('requirement.source_hash', '=', 'work.source_hash')
          .whereRef('ref.source_hash', '=', 'work.source_hash')
          .where('ref.deleted_at', 'is', null)
          .where('ref.no_ai_usage', '=', false)
          // The canonical claim holds its existing global admission lock and transaction. Keep
          // the recipe/source-job binding stable until that claim commits, without source locks.
          .forShare(['metadata', 'recipe'])
          .executeTakeFirst())
      : false
    // Demo claims the whole batch before dispatch: one source embedding reservation caps a
    // ~4-second job at 60/hour while chunk work creates ~120/hour. Reserve three on its existing
    // serial ordinary input; keep the immutable registry/hash and every other runtime unchanged.
    const demoSourceEmbedding = !legacy && lane.id === 'prepared.embedding' &&
      job.job_version === 'prepared-embedding.v1' &&
      runtimeIdentity.runtimeEnvironment === 'demo' &&
      runtimeIdentity.processName === 'sara-core-worker-demo'
    const concurrencyOverride = deterministicMetadata ? 4 : demoSourceEmbedding ? 3 : undefined
    const configuredConcurrency = getPreparationConcurrencyConfigured(lane.id)
    const tenantConcurrencyLimit = concurrencyOverride === undefined
      ? policy.admission.maxConcurrentPerTenant
      : configuredConcurrency.tenant
        ? Math.min(concurrencyOverride, policy.admission.maxConcurrentPerTenant) : concurrencyOverride
    const globalConcurrencyLimit = concurrencyOverride === undefined
      ? policy.admission.maxConcurrentGlobal
      : configuredConcurrency.global
        ? Math.min(concurrencyOverride, policy.admission.maxConcurrentGlobal) : concurrencyOverride
    // Every queue-position counter below is bounded to work that is actually due
    // (`run_after <= now`). Work scheduled for later — weekly re-scan jobs, retry backoff — is
    // deliberately invisible to admission: measured live 2026-09-02, 150
    // seven-day re-scan jobs aged past the 12h priority promotion and, counted as "ahead",
    // consumed the entire per-tenant budget of the prepared.atomic_unit lane for a week, so every
    // claim of runnable work was refused tenant_queue_limit and the worker sat at
    // "discovered N, claimed 0, errors 0" while 79 due jobs starved.
    const now = input.now ?? new Date()
    // The single candidate lookup stays direct. For its heavy aggregate, read each visible
    // cutoff-qualified projection once instead of repeating its RLS checks for every job.
    const useContactSourceSet = job.demo_contact_overview === true && Boolean(input.sourceCutoffAt)
    const eligibleContactProjection = useContactSourceSet
      ? sql<boolean>`contact_source.source_job_id IS NOT NULL`
      : undefined
    const sourceFamilyLane =
      !legacy && (lane.id === 'prepared.chunk' || lane.id === 'prepared.embedding')
        ? lane.id
        : null
    const untrackedRunnable = input.sourceCutoffAt
      ? sql<boolean>`(EXISTS (
          SELECT 1
          FROM public.object_ref AS source_ref
          WHERE source_ref.tenant_id = prepared_job.tenant_id
            AND source_ref.id = prepared_job.object_ref_id
            AND (${preparedSourceArrivedAfter(input.sourceCutoffAt, 'source_ref')}
              OR ${preparedMailKnowledgeWork('prepared_job', 'source_ref')})
        ) OR ${preparedPolicyCheckpointAfterCutoff(input.sourceCutoffAt)}
          OR ${preparedContactOverviewAfterCutoff(input.sourceCutoffAt, 'prepared_job', eligibleContactProjection)})`
      : sql<boolean>`TRUE`
    // F67 also applies after the cutoff: superseded, policy-blocked or invisible sources
    // cannot occupy queue positions. Running leases still consume capacity independently.
    const runnable = sourceFamilyLane
      ? sql<boolean>`family_order.family_position IS NOT NULL`
      : sql<boolean>`CASE WHEN prepared_job.requirement_id IS NOT NULL THEN EXISTS (
      SELECT 1 FROM public.prepared_object_requirement AS requirement
      JOIN public.object_ref AS source_ref
        ON source_ref.tenant_id=prepared_job.tenant_id AND source_ref.id=prepared_job.object_ref_id
      WHERE requirement.tenant_id=prepared_job.tenant_id AND requirement.id=prepared_job.requirement_id
        AND ${preparedTrackedWorkEligibility({
          jobAlias: 'prepared_job', requirementAlias: 'requirement', refAlias: 'source_ref',
          sourceCutoffAt: input.sourceCutoffAt, tenantIds: input.tenantIds, lanes: input.lanes,
        })}
    ) ELSE ${untrackedRunnable} AND ${preparedWorkDiscoveryScope({
      jobAlias: 'prepared_job', tenantIds: input.tenantIds, lanes: input.lanes,
    })} END`

    const sourceOrderJoin = lane.id === 'prepared.object_enrich'
      ? sql`LEFT JOIN LATERAL ${preparedDeterministicMetadataSource('prepared_job', now)} AS source_order ON TRUE`
      : sql``
    const arrival = lane.id === 'prepared.object_enrich'
      ? sql`source_order.source_arrival`
      : sql`NULL::timestamptz`
    // Read both tuples from this SQL snapshot: JS Date would discard sub-millisecond source time.
    const queueTieAhead = lane.id === 'prepared.object_enrich'
      ? sql`ROW(${preparedWorkSourceOrderTie('ranked', 'ranked.source_arrival')}) < (
          SELECT ${preparedWorkSourceOrderTie('candidate', 'candidate.source_arrival')}
          FROM ranked AS candidate WHERE candidate.id = ${job.id}::uuid
        )`
      : sql`(run_after, created_at, id) < (${job.run_after}, ${job.created_at}, ${job.id}::uuid)`
    const queueAhead = sourceFamilyLane
      ? sql<boolean>`ranked.family_position IS NOT NULL AND (
          ranked.priority_class < ${job.priority_class}
          OR (ranked.priority_class = ${job.priority_class} AND ranked.family_position < (
            SELECT family_position FROM source_family_queue WHERE id=${job.id}::uuid
          ))
        )`
      : sql<boolean>`(effective_rank < ${priorityOrder.indexOf(effectivePriority)}
          OR (effective_rank = ${priorityOrder.indexOf(effectivePriority)} AND ${queueTieAhead}))`
    const result = await sql<{
      tenant_queued: string
      global_queued: string
      tenant_running: string
      global_running: string
      interactive_queued: string
      tenant_ahead: string
      global_ahead: string
    }>`
      WITH ${useContactSourceSet ? sql`eligible_contact_overviews AS MATERIALIZED (
        -- Canonical UUID text is projected once; stored source IDs keep exact text equality.
        -- Read under the same invoker/RLS, across all visible tenants for global counters.
        SELECT projection.tenant_id, projection.id::text AS source_job_id
        FROM public.contact_overview_projection AS projection
        WHERE projection.requested_at > ${input.sourceCutoffAt}
      ),` : sql``}
      ${sourceFamilyLane ? sql`source_family_queue AS MATERIALIZED (${preparedSourceFamilyQueue({
        lanes: [sourceFamilyLane], tenantIds: input.tenantIds, now, sourceCutoffAt: input.sourceCutoffAt,
      })}),` : sql``} ranked AS (
        SELECT
          prepared_job.tenant_id,
          prepared_job.id,
          status,
          lease_until,
          run_after,
          created_at,
          priority_class,
          ${arrival} AS source_arrival,
          ${runnable} AS runnable,
          ${preparedWorkEffectiveRank(now)} AS effective_rank
          ${sourceFamilyLane ? sql`, family_order.family_position` : sql``}
        FROM ${useContactSourceSet ? sql`(
          -- Disjoint requirements/status partitions retain every active row while allowing
          -- the existing tracked, unrequired-queue and running partial indexes to apply.
          SELECT * FROM public.prepared_job WHERE requirement_id IS NOT NULL
          UNION ALL
          SELECT * FROM public.prepared_job
            WHERE requirement_id IS NULL AND status IN ('pending', 'retry_scheduled')
          UNION ALL
          SELECT * FROM public.prepared_job
            WHERE requirement_id IS NULL AND status = 'running'
        ) AS prepared_job` : sql`public.prepared_job`}
        ${sourceOrderJoin}
        ${useContactSourceSet ? sql`LEFT JOIN eligible_contact_overviews AS contact_source
          ON contact_source.tenant_id=prepared_job.tenant_id
          AND contact_source.source_job_id=prepared_job.source_job_id` : sql``}
        ${sourceFamilyLane ? sql`LEFT JOIN source_family_queue family_order ON family_order.id=prepared_job.id` : sql``}
        WHERE ${job.demo_contact_overview === true
          ? sql<boolean>`(requirement_id IS NOT NULL OR ${demoContactOverview(eligibleContactProjection)})`
          : sql<boolean>`requirement_id IS NOT NULL`}
          AND lane_registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
          AND lane = ${lane.id}
          -- Every count below excludes terminal history. Filter it before materializing
          -- runnable/source-family lookups, retaining all queued work and active leases.
          AND status IN ('pending', 'retry_scheduled', 'running')
      ), running_capacity AS (
        ${lane.id === 'prepared.object_enrich'
          ? sql`SELECT tenant_id FROM public.prepared_job
                WHERE status = 'running' AND ${preparedWorkHasActiveLease()}
                  AND lane IN (${sql.join([lane.id, ...lane.aliases])})`
          : sql`SELECT tenant_id FROM ranked WHERE status = 'running' AND ${preparedWorkHasActiveLease()}`}
      )
      SELECT
        count(*) FILTER (
          WHERE tenant_id = ${input.tenantId}::uuid
            AND status IN ('pending', 'retry_scheduled', 'running')
        )::text AS tenant_queued,
        count(*) FILTER (
          WHERE status IN ('pending', 'retry_scheduled', 'running')
        )::text AS global_queued,
        (SELECT count(*) FROM running_capacity
          WHERE tenant_id = ${input.tenantId}::uuid)::text AS tenant_running,
        (SELECT count(*) FROM running_capacity)::text AS global_running,
        count(*) FILTER (
          WHERE priority_class IN ('p0', 'p1')
            AND status IN ('pending', 'retry_scheduled', 'running')
            AND run_after <= ${now}
        )::text AS interactive_queued,
        count(*) FILTER (
          WHERE tenant_id = ${input.tenantId}::uuid
            AND status IN ('pending', 'retry_scheduled')
            AND run_after <= ${now}
            AND runnable
            AND ${queueAhead}
        )::text AS tenant_ahead,
        count(*) FILTER (
          WHERE status IN ('pending', 'retry_scheduled')
            AND run_after <= ${now}
            AND runnable
            AND ${queueAhead}
        )::text AS global_ahead
      FROM ranked
    `.execute(this.db)
    const row = result.rows[0]
    const counts = {
      tenantQueued: Number(row?.tenant_queued ?? 0),
      globalQueued: Number(row?.global_queued ?? 0),
      tenantRunning: Number(row?.tenant_running ?? 0),
      globalRunning: Number(row?.global_running ?? 0),
      interactiveQueued: Number(row?.interactive_queued ?? 0),
      tenantAhead: Number(row?.tenant_ahead ?? 0),
      globalAhead: Number(row?.global_ahead ?? 0),
    }
    const interactive = effectivePriority === 'p0' || effectivePriority === 'p1'
    if (
      !legacy &&
      !interactive &&
      (effectivePriority === 'p4' || effectivePriority === 'p5') &&
      counts.interactiveQueued > 0 &&
      policy.admission.pauseBackfillWhenInteractive
    ) {
      return { admitted: false, reason: 'interactive_capacity_reserved', effectivePriority, counts }
    }
    if (counts.tenantRunning >= tenantConcurrencyLimit) {
      return { admitted: false, reason: 'tenant_concurrency_limit', effectivePriority, counts }
    }
    if (counts.globalRunning >= globalConcurrencyLimit) {
      return { admitted: false, reason: 'global_concurrency_limit', effectivePriority, counts }
    }

    // Legacy metadata retains its existing queue/ranking behavior, but cannot bypass physical
    // capacity now that this shared queue has four workers. Other lanes keep their legacy path.
    if (legacy) return { admitted: true, reason: 'legacy_untracked', effectivePriority, counts }

    const tenantLimit =
      policy.admission.maxQueuedPerTenant +
      (interactive && policy.admission.reserveInteractiveCapacity
        ? policy.admission.interactiveReserve
        : 0)
    const globalLimit =
      policy.admission.maxQueuedGlobal +
      (interactive && policy.admission.reserveInteractiveCapacity
        ? policy.admission.interactiveReserve
        : 0)
    if (input.enforceQueueLimits && counts.tenantAhead >= tenantLimit) {
      return { admitted: false, reason: 'tenant_queue_limit', effectivePriority, counts }
    }
    if (input.enforceQueueLimits && counts.globalAhead >= globalLimit) {
      return { admitted: false, reason: 'global_queue_limit', effectivePriority, counts }
    }
    return { admitted: true, reason: 'admitted', effectivePriority, counts }
  }
}
