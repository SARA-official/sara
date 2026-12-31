import { chatMemoryPassReady } from '../../db/repositories/chatQueuedMemory'
import { listTenantsWithWork } from '../../db/repositories/tenantWork'
import { DOOR_REPRESENTATION_DELIVERY } from '../../db/repositories/atomicUnitPrepared'
import { atomicRepresentationJobHasHeads, atomicRepresentationJobGeneration } from '../../db/repositories/atomicUnitPreparedSelectors'
import { isDeepStrictEqual } from 'node:util'
import {
  CHAT_MEMORY_APPLY_VERSION, lockChatMemoryApplyLease, requireChatMemoryApplyBinding, chatMemoryApplySourceAfterCutoff,
  chatMemoryApplyIdempotencyKey, type ChatMemoryApplyLease,
} from './PreparedChatMemoryApply'
import { preparedAtomicRelinkMergeAfterCutoff } from '../atomic-units/AtomicUnitRelinkService'
import { SemanticSourceOutcomeStore } from '../semantic-memory/admission/SemanticSourceOutcomeStore'
import { chatMemoryPassSourceAfterCutoff } from '../chat/memory-pass/ChatMemoryPassSource'
import { unconsumedEmailPaidResult } from './PreparedEmailPaidResultStore'
import {
  CONTACT_OVERVIEW_REFRESH_VERSION,
  preparedContactOverviewAfterCutoff,
} from './PreparedContactOverviewRefresh'
import { randomUUID } from 'node:crypto'

import { Kysely, sql, type Transaction, type RawBuilder } from 'kysely'
import type { Database, PreparedJobTable } from '../../config/database'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
  getPreparationRuntimeAdapter,
  getPreparationLaneOperationalPolicy,
  inferPreparationRequirementForLane,
  resolvePreparationLane,
  type PreparationRequirementKey,
} from './PreparationLaneRegistry'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import {
  PreparedWorkAdmissionService,
  type PreparedWorkAdmissionReason,
  preparedSourceArrivedAfter,
  preparedMailKnowledgeWork,
  preparedChatSourceIndexWork,
  preparedMailKnowledgeRetryAllowed,
  preparedMailKnowledgeCurrentSettings,
  mailKnowledgePolicyCheckpoint,
} from './PreparedWorkAdmissionService'
import type { ProviderKeyIssue } from '../../ai-runtime/usage/providerKeyIssue'
import {
  PREPARED_WORK_BUDGET_WAITING_REASON,
  PREPARED_WORK_PROVIDER_KEY_WAITING_REASON,
  deferPreparedWorkBudgetSiblings,
  isPreparedWorkBudgetRefusal,
  preparedWorkProviderKeyIssue,
  preparedWorkProviderKeyResumeAt,
  preparedWorkWaitCount,
  preparedWorkBudgetHoldError,
  preparedWorkBudgetHoldMetrics,
  preparedWorkBudgetResumeHint,
  resolvePreparedWorkBudgetResumeAt,
} from './PreparedWorkBudgetHold'
import { classifyPreparedWorkError } from './PreparedWorkErrorClassifier'
import { noteAdmittedChatMemoryPassLease } from '../chat/memory-pass/ChatMemoryPassLease'
import {
  ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION, preparedExplicitCorrection,
} from './PreparedAtomicUnitCorrectionRepresentation'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { mailFileModelWindowExpired } from './MailFileModelAdmission'
import { PRESERVED_ASSET_JOB_TYPES, repairMissingAttachmentHistoryReasons, retireObsoleteSourceJobs } from '../../heartbeat/obsoleteSourceJobRetirement'
import { getCapturedRootManagedRuntimeIdentity } from '../../config/runtimeEnvironment'
import {
  LEASE_STARVATION_RECOVERY_JOB_IDS, LEASE_STARVATION_RECOVERY_REASON,
  LEASE_STARVATION_RECOVERY_TENANT_ID, proveLeaseStarvationAttempts,
  type LeaseStarvationRecoveryQueue,
} from './PreparedLeaseStarvationRecovery'

export const PREPARED_WORK_ENVELOPE_VERSION = 'prepared-work.v1' as const
export const MEMORY_WRITE_REJUDGMENT_VERSION = 'memory-write-rejudgment.v1'

const currentPreparedJobSource = sql<boolean>`(
  prepared_job.object_ref_id IS NULL
  OR EXISTS (
    SELECT 1
    FROM public.object_ref AS current_object
    WHERE current_object.tenant_id = prepared_job.tenant_id
      AND current_object.id = prepared_job.object_ref_id
      AND current_object.source_hash = prepared_job.source_hash
      AND (
        prepared_job.source_version IS NULL
        OR current_object.source_version = prepared_job.source_version
      )
      AND current_object.deleted_at IS NULL
      AND current_object.no_ai_usage = FALSE
  )
)`

const untrackedMemoryRejudgment = sql<boolean>`(
  prepared_job.lane = 'prepared.atomic_unit'
  AND prepared_job.job_version = ${MEMORY_WRITE_REJUDGMENT_VERSION}
  AND prepared_job.requirement_id IS NULL
  AND prepared_job.source_job_table = 'atomic_unit'
)`

// A completed memory_commit proves the write, but not a parked neighbor check.
// Only that explicit wait allows a committed run to end with its terminal job.
const parkedMemoryPass = sql<boolean>`(
  jsonb_typeof(job.metrics_json #> '{neighbor_wait,jobs}') = 'array'
  AND job.metrics_json #> '{neighbor_wait,jobs}' <> '[]'::jsonb
)`

const settleMemoryPassRuns = (job: RawBuilder<unknown>, now: Date, skipped = false) => sql`
  UPDATE public.agent_session_run AS memory_run
  SET finished_at = ${now}, updated_at = ${now},
    stop_reason = ${skipped ? sql`'memory_pass_skipped'` : sql`'memory_pass_failed'`},
    decision_state_after = 'done_candidate', lease_owner = NULL, lease_expires_at = NULL,
    error_json = ${skipped ? sql`NULL` : sql`jsonb_build_object('code', 'MEMORY_PASS_EXECUTION_FAILED',
      'cause_code', COALESCE(job.error_json ->> 'cause_code', job.error_json ->> 'code'),
      'failed_reason', COALESCE(job.error_json ->> 'failed_reason', job.error_json ->> 'code'),
      'reason', 'execution_failed', 'retryable', false)`}
  FROM ${job} AS job
  WHERE ${skipped ? sql`job.status = 'skipped'` : sql`job.status = 'permanent_error'`}
    AND job.lane = 'prepared.atomic_unit' AND job.job_version = 'chat_memory_pass'
    AND job.source_job_table = 'chat_turn'
    AND memory_run.tenant_id = job.tenant_id
    AND memory_run.id = CASE WHEN job.metrics_json -> 'memory_pass' ->> 'pass_run_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN (job.metrics_json -> 'memory_pass' ->> 'pass_run_id')::uuid END
    AND memory_run.session_id::text = job.metrics_json -> 'memory_pass' ->> 'session_id'
    AND memory_run.scope_kind = 'chat_memory_pass'
    AND memory_run.tool_scope_snapshot_json ->> 'prepared_job_id' = job.id::text
    AND memory_run.tool_scope_snapshot_json ->> 'source_run_id' = job.metrics_json -> 'memory_pass' ->> 'source_run_id'
    AND (memory_run.chat_turn_id IS NULL OR memory_run.chat_turn_id::text = job.source_job_id)
    AND memory_run.lease_generation <= job.lease_generation
    AND (memory_run.lease_owner IS NULL OR memory_run.lease_expires_at IS NULL
      OR memory_run.lease_expires_at <= ${now})
    AND memory_run.finished_at IS NULL
    AND (${parkedMemoryPass} ${skipped ? sql`` : sql`OR NOT EXISTS (
      SELECT 1 FROM public.agent_session_step AS committed
      WHERE committed.tenant_id = memory_run.tenant_id AND committed.run_id = memory_run.id
        AND committed.tool_key = 'memory_commit' AND committed.status = 'completed')`})
`

export type PreparedWorkPriorityClass = 'p0' | 'p1' | 'p2' | 'p3' | 'p4' | 'p5'

export type PreparedWorkStatus =
  | 'pending'
  | 'running'
  | 'retry_scheduled'
  | 'completed'
  | 'permanent_error'
  | 'cancelled'
  | 'skipped'

export interface PreparedWorkEnvelopeV1 {
  version: typeof PREPARED_WORK_ENVELOPE_VERSION
  id: string
  tenantId: string
  objectRefId: string | null
  parentBrokerRunId: string | null
  sourceJobTable: string | null
  sourceJobId: string | null
  lane: string
  laneRegistryVersion: string
  laneRegistryHash: string
  laneDefinitionVersion: string
  requirementId: string | null
  sourceHash: string
  sourceVersion: number | null
  processingRevision: string | null
  admissionPolicyRevision: string | null
  admissionPolicyHash: string | null
  jobVersion: string
  idempotencyKey: string
  priorityClass: PreparedWorkPriorityClass
  attempt: number
  maxAttempts: number
  leaseGeneration: number
  traceId: string | null
}

export interface EnsurePreparedWorkInput {
  tenantId: string
  objectRefId?: string | null
  parentBrokerRunId?: string | null
  sourceJobTable?: string | null
  sourceJobId?: string | null
  lane: string
  requirementKey?: PreparationRequirementKey | null
  requirementProfileKey?: string
  requirementVariant?: string
  requirementDependencyKeys?: readonly PreparationRequirementKey[]
  configVersion?: string
  modelVersion?: string
  estimatedCostUnits?: number
  providerKey?: string | null
  modelKey?: string | null
  reactivateCancelled?: boolean
  sourceHash: string
  sourceVersion?: number | null
  processingRevision?: string | null
  admissionPolicyRevision?: string | null
  admissionPolicyHash?: string | null
  jobVersion: string
  idempotencyKey: string
  priorityClass?: PreparedWorkPriorityClass
  maxAttempts?: number
  runAfter?: Date
  traceId?: string | null
  metrics?: Record<string, unknown>
}

export interface ClaimPreparedWorkInput {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseSeconds: number
  now?: Date
  /** Demo's source arrival boundary; fenced jobs do not count as ahead in admission (F67). */
  sourceCutoffAt?: Date
  /** Exact discovery rollout scope; empty lists do not fall back to all work. */
  tenantIds?: readonly string[] | null
  lanes?: readonly string[] | null
}

export interface PreparedWorkClaim {
  claimed: boolean
  reason:
    | 'claimed'
    | 'not_due'
    | 'terminal'
    | 'leased'
    | 'missing'
    | 'capacity'
    | 'interactive_reserved'
  /** Exact admission refusal, retained alongside the existing coarse compatibility reason. */
  admissionReason?: PreparedWorkAdmissionReason
  envelope: PreparedWorkEnvelopeV1 | null
  leaseUntil: Date | null
}

export function priorityClassFromNumeric(priority: number): PreparedWorkPriorityClass {
  if (priority <= 20) return 'p0'
  if (priority <= 40) return 'p1'
  if (priority <= 60) return 'p2'
  if (priority <= 80) return 'p3'
  if (priority <= 100) return 'p4'
  return 'p5'
}

function toEnvelope(row: PreparedJobTable): PreparedWorkEnvelopeV1 {
  return {
    version: PREPARED_WORK_ENVELOPE_VERSION,
    id: row.id,
    tenantId: row.tenant_id,
    objectRefId: row.object_ref_id,
    parentBrokerRunId: row.parent_broker_run_id,
    sourceJobTable: row.source_job_table,
    sourceJobId: row.source_job_id,
    lane: row.lane,
    laneRegistryVersion: row.lane_registry_version,
    laneRegistryHash: row.lane_registry_hash,
    laneDefinitionVersion: row.lane_definition_version,
    requirementId: row.requirement_id,
    sourceHash: row.source_hash,
    sourceVersion: row.source_version ?? null,
    processingRevision: row.processing_revision ?? null,
    admissionPolicyRevision: row.admission_policy_revision ?? null,
    admissionPolicyHash: row.admission_policy_hash ?? null,
    jobVersion: row.job_version,
    idempotencyKey: row.idempotency_key,
    priorityClass: row.priority_class,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    leaseGeneration: Number(row.lease_generation),
    traceId: row.trace_id,
  }
}

function jsonb(value: Record<string, unknown>) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function assertPreparedWorkIdentity(
  existing: PreparedJobTable,
  input: EnsurePreparedWorkInput,
  canonicalLaneId: string
): void {
  if (input.jobVersion === DOOR_REPRESENTATION_DELIVERY &&
      (existing.metrics_json.door_actor_id !== input.metrics?.door_actor_id ||
       existing.metrics_json.door_workspace_key !== input.metrics?.door_workspace_key))
    throw new Error('PREPARED_WORK_IDEMPOTENCY_CONFLICT: door delivery scope changed')
  if (input.jobVersion === CHAT_MEMORY_APPLY_VERSION &&
      !isDeepStrictEqual(existing.metrics_json?.memory_apply, input.metrics?.memory_apply)) {
    throw new Error('PREPARED_WORK_IDEMPOTENCY_CONFLICT: memory apply journal/scope changed')
  }
  const existingLane = resolvePreparationLane(existing.lane)
  if (
    existingLane?.id !== canonicalLaneId ||
    existing.source_hash !== input.sourceHash ||
    existing.source_version !== (input.sourceVersion ?? null) ||
    existing.processing_revision !== (input.processingRevision?.trim() || null) ||
    (existing.admission_policy_revision ?? null) !==
      (input.admissionPolicyRevision?.trim() || null) ||
    (existing.admission_policy_hash ?? null) !==
      (input.admissionPolicyHash?.trim().toLowerCase() || null) ||
    existing.job_version !== input.jobVersion ||
    existing.object_ref_id !== (input.objectRefId ?? null) ||
    existing.source_job_table !== (input.sourceJobTable ?? null) ||
    existing.source_job_id !== (input.sourceJobId ?? null)
  ) {
    throw new Error(
      `PREPARED_WORK_IDEMPOTENCY_CONFLICT: ${input.idempotencyKey} is bound to different work`
    )
  }
}

export class PreparedWorkLedgerService {
  private readonly requirements: PreparedObjectRequirementService

  constructor(private readonly db: Kysely<Database>) {
    this.requirements = new PreparedObjectRequirementService(db)
  }

  /** One-time product recovery for the fixed 2026-10-23 Demo lease-starvation cohort. */
  async recoverLeaseStarvedCohort(input: {
    tenantId: string
    queue: LeaseStarvationRecoveryQueue
    now?: Date
  }): Promise<{ recovered: string[]; denied: Array<{ preparedJobId: string; reason: string }> }> {
    const identity = getCapturedRootManagedRuntimeIdentity()
    const context = getDatabaseTenantContext()
    if (identity.runtimeEnvironment !== 'demo' || identity.processName !== 'sara-core-worker-demo' ||
      input.tenantId !== LEASE_STARVATION_RECOVERY_TENANT_ID || context?.tenantId !== input.tenantId ||
      context.userId != null || context.tenantRole !== 'platform_worker' || context.isPlatformAdmin !== true)
      throw new Error('LEASE_STARVATION_RECOVERY_CONTEXT_DENIED')
    const now = input.now ?? new Date()
    if (!Number.isFinite(now.getTime())) throw new Error('LEASE_STARVATION_RECOVERY_TIME_INVALID')
    const candidates = await this.db.selectFrom('prepared_job')
      .selectAll().where('tenant_id', '=', input.tenantId)
      .where('id', 'in', [...LEASE_STARVATION_RECOVERY_JOB_IDS])
      .where('status', '=', 'permanent_error')
      .where(sql<boolean>`NOT (COALESCE(metrics_json, '{}'::jsonb) ? ${LEASE_STARVATION_RECOVERY_REASON})`)
      .execute()
    const result: { recovered: string[]; denied: Array<{ preparedJobId: string; reason: string }> } = {
      recovered: [], denied: [],
    }
    for (const job of candidates) {
      const proof = await proveLeaseStarvationAttempts(job, input.queue)
      if (proof.denied) {
        result.denied.push({ preparedJobId: job.id, reason: proof.denied })
        continue
      }
      const audit = { reason: LEASE_STARVATION_RECOVERY_REASON, recovered_at: now.toISOString(),
        prior_attempt: job.attempt, prior_lease_generation: job.lease_generation,
        prior_error: job.error_json, attempts: proof.proofs }
      // PostgreSQL updated_at has microseconds that JS Date cannot round-trip. The exact
      // lease generation, attempt, error and source hash fence this one-time transition.
      const update = await sql<{ id: string }>`
        UPDATE public.prepared_job AS job SET status='pending', attempt=0,
          run_after=${now}, lease_owner=NULL, lease_until=NULL, error_json=NULL, updated_at=${now},
          metrics_json=COALESCE(job.metrics_json, '{}'::jsonb) || ${jsonb({
            recovery_reason: LEASE_STARVATION_RECOVERY_REASON,
            [LEASE_STARVATION_RECOVERY_REASON]: audit,
          })}
        WHERE job.tenant_id=${input.tenantId}::uuid AND job.id=${job.id}::uuid
          AND job.id=ANY(${[...LEASE_STARVATION_RECOVERY_JOB_IDS]}::uuid[])
          AND job.status='permanent_error' AND job.requirement_id IS NULL
          AND job.lane='prepared.embedding' AND job.job_version=${job.job_version}
          AND job.attempt=${job.attempt} AND job.max_attempts=${job.max_attempts}
          AND job.lease_generation=${job.lease_generation}::bigint
          AND job.source_hash=${job.source_hash}
          AND job.error_json IS NOT DISTINCT FROM ${jsonb(job.error_json ?? {})}
          AND NOT (COALESCE(job.metrics_json, '{}'::jsonb) ? ${LEASE_STARVATION_RECOVERY_REASON})
          AND EXISTS (SELECT 1 FROM public.object_ref source
            WHERE source.tenant_id=job.tenant_id AND source.id=job.object_ref_id
              AND source.deleted_at IS NULL AND NOT source.no_ai_usage AND source.source_hash=job.source_hash)
          AND (job.job_version<>${ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION}
            OR ${preparedExplicitCorrection('job')})
          AND ${atomicRepresentationJobHasHeads()}
          AND job.metrics_json->>'atomic_unit_generation'=${atomicRepresentationJobGeneration()}
        RETURNING job.id::text
      `.execute(this.db)
      if (!update.rows.length) {
        result.denied.push({ preparedJobId: job.id, reason: 'state_or_current_source_changed' })
        continue
      }
      result.recovered.push(job.id)
      console.info('[prepared-work] lease_starvation_recovery', {
        preparedJobId: job.id, tenantId: input.tenantId, priorAttempt: job.attempt,
        priorLeaseGeneration: job.lease_generation, recoveredAt: now.toISOString(),
      })
    }
    return result
  }

  // The untracked envelope is the durable consumer receipt. Only the worker resolves
  // generation and runtime, and its successor keeps the normal current-generation key.
  async recordDoorDelivery(input: {
    tenantId: string
    workspaceKey: string
    operationId: string
    objectRefId: string
    sourceHash: string
    sourceVersion: number
    actorId: string
    budgetSource?: string
  }) {
    if (!this.db.isTransaction || getDatabaseTenantContext()?.userId !== input.actorId ||
        getDatabaseTenantContext()?.tenantId !== input.tenantId)
      throw new Error('KNOWLEDGE_DOOR_DELIVERY_SCOPE_INVALID')
    return this.ensure({
      tenantId: input.tenantId, objectRefId: input.objectRefId,
      sourceJobTable: 'atomic_unit_outbox', sourceJobId: input.operationId,
      lane: 'prepared.embedding', requirementKey: null, priorityClass: 'p0',
      maxAttempts: getPreparationLaneOperationalPolicy('prepared.embedding').retry.maxAttempts,
      jobVersion: DOOR_REPRESENTATION_DELIVERY,
      sourceHash: input.sourceHash, sourceVersion: input.sourceVersion,
      processingRevision: DOOR_REPRESENTATION_DELIVERY,
      idempotencyKey: [DOOR_REPRESENTATION_DELIVERY, input.workspaceKey, input.operationId, input.objectRefId].join(':'),
      metrics: {
        door_actor_id: input.actorId, door_workspace_key: input.workspaceKey,
        ...(input.budgetSource ? { budget_source_message_id: input.budgetSource } : {}),
      },
    })
  }

  async ensure(input: EnsurePreparedWorkInput): Promise<PreparedWorkEnvelopeV1> {
    if (input.jobVersion === CHAT_MEMORY_APPLY_VERSION) {
      const binding = requireChatMemoryApplyBinding(input.metrics?.memory_apply)
      if (!this.db.isTransaction) throw new Error('MEMORY_APPLY_HANDOFF_TRANSACTION_REQUIRED')
      if (input.lane !== 'prepared.atomic_unit' || input.requirementKey !== null ||
          input.sourceJobTable !== 'chat_turn' || input.sourceJobId !== binding.source.turnId ||
          input.tenantId !== binding.source.tenantId ||
          input.idempotencyKey !== chatMemoryApplyIdempotencyKey(input.tenantId, binding)) {
        throw new Error('MEMORY_APPLY_ENVELOPE_INVALID')
      }
    }
    const lane = resolvePreparationLane(input.lane)
    if (!lane) throw new Error(`Preparation lane is not registered: ${input.lane}`)
    const hasSourceVersion = input.sourceVersion != null
    const hasProcessingRevision = Boolean(input.processingRevision?.trim())
    if (hasSourceVersion !== hasProcessingRevision) {
      throw new Error(
        'Prepared work source version and processing revision must be provided together'
      )
    }
    if (
      input.sourceVersion != null &&
      (!Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 1)
    ) {
      throw new Error('Prepared work source version must be a positive safe integer')
    }
    const admissionPolicyRevision = input.admissionPolicyRevision?.trim() || null
    const admissionPolicyHash = input.admissionPolicyHash?.trim().toLowerCase() || null
    if (Boolean(admissionPolicyRevision) !== Boolean(admissionPolicyHash)) {
      throw new Error('Prepared work admission policy revision and hash must be provided together')
    }
    if (admissionPolicyHash && !/^[a-f0-9]{64}$/.test(admissionPolicyHash)) {
      throw new Error('Prepared work admission policy hash must be a SHA-256 hex digest')
    }

    // `requirementKey: null` is an explicit request for a generic/untracked
    // prepared job. Only an omitted key should infer the lane default.
    const requirementKey = Object.prototype.hasOwnProperty.call(input, 'requirementKey')
      ? input.requirementKey
      : inferPreparationRequirementForLane(input.lane)
    if (requirementKey && !lane.outputs.includes(requirementKey)) {
      throw new Error(`Preparation lane ${lane.id} does not produce ${requirementKey}`)
    }
    if (
      requirementKey &&
      !getPreparationRuntimeAdapter(
        lane.id,
        requirementKey,
        input.requirementVariant ?? input.jobVersion
      )
    ) {
      throw new Error(
        `Preparation lane ${lane.id} has no active executor for ${requirementKey}:${
          input.requirementVariant ?? input.jobVersion
        }`
      )
    }
    if (!requirementKey && !getPreparationRuntimeAdapter(lane.id, undefined, input.jobVersion)) {
      throw new Error(
        `Preparation lane ${lane.id} has no active executor for untracked variant:${input.jobVersion}`
      )
    }

    let existing = await this.db
      .selectFrom('prepared_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst()
    // Archive guard: a key whose terminal job was moved to prepared_job_archive is
    // still "existing" - it must never be re-created as a fresh pending job. Archived envelopes are
    // immutable history: no lane re-stamp and no reactivation (see the early return below).
    let existingIsArchived = false
    if (!existing) {
      const archived = await sql<PreparedJobTable>`
        SELECT id, tenant_id, object_ref_id, parent_broker_run_id, source_job_table, source_job_id, envelope_version,
          lane, source_hash, job_version, idempotency_key, priority_class, status, attempt, max_attempts, run_after,
          lease_owner, lease_until, lease_generation, trace_id, queue_job_id, error_json, metrics_json, created_at,
          updated_at, lane_registry_version, lane_registry_hash, lane_definition_version, requirement_id,
          source_version, processing_revision, admission_policy_revision, admission_policy_hash
        FROM public.prepared_job_archive
        WHERE tenant_id = ${input.tenantId}::uuid AND idempotency_key = ${input.idempotencyKey}
        LIMIT 1`.execute(this.db)
      if (archived.rows[0]) {
        existing = archived.rows[0] as typeof existing
        existingIsArchived = true
      }
    }
    if (existing) assertPreparedWorkIdentity(existing, input, lane.id)

    const requirement =
      input.objectRefId && requirementKey
        ? await this.requirements.ensureGeneration({
            tenantId: input.tenantId,
            objectRefId: input.objectRefId,
            profileKey: input.requirementProfileKey,
            requirementKey,
            laneId: lane.id,
            laneVariant: input.requirementVariant ?? input.jobVersion,
            priorityClass: input.priorityClass ?? 'p3',
            reason: `prepared_job:${lane.id}`,
            configVersion: input.configVersion ?? input.jobVersion,
            modelVersion: input.modelVersion,
            estimatedCostUnits: input.estimatedCostUnits,
            providerKey: input.providerKey,
            modelKey: input.modelKey,
            reactivateCancelled: input.reactivateCancelled,
            sourceVersion: input.sourceVersion ?? null,
            processingRevision: input.processingRevision ?? null,
            admissionPolicyRevision,
            admissionPolicyHash,
            dependencyKeys: input.requirementDependencyKeys,
          })
        : null

    // A new current requirement needs its own envelope when this key names retired history.
    // Keep the retired envelope immutable; retries of the new generation share one stable key.
    if (existing?.status === 'skipped' && existing.error_json?.code === 'PREPARED_WORK_RETIRED' &&
        requirement && existing.requirement_id !== requirement.id) {
      return this.ensure({ ...input, idempotencyKey: `${input.idempotencyKey}:requirement:${requirement.id}` })
    }

    const created = existing
      ? null
      : await this.db
          .insertInto('prepared_job')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            object_ref_id: input.objectRefId ?? null,
            parent_broker_run_id: input.parentBrokerRunId ?? null,
            source_job_table: input.sourceJobTable ?? null,
            source_job_id: input.sourceJobId ?? null,
            envelope_version: PREPARED_WORK_ENVELOPE_VERSION,
            lane: lane.id,
            lane_registry_version: PREPARATION_LANE_REGISTRY_VERSION,
            lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
            lane_definition_version: `${lane.id}@${lane.version}`,
            requirement_id: requirement?.id ?? null,
            source_hash: input.sourceHash,
            source_version: input.sourceVersion ?? null,
            processing_revision: input.processingRevision?.trim() || null,
            ...(admissionPolicyRevision === null
              ? {}
              : {
                  admission_policy_revision: admissionPolicyRevision,
                  admission_policy_hash: admissionPolicyHash,
                }),
            job_version: input.jobVersion,
            idempotency_key: input.idempotencyKey,
            priority_class: input.priorityClass ?? 'p3',
            status: 'pending',
            attempt: 0,
            max_attempts: input.maxAttempts ?? 3,
            lease_generation: '0',
            run_after: input.runAfter ?? new Date(),
            trace_id: input.traceId ?? null,
            metrics_json: jsonb(input.metrics ?? {}),
            created_at: new Date(),
            updated_at: new Date(),
          })
          .onConflict((conflict) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
          .returningAll()
          .executeTakeFirst()

    if (created) return toEnvelope(created)
    if (existing && existingIsArchived) return toEnvelope(existing)

    if (!existing) {
      existing = await this.db
        .selectFrom('prepared_job')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow()
      assertPreparedWorkIdentity(existing, input, lane.id)
    }

    // A retired envelope remains bound to its historical generation; ensure must not
    // rebind its terminal skip to a newly generated current requirement.
    const retired = existing.status === 'skipped' && existing.error_json?.code === 'PREPARED_WORK_RETIRED'
    if (!retired && (
      existing.lane !== lane.id ||
      existing.lane_registry_version !== PREPARATION_LANE_REGISTRY_VERSION ||
      existing.lane_registry_hash !== PREPARATION_LANE_REGISTRY_HASH ||
      existing.lane_definition_version !== `${lane.id}@${lane.version}` ||
      (requirement && !existing.requirement_id)
    )) {
      existing = await this.db
        .updateTable('prepared_job')
        .set({
          lane: lane.id,
          requirement_id: requirement?.id ?? existing.requirement_id,
          lane_registry_version: PREPARATION_LANE_REGISTRY_VERSION,
          lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
          lane_definition_version: `${lane.id}@${lane.version}`,
        })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', input.tenantId)
        .returningAll()
        .executeTakeFirstOrThrow()
    }
    if (
      input.reactivateCancelled &&
      existing.status === 'cancelled' &&
      requirement?.state === 'pending'
    ) {
      existing = await this.db
        .updateTable('prepared_job')
        .set({
          status: 'pending',
          parent_broker_run_id: input.parentBrokerRunId ?? null,
          run_after: input.runAfter ?? new Date(),
          lease_owner: null,
          lease_until: null,
          error_json: null,
          updated_at: new Date(),
        } as any)
        .where('id', '=', existing.id)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'cancelled')
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.requirements.markPending({
        tenantId: input.tenantId,
        preparedJobId: existing.id,
      })
    }
    if (requirement && existing.status === 'completed') {
      await this.requirements.markCompleted({
        tenantId: input.tenantId,
        preparedJobId: existing.id,
      })
    } else if (requirement && existing.status === 'skipped') {
      await this.requirements.markSkipped({
        tenantId: input.tenantId,
        preparedJobId: existing.id,
        reason: String(existing.error_json?.reason ?? 'legacy_skipped'),
        retirement: existing.error_json?.code === 'PREPARED_WORK_RETIRED',
      })
    } else if (requirement && existing.status === 'permanent_error') {
      await this.requirements.markFailed({
        tenantId: input.tenantId,
        preparedJobId: existing.id,
        retryScheduled: false,
        error: existing.error_json ?? { code: 'LEGACY_PREPARED_WORK_FAILED' },
      })
    }
    return toEnvelope(existing)
  }

  async claimForExternalJudgment(input: { tenantId: string; preparedJobId: string; workerId: string; leaseSeconds: number }): Promise<number | null> {
    const claimed = await this.db.updateTable('prepared_job').set({
      status: 'running', attempt: sql`attempt + 1`, lease_owner: input.workerId,
      lease_until: sql`clock_timestamp() + ${input.leaseSeconds} * interval '1 second'`,
      lease_generation: sql`lease_generation + 1`,
    }).where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId)
      .where('lane', '=', 'prepared.atomic_unit').where('job_version', '=', 'chat_memory_pass')
      .where(chatMemoryPassReady())
      .where('status', '=', 'pending').where('requirement_id', 'is', null)
      .returning('lease_generation').executeTakeFirst()
    return claimed?.lease_generation ?? null
  }

  async claim(input: ClaimPreparedWorkInput): Promise<PreparedWorkClaim> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== input.tenantId)
      throw new Error('POLICY_TENANT_MISMATCH')
    if (context?.isPlatformAdmin && !context.tenantId && !context.userId) {
      return runWithDatabaseTenantContext({ ...context, tenantId: input.tenantId }, () => this.claim(input))
    }
    const now = input.now ?? new Date()
    const leaseUntil = new Date(now.getTime() + input.leaseSeconds * 1000)
    await this.recoverExpired({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
      limit: 1,
      now,
    })
    const claimResult = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('prepared-work-admission-global', 0))`.execute(
        trx
      )
      const admission = await new PreparedWorkAdmissionService(trx).evaluate({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        now,
        enforceQueueLimits: true,
        tenantIds: input.tenantIds,
        lanes: input.lanes,
        ...(input.sourceCutoffAt ? { sourceCutoffAt: input.sourceCutoffAt } : {}),
      })
      if (!admission.admitted) return { claimed: null, admission }

      const claimed = await trx
        .updateTable('prepared_job')
        .set({
          status: 'running',
          metrics_json: sql`COALESCE(metrics_json, '{}'::jsonb) || jsonb_build_object('job_started_at', ${now.toISOString()}::text)`,
          attempt: sql`attempt + CASE WHEN ${unconsumedEmailPaidResult('prepared_job')} THEN 0 ELSE 1 END`,
          lease_owner: input.workerId,
          lease_until: sql`CASE WHEN job_version = ${CHAT_MEMORY_APPLY_VERSION}
            THEN clock_timestamp() + ${input.leaseSeconds} * interval '1 second' ELSE ${leaseUntil} END`,
          lease_generation: sql`lease_generation + 1`,
        } as any)
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where(chatMemoryPassReady())
        .where('status', 'in', ['pending', 'retry_scheduled'])
        .where('run_after', '<=', now)
        .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref AS retry_ref
          WHERE retry_ref.tenant_id = prepared_job.tenant_id AND retry_ref.id = prepared_job.object_ref_id
            AND (NOT ${preparedMailKnowledgeRetryAllowed('prepared_job', 'retry_ref')}
              OR NOT ${preparedMailKnowledgeCurrentSettings('prepared_job', 'retry_ref')}))`)
        .where(sql<boolean>`(prepared_job.job_version<>${ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION}
          OR ${preparedExplicitCorrection('prepared_job', input.sourceCutoffAt)})`)
        .$if(Boolean(input.sourceCutoffAt), (query) =>
          query.where(sql<boolean>`(
          NOT (prepared_job.lane = 'prepared.refresh'
            AND prepared_job.job_version = ${CONTACT_OVERVIEW_REFRESH_VERSION})
          OR ${preparedContactOverviewAfterCutoff(input.sourceCutoffAt!)}
        )`)
        )
        .where(
          sql<boolean>`(
            prepared_job.requirement_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM public.prepared_object_requirement AS current_requirement
              INNER JOIN public.object_ref AS current_object
                ON current_object.tenant_id = current_requirement.tenant_id
               AND current_object.id = current_requirement.object_ref_id
              WHERE current_requirement.tenant_id = prepared_job.tenant_id
                AND current_requirement.id = prepared_job.requirement_id
                AND current_requirement.is_current = TRUE
                AND current_requirement.source_hash = prepared_job.source_hash
                AND current_requirement.source_version IS NOT DISTINCT FROM prepared_job.source_version
                AND current_requirement.processing_revision IS NOT DISTINCT FROM prepared_job.processing_revision
                AND (to_jsonb(current_requirement) ->> 'admission_policy_revision')
                    IS NOT DISTINCT FROM
                    (to_jsonb(prepared_job) ->> 'admission_policy_revision')
                AND (to_jsonb(current_requirement) ->> 'admission_policy_hash')
                    IS NOT DISTINCT FROM
                    (to_jsonb(prepared_job) ->> 'admission_policy_hash')
                AND current_object.source_hash = prepared_job.source_hash
                AND (
                  prepared_job.source_version IS NULL
                  OR current_object.source_version = prepared_job.source_version
                )
                AND current_object.deleted_at IS NULL
                AND current_object.no_ai_usage = FALSE
            )
          )`
        )
        .returningAll()
        .executeTakeFirst()
      return { claimed, admission }
    })
    const claimed = claimResult.claimed

    if (!claimResult.admission.admitted) {
      const existing = await this.db
        .selectFrom('prepared_job')
        .selectAll()
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirst()
      return {
        claimed: false,
        reason:
          claimResult.admission.reason === 'interactive_capacity_reserved'
            ? 'interactive_reserved'
            : 'capacity',
        admissionReason: claimResult.admission.reason,
        envelope: existing ? toEnvelope(existing) : null,
        leaseUntil: existing?.lease_until ?? null,
      }
    }

    if (claimed) {
      await this.requirements.markRunning({
        tenantId: input.tenantId,
        preparedJobId: claimed.id,
      })
      return {
        claimed: true,
        reason: 'claimed',
        envelope: toEnvelope(claimed),
        leaseUntil: claimed.lease_until,
      }
    }

    const existing = await this.db
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    if (!existing) {
      return { claimed: false, reason: 'missing', envelope: null, leaseUntil: null }
    }

    if (!['pending', 'retry_scheduled'].includes(existing.status)) {
      return {
        claimed: false,
        reason: existing.status === 'running' ? 'leased' : 'terminal',
        envelope: toEnvelope(existing),
        leaseUntil: existing.lease_until,
      }
    }

    return {
      claimed: false,
      reason: 'not_due',
      envelope: toEnvelope(existing),
      leaseUntil: existing.lease_until,
    }
  }

  async extendLease(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    leaseSeconds: number
    now?: Date
    rejudgmentUnavailableSource?: true
  }): Promise<Date | null> {
    const extend = async (db: Kysely<Database>) => {
      const job = await db.selectFrom('prepared_job').select(['lane', 'job_version'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId).executeTakeFirst()
      const memoryApply = job?.lane === 'prepared.atomic_unit' && job.job_version === CHAT_MEMORY_APPLY_VERSION
      if (memoryApply && !(await lockChatMemoryApplyLease(db, input))) return null

      const ownedJob = db.selectFrom('prepared_job')
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
      const source = input.rejudgmentUnavailableSource
        ? sql<boolean>`(${untrackedMemoryRejudgment} AND NOT ${currentPreparedJobSource})`
        : currentPreparedJobSource
      const locked = await ownedJob.select('id').forUpdate().skipLocked().executeTakeFirst()
      if (!locked) {
        // The materializer renews under its own lock. Only the committed lease is visible here.
        const active = await ownedJob.select('lease_until')
          .where('lease_until', '>', sql<Date>`clock_timestamp()`)
          .where(source)
          .executeTakeFirst()
        return active?.lease_until ?? null
      }
      const leaseUntil = input.now && !memoryApply
        ? new Date(input.now.getTime() + input.leaseSeconds * 1000)
        : sql<Date>`clock_timestamp() + ${input.leaseSeconds} * interval '1 second'`
      const updated = await db
        .updateTable('prepared_job')
        .set({ lease_until: leaseUntil } as any)
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .where('lease_until', '>', sql<Date>`clock_timestamp()`)
        .where(source)
        .returning('lease_until')
        .executeTakeFirst()

      return updated?.lease_until ?? null
    }
    return this.db.isTransaction
      ? extend(this.db)
      : this.db.transaction().execute(extend)
  }

  async withChatMemoryApplyLease<T>(
    input: ChatMemoryApplyLease,
    commit: (trx: Kysely<Database>) => Promise<T>
  ): Promise<T> {
    const execute = async (trx: Kysely<Database>): Promise<T> => {
      if (!(await lockChatMemoryApplyLease(trx, input))) throw new Error('MEMORY_APPLY_LEASE_LOST')
      return commit(trx)
    }
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }

  async hasActiveLease(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    now?: Date
    executor?: Kysely<Database> | Transaction<Database>
    lockForPersistence?: boolean
    rejudgmentTerminalOutcome?: true
  }): Promise<boolean> {
    const db = input.executor ?? this.db
    let job: { lane: string; job_version: string } | undefined
    if (input.lockForPersistence) {
      job = await db.selectFrom('prepared_job').select(['lane', 'job_version'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId).executeTakeFirst()
      if (job?.lane === 'prepared.atomic_unit' && job.job_version === CHAT_MEMORY_APPLY_VERSION &&
          !(await lockChatMemoryApplyLease(db, input))) return false
    }
    let query = db
      .selectFrom('prepared_job')
      .select(['id', 'lease_until'])
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .where('lease_until', '>', input.now ?? new Date())
      .where(input.rejudgmentTerminalOutcome ? untrackedMemoryRejudgment : currentPreparedJobSource)
    if (input.lockForPersistence) query = query.forUpdate()
    const row = await query.executeTakeFirst()

    // Judge expiry after any lock wait, so only a still-live claim may be renewed at commit.
    if (row?.id && input.lockForPersistence && db.isTransaction && job?.job_version === 'chat_memory_pass' &&
        row.lease_until && new Date(row.lease_until).getTime() > Date.now())
      noteAdmittedChatMemoryPassLease(db, input)

    return Boolean(row?.id)
  }

  /**
   * Persist a successful processing slice and yield the same canonical job. Checkpoints contain
   * metadata only (source IDs/digests, span offsets, counts), never raw source/provider content.
   * `attempt` counts failed logical attempts plus the currently running attempt. A successful
   * slice refunds only its own claim increment; previous failures and max_attempts are untouched.
   * Lease generation and checkpoint version, never attempt, identify a continuation execution.
   * Existing repository transactions can call this operation without nesting a transaction.
   */
  async yieldCheckpoint(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    sourceHash: string
    sourceVersion: number | null
    processingRevision: string | null
    expectedCheckpointVersion: number
    metrics: Record<string, unknown>
    /** Keeps the job's place in the pickup order (default: now). */
    runAfter?: Date
  }): Promise<boolean> {
    if (
      !Number.isSafeInteger(input.expectedCheckpointVersion) ||
      input.expectedCheckpointVersion < 0
    ) {
      throw new Error('PREPARED_WORK_CHECKPOINT_VERSION_INVALID')
    }
    const execute = async (trx: Kysely<Database>): Promise<boolean> => {
      const job = await trx
        .selectFrom('prepared_job')
        .selectAll()
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .where('lease_until', '>', new Date())
        .where('source_hash', '=', input.sourceHash)
        .where(sql<boolean>`source_version IS NOT DISTINCT FROM ${input.sourceVersion}`)
        .where(sql<boolean>`processing_revision IS NOT DISTINCT FROM ${input.processingRevision}`)
        .executeTakeFirst()
      if (
        !job ||
        !job.object_ref_id ||
        (job.metrics_json.checkpoint_version ?? 0) !== input.expectedCheckpointVersion
      )
        return false
      // Canonical lock order: source, requirement, then job. Policy invalidation locks
      // requirement before job; taking the job first would invert that order and deadlock.
      // Callers in an existing transaction must enter before locking these rows themselves.
      const source = await trx
        .selectFrom('object_ref')
        .select(['source_hash', 'source_version', 'no_ai_usage', 'deleted_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', job.object_ref_id)
        .forShare()
        .executeTakeFirst()
      if (
        !source ||
        source.no_ai_usage ||
        source.deleted_at ||
        source.source_hash !== input.sourceHash ||
        (input.sourceVersion !== null &&
          String(source.source_version) !== String(input.sourceVersion))
      )
        return false
      if (job.requirement_id) {
        const requirement = await trx
          .selectFrom('prepared_object_requirement')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', job.requirement_id)
          .forUpdate()
          .executeTakeFirst()
        if (
          !requirement ||
          !requirement.is_current ||
          requirement.object_ref_id !== job.object_ref_id ||
          requirement.lane_id !== job.lane ||
          requirement.registry_hash !== job.lane_registry_hash ||
          requirement.source_hash !== job.source_hash ||
          String(requirement.source_version ?? '') !== String(job.source_version ?? '') ||
          requirement.processing_revision !== job.processing_revision ||
          (requirement.admission_policy_revision ?? null) !==
            (job.admission_policy_revision ?? null) ||
          (requirement.admission_policy_hash ?? null) !== (job.admission_policy_hash ?? null)
        )
          return false
      }
      const lockedJob = await trx
        .selectFrom('prepared_job')
        .select(['metrics_json'])
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .where('lease_until', '>', new Date())
        .where('source_hash', '=', input.sourceHash)
        .where('object_ref_id', '=', job.object_ref_id)
        .where(sql<boolean>`requirement_id IS NOT DISTINCT FROM ${job.requirement_id}`)
        .where(sql<boolean>`source_version IS NOT DISTINCT FROM ${input.sourceVersion}`)
        .where(sql<boolean>`processing_revision IS NOT DISTINCT FROM ${input.processingRevision}`)
        .where(
          sql<boolean>`admission_policy_revision IS NOT DISTINCT FROM ${job.admission_policy_revision ?? null}`
        )
        .where(
          sql<boolean>`admission_policy_hash IS NOT DISTINCT FROM ${job.admission_policy_hash ?? null}`
        )
        .forUpdate()
        .executeTakeFirst()
      if (
        !lockedJob ||
        (lockedJob.metrics_json.checkpoint_version ?? 0) !== input.expectedCheckpointVersion
      )
        return false
      const updated = await trx
        .updateTable('prepared_job')
        .set({
          status: 'pending',
          attempt: sql`GREATEST(attempt - 1, 0)`,
          run_after: input.runAfter ?? new Date(),
          lease_owner: null,
          lease_until: null,
          metrics_json: sql`prepared_job.metrics_json || ${jsonb({ ...input.metrics, source_complete: false, checkpoint_version: input.expectedCheckpointVersion + 1 })}`,
        } as any)
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .where('lease_until', '>', new Date())
        .returning('id')
        .executeTakeFirst()
      if (!updated) return false
      if (
        job.requirement_id &&
        !(await new PreparedObjectRequirementService(trx).markPending({
          tenantId: input.tenantId,
          preparedJobId: job.id,
        }))
      ) {
        throw new Error('PREPARED_WORK_CHECKPOINT_REQUIREMENT_FENCE_REJECTED')
      }
      return true
    }
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute)
  }

  async complete(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    metrics?: Record<string, unknown>
    rejudgmentTerminalOutcome?: true
  }): Promise<boolean> {
    if (
      !(await this.hasActiveLease({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        ...(input.rejudgmentTerminalOutcome ? { rejudgmentTerminalOutcome: true as const } : {}),
      }))
    ) {
      return false
    }
    const output = await this.verifyTrackedOutput({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
    })
    if (!output.verified) {
      await this.db
        .updateTable('prepared_job')
        .set({
          status: 'permanent_error',
          lease_owner: null,
          lease_until: null,
          error_json: jsonb({
            code: output.code,
            class: 'output_verification',
            retryable: false,
          }),
        } as any)
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', input.workerId)
        .where('lease_generation', '=', String(input.leaseGeneration))
        .where(sql<boolean>`(job_version <> ${CHAT_MEMORY_APPLY_VERSION} OR lease_until > clock_timestamp())`)
        .execute()
      return false
    }

    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'completed',
        lease_owner: null,
        lease_until: null,
        metrics_json: sql`prepared_job.metrics_json || ${jsonb(input.metrics ?? {})}`,
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .where(sql<boolean>`(job_version <> ${CHAT_MEMORY_APPLY_VERSION} OR lease_until > clock_timestamp())`)
      .where(input.rejudgmentTerminalOutcome
        ? sql<boolean>`(${untrackedMemoryRejudgment} AND lease_until > clock_timestamp())`
        : currentPreparedJobSource)
      .returning('id')
      .executeTakeFirst()

    return Boolean(updated?.id)
  }

  async completeUnclaimed(input: {
    tenantId: string
    preparedJobId: string
    metrics?: Record<string, unknown>
  }): Promise<boolean> {
    const eligible = await this.db
      .selectFrom('prepared_job')
      .select(['id', 'status'])
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', ['pending', 'retry_scheduled', 'completed'])
      .where(
        sql<boolean>`(
          prepared_job.object_ref_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM public.object_ref AS current_object
            WHERE current_object.tenant_id = prepared_job.tenant_id
              AND current_object.id = prepared_job.object_ref_id
              AND current_object.source_hash = prepared_job.source_hash
              AND (
                prepared_job.source_version IS NULL
                OR current_object.source_version = prepared_job.source_version
              )
              AND current_object.deleted_at IS NULL
              AND current_object.no_ai_usage = FALSE
          )
        )`
      )
      .executeTakeFirst()
    if (!eligible) return false
    if (eligible.status === 'completed') return true

    const output = await this.verifyTrackedOutput({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
    })
    if (!output.verified) {
      await this.db
        .updateTable('prepared_job')
        .set({
          status: 'permanent_error',
          error_json: jsonb({
            code: output.code,
            class: 'output_verification',
            retryable: false,
          }),
        } as any)
        .where('id', '=', input.preparedJobId)
        .where('tenant_id', '=', input.tenantId)
        .where('status', 'in', ['pending', 'retry_scheduled'])
        .execute()
      return false
    }

    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'completed',
        metrics_json: sql`prepared_job.metrics_json || ${jsonb(input.metrics ?? {})}`,
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', ['pending', 'retry_scheduled'])
      .where(
        sql<boolean>`(
          prepared_job.object_ref_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM public.object_ref AS current_object
            WHERE current_object.tenant_id = prepared_job.tenant_id
              AND current_object.id = prepared_job.object_ref_id
              AND current_object.source_hash = prepared_job.source_hash
              AND (
                prepared_job.source_version IS NULL
                OR current_object.source_version = prepared_job.source_version
              )
              AND current_object.deleted_at IS NULL
              AND current_object.no_ai_usage = FALSE
          )
        )`
      )
      .returning('id')
      .executeTakeFirst()

    return Boolean(updated?.id)
  }

  private async verifyTrackedOutput(input: {
    tenantId: string
    preparedJobId: string
  }): Promise<{ verified: boolean; code: string | null }> {
    const job = await this.db
      .selectFrom('prepared_job')
      .select('requirement_id')
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .executeTakeFirst()
    if (!job?.requirement_id) return { verified: true, code: null }

    const completion = await this.requirements.markCompleted(input)
    return {
      verified: completion.updated && completion.probe.verified,
      code: completion.probe.verified
        ? 'PREPARED_REQUIREMENT_TRANSITION_REJECTED'
        : completion.probe.code,
    }
  }

  /**
   * Releases a prepared-work claim before any source-side work starts. The
   * attempt is restored because this is a scheduling race, not an execution
   * attempt, and the lease-generation fence prevents another worker from
   * releasing a newer claim.
   */
  async releaseUnstartedClaim(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    reason: string
    runAfter?: Date
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'pending',
        attempt: sql`GREATEST(attempt - 1, 0)`,
        run_after: input.runAfter ?? new Date(),
        lease_owner: null,
        lease_until: null,
        metrics_json: sql`prepared_job.metrics_json || ${jsonb({
          released_unstarted_reason: input.reason,
          released_unstarted_at: new Date().toISOString(),
        })}`,
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .returning('id')
      .executeTakeFirst()

    if (!updated?.id) return false
    await this.requirements.markPending({
      tenantId: input.tenantId,
      preparedJobId: updated.id,
    })
    return true
  }

  /** A late successful response may arrive after ordinary expired-lease recovery. Resume
   * only its durable receipt, with a new normal claim and without another paid attempt. */
  async resumeRetainedPaidResult(input: {tenantId:string;preparedJobId:string;leaseGeneration:number}):Promise<void> {
    const resume=async(tx:Kysely<Database>)=>{
      const row=await tx.updateTable('prepared_job').set({status:'retry_scheduled',run_after:new Date(),
        error_json:jsonb({code:'EMAIL_SOURCE_INFRASTRUCTURE_WAITING',reason:'paid_result_retained'}),
        metrics_json:sql`metrics_json || ${jsonb({paid_result_resume_at:new Date().toISOString()})}`} as any)
        .where('tenant_id','=',input.tenantId).where('id','=',input.preparedJobId)
        .where('status','=','permanent_error').where('lease_generation','=',String(input.leaseGeneration))
        .where(sql<boolean>`error_json->>'code'='PREPARED_WORK_LEASE_EXPIRED'`)
        .where(unconsumedEmailPaidResult('prepared_job'))
        .where(sql<boolean>`EXISTS(SELECT 1 FROM object_ref source JOIN prepared_object_requirement req ON req.tenant_id=source.tenant_id
          AND req.object_ref_id=source.id WHERE source.tenant_id=prepared_job.tenant_id AND source.id=prepared_job.object_ref_id
          AND source.no_ai_usage=false AND source.deleted_at IS NULL AND source.source_hash=prepared_job.source_hash
          AND source.source_version=prepared_job.source_version AND req.id=prepared_job.requirement_id AND req.is_current)`)
        .returning('id').executeTakeFirst()
      if(row) await new PreparedObjectRequirementService(tx).markPending({tenantId:input.tenantId,preparedJobId:row.id})
    }
    if(this.db.isTransaction) await resume(this.db); else await this.db.transaction().execute(resume)
  }

  /** Source-only closure of old non-running attachment work; no model/claim authority. */
  async resolveAttachmentSource(input: {tenantId:string;preparedJobId:string;sourceId:string;cursorAt:Date;
    policyHash:string;sourceHash:string|null;sourceVersion:string|null;reason:string}):Promise<boolean> {
    const close = async (tx:Kysely<Database>)=>{
      const job=await tx.selectFrom('prepared_job').selectAll().where('tenant_id','=',input.tenantId)
        .where('id','=',input.preparedJobId).where('job_version','=','email-attachment-materialization.v1').forUpdate().executeTakeFirst()
      if(!job || !['pending','retry_scheduled','skipped'].includes(job.status) || job.metrics_json?.source_resolution) return false
      const source=await tx.selectFrom('object_ref').select('id').where('tenant_id','=',input.tenantId)
        .where('id','=',job.object_ref_id!).where('object_type','=','email_attachment').where('object_id','=',input.sourceId).executeTakeFirst()
      if(!source) throw new Error('ATTACHMENT_RESOLUTION_SOURCE_MISMATCH')
      if(job.status==='skipped' && job.error_json?.reason!=='stale_reprocess_required') return false
      await new SemanticSourceOutcomeStore(tx).record({tenantId:input.tenantId,sourceFamily:'email_attachment',
        sourceId:input.sourceId,cursorAt:input.cursorAt,policyHash:input.policyHash,sourceHash:input.sourceHash,
        sourceVersion:input.sourceVersion,outcome:'unavailable',reason:input.reason,preparedJobId:job.id})
      const resolution={schema:'sara.email-source-resolution.v1',source_id:input.sourceId,source_hash:input.sourceHash,
        source_version:input.sourceVersion,cursor_at:input.cursorAt.toISOString(),reason:input.reason,at:new Date().toISOString()}
      await tx.updateTable('prepared_job').set({status:'skipped',lease_owner:null,lease_until:null,
        ...(job.status!=='skipped'?{error_json:jsonb({reason:input.reason})}:{}),
        metrics_json:sql`metrics_json || ${jsonb({source_resolution:resolution})}`} as any)
        .where('tenant_id','=',input.tenantId).where('id','=',job.id).where('status','=',job.status).execute()
      if(job.status!=='skipped') await new PreparedObjectRequirementService(tx).markSkipped({tenantId:input.tenantId,preparedJobId:job.id,reason:input.reason})
      return true
    }
    return this.db.isTransaction ? close(this.db) : this.db.transaction().execute(close)
  }

  /** Separate, sealed rework authority. Old obsolete jobs remain history; only a newly
   * planned current target inherits the unused attempt, never a default fresh retry budget. */
  async grantCurrentEmailSourceRecovery(input: {tenantId:string;oldJobId:string;targetJobId:string;
    oldAttempt:number;oldMaxAttempts:number;sourceHash:string;sourceVersion:number;reportHash:string;authorizationRef:string;
    originalErrorCode:string;reportAt:Date}):Promise<void> {
    const actor=getDatabaseTenantContext()
    if(!this.db.isTransaction || actor?.tenantId!==input.tenantId || !actor.userId || actor.tenantRole!=='platform_worker' ||
      !input.authorizationRef.startsWith('/srv/sara/.coordination/outbox/devmaster-') || !/^[a-f0-9]{64}$/.test(input.reportHash)) throw new Error('RECOVERY54_AUTHORITY_REQUIRED')
    const old=await this.db.selectFrom('prepared_job').selectAll().where('tenant_id','=',input.tenantId)
      .where('id','=',input.oldJobId).forUpdate().executeTakeFirstOrThrow()
    const prior=await this.db.selectFrom('audit_activity').select('id').where('tenant_id','=',input.tenantId)
      .where('entity_id','=',input.oldJobId).where(sql<boolean>`detail->>'scope'='wissen27-rework54'`).executeTakeFirst()
    const paid=await this.db.selectFrom('ai_provider_attempt').select('id').where('tenant_id','=',input.tenantId)
      .where('job_id','=',old.id).where('started_at','>=',new Date(String((old.metrics_json?.operator_recovery as any)?.granted_at))).limit(1).executeTakeFirst()
    if(prior || paid || old.status!=='skipped' || old.error_json?.reason!=='requirement_obsolete' || old.attempt!==input.oldAttempt ||
      old.max_attempts!==input.oldMaxAttempts || old.id===input.targetJobId) throw new Error('RECOVERY54_OLD_STATE_DRIFT')
    const target=await this.db.selectFrom('prepared_job as job').innerJoin('prepared_object_requirement as req',join=>join
      .onRef('req.tenant_id','=','job.tenant_id').onRef('req.id','=','job.requirement_id'))
      .select(['job.id','job.status','job.attempt','job.created_at','job.source_hash','job.source_version','job.object_ref_id','req.is_current'])
      .where('job.tenant_id','=',input.tenantId).where('job.id','=',input.targetJobId).forUpdate('job').executeTakeFirstOrThrow()
    if(!target.is_current || target.object_ref_id!==old.object_ref_id || target.status!=='pending' || target.attempt!==0 ||
      target.created_at<input.reportAt || target.source_hash!==input.sourceHash || Number(target.source_version)!==input.sourceVersion) throw new Error('RECOVERY54_TARGET_NOT_NEW_CURRENT')
    const grant={scope:'wissen27-rework54',origin:'acceptance',test_actor:'lane:wissen',original_job_id:old.id,
      original_attempt:old.attempt,original_max_attempts:old.max_attempts,previous_error_code:input.originalErrorCode,
      authorization_note:input.authorizationRef,report_hash:input.reportHash,granted_at:new Date().toISOString()}
    await this.db.updateTable('prepared_job').set({attempt:old.attempt,max_attempts:old.attempt+1,
      metrics_json:sql`metrics_json || ${jsonb({operator_recovery:grant})}`} as any)
      .where('tenant_id','=',input.tenantId).where('id','=',target.id).where('status','=','pending').where('attempt','=',0).execute()
    await this.auditEmailRework({tenantId:input.tenantId,oldJobId:old.id,targetJobId:target.id,detail:grant})
  }

  async auditEmailRework(input:{tenantId:string;oldJobId:string;targetJobId:string|null;detail:Record<string,unknown>}):Promise<void> {
    const actor=getDatabaseTenantContext()
    if(!this.db.isTransaction || actor?.tenantId!==input.tenantId || !actor.userId || actor.tenantRole!=='platform_worker') throw new Error('RECOVERY54_AUTHORITY_REQUIRED')
    const prior=await this.db.selectFrom('audit_activity').select('id').where('tenant_id','=',input.tenantId).where('entity_id','=',input.oldJobId)
      .where(sql<boolean>`detail->>'scope'='wissen27-rework54'`).executeTakeFirst()
    if(prior) throw new Error('RECOVERY54_ALREADY_APPLIED')
    await this.db.insertInto('audit_activity').values({id:randomUUID(),tenant_id:input.tenantId,trace_id:randomUUID(),
      actor_type:'user',actor_id:actor.userId,source:'process_recovery_route',action:'update',status:'success',
      entity_type:'process_recovery',entity_id:input.oldJobId,parent_entity_type:input.targetJobId?'prepared_job':null,
      parent_entity_id:input.targetJobId,ip:null,user_agent:null,created_at:new Date(),
      detail:{...input.detail,scope:'wissen27-rework54',origin:'acceptance',test_actor:'lane:wissen',actor_kind:'lane'}}).execute()
  }

  /** Operator-only, manifest-bound email recovery. No route/tool exposes this grant. */
  async grantEmailSourceRecovery(input: {
    tenantId: string; authorizationRef: string; reportHash: string; testActor: string
    expected: readonly { id: string; sourceHash: string; sourceVersion: number;
      attempt: number; maxAttempts: number; errorCode: string }[]
  }): Promise<readonly string[]> {
    const actor = getDatabaseTenantContext()
    if (!this.db.isTransaction || actor?.tenantId !== input.tenantId || !actor.userId ||
        actor.tenantRole !== 'platform_worker' || !input.testActor ||
        !input.authorizationRef.startsWith('/srv/sara/.coordination/outbox/devmaster-') ||
        !/^[a-f0-9]{64}$/.test(input.reportHash) || !input.expected.length ||
        new Set(input.expected.map(row => row.id)).size !== input.expected.length) {
      throw new Error('EMAIL_SOURCE_RECOVERY_AUTHORITY_REQUIRED')
    }
    const allowed = new Set(['EMAIL_CANDIDATE_VALIDATION_REJECTED', 'EMAIL_EXTRACTION_COMPILER_FAILED',
      'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID', 'EMAIL_EXTRACTION_UNSUPPORTED_STATEMENT',
      'EMAIL_MATERIALIZATION_EXECUTION_FAILED', 'EMAIL_MATERIALIZATION_VALIDATION_FAILED',
      'PREPARED_WORK_LEASE_EXPIRED', 'EMAIL_ATTACHMENT_PREPARATION_UNAVAILABLE'])
    const rows = await this.db.selectFrom('prepared_job').selectAll()
      .where('tenant_id', '=', input.tenantId).where('id', 'in', input.expected.map(row => row.id)).execute()
    if (rows.length !== input.expected.length) throw new Error('EMAIL_SOURCE_RECOVERY_MANIFEST_DRIFT')
    // Preserve the canonical source -> requirement -> job lock order, bounded to the exact manifest.
    await this.db.selectFrom('object_ref').select('id').where('tenant_id', '=', input.tenantId)
      .where('id', 'in', rows.map(row => row.object_ref_id!).filter(Boolean)).orderBy('id').forUpdate().execute()
    await this.db.selectFrom('prepared_object_requirement').select('id').where('tenant_id', '=', input.tenantId)
      .where('id', 'in', rows.map(row => row.requirement_id!).filter(Boolean)).orderBy('id').forUpdate().execute()
    const locked = await this.db.selectFrom('prepared_job').selectAll().where('tenant_id', '=', input.tenantId)
      .where('id', 'in', input.expected.map(row => row.id)).orderBy('id').forUpdate().execute()
    const recovered: string[] = []
    for (const job of locked) {
      const expected = input.expected.find(row => row.id === job.id)!
      if (job.lane !== 'prepared.atomic_unit' ||
          !['email-message-materialization.v1', 'email-attachment-materialization.v1'].includes(job.job_version) ||
          job.status !== 'permanent_error' || !job.requirement_id || !job.object_ref_id ||
          !allowed.has(expected.errorCode) || job.error_json?.code !== expected.errorCode ||
          job.source_hash !== expected.sourceHash || Number(job.source_version) !== expected.sourceVersion ||
          job.attempt !== expected.attempt || job.max_attempts !== expected.maxAttempts ||
          (job.metrics_json?.operator_recovery as Record<string, unknown> | undefined)?.scope === 'wissen27') {
        throw new Error('EMAIL_SOURCE_RECOVERY_MANIFEST_DRIFT')
      }
      const grant = { scope: 'wissen27', origin: 'acceptance', test_actor: input.testActor,
        authorization_note: input.authorizationRef, report_hash: input.reportHash,
        original_attempt: job.attempt, original_max_attempts: job.max_attempts,
        previous_error_code: expected.errorCode, granted_at: new Date().toISOString() }
      const updated = await this.db.updateTable('prepared_job').set({
        status: 'pending', max_attempts: job.attempt + 1, run_after: new Date(),
        lease_owner: null, lease_until: null, error_json: null,
        metrics_json: sql`metrics_json || ${jsonb({ operator_recovery: grant })}`,
      } as any).where('tenant_id', '=', input.tenantId).where('id', '=', job.id)
        .where('status', '=', 'permanent_error').where('attempt', '=', job.attempt)
        .returning('id').executeTakeFirst()
      if (!updated) throw new Error('EMAIL_SOURCE_RECOVERY_MANIFEST_DRIFT')
      await this.requirements.markPending({ tenantId: input.tenantId, preparedJobId: job.id })
      await this.db.insertInto('audit_activity').values({
        id: randomUUID(), tenant_id: input.tenantId, trace_id: randomUUID(),
        actor_type: 'user', actor_id: actor.userId, source: 'process_recovery_route',
        action: 'update', status: 'success', entity_type: 'process_recovery', entity_id: job.id,
        parent_entity_type: null, parent_entity_id: null, ip: null, user_agent: null, created_at: new Date(),
        detail: { ...grant, actor_kind: 'lane', source_hash: job.source_hash,
          source_version: job.source_version, old_status: job.status, new_status: 'pending',
          permitted_attempts: 1, max_attempts: job.attempt + 1 },
      }).execute()
      recovered.push(job.id)
    }
    return recovered
  }

  /**
   * A policy skip is reversible when the source becomes eligible again. Other
   * skips, such as source-hash invalidation, remain terminal.
   */
  async reactivatePolicySkip(input: {
    tenantId: string
    preparedJobId: string
    reason: string
    runAfter?: Date
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'pending',
        run_after: input.runAfter ?? new Date(),
        error_json: null,
        metrics_json: sql`prepared_job.metrics_json || ${jsonb({
          policy_reactivated_reason: input.reason,
          policy_reactivated_at: new Date().toISOString(),
        })}`,
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'skipped')
      .where(sql`error_json ->> 'reason'`, '=', input.reason)
      .returning('id')
      .executeTakeFirst()

    if (!updated?.id) return false
    await this.requirements.markPending({
      tenantId: input.tenantId,
      preparedJobId: updated.id,
    })
    return true
  }

  async skip(input: { tenantId: string; preparedJobId: string; reason: string }): Promise<void> {
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'skipped',
        lease_owner: null,
        lease_until: null,
        error_json: jsonb({ reason: input.reason }),
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
      .returning('id')
      .executeTakeFirst()
    if (updated?.id) {
      await this.requirements.markSkipped({
        tenantId: input.tenantId,
        preparedJobId: updated.id,
        reason: input.reason,
      })
    }
  }

  async skipClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    reason: string
    code?: string
  }): Promise<boolean> {
    const now = new Date()
    const skip = this.db
      .updateTable('prepared_job')
      .set({
        status: 'skipped',
        lease_owner: null,
        lease_until: null,
        error_json: jsonb({ reason: input.reason, ...(input.code ? { code: input.code } : {}) }),
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .where('lease_until', '>', now)
      .returning(['id', 'tenant_id', 'lane', 'job_version', 'status', 'source_job_table', 'source_job_id',
        'metrics_json', 'lease_generation'])
    // Only the fenced UPDATE can nominate a run. Keep both changes in one
    // statement, even for callers without an enclosing transaction.
    const { rows: [updated] } = await sql<{ id: string }>`
      WITH skipped AS (${skip}), closed_memory_runs AS (
        ${settleMemoryPassRuns(sql`skipped`, now, true)}
      ) SELECT id FROM skipped
    `.execute(this.db)
    if (!updated?.id) return false
    await this.requirements.markSkipped({
      tenantId: input.tenantId,
      preparedJobId: updated.id,
      reason: input.reason,
    })
    return true
  }

  async fail(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    error: Record<string, unknown>
    retryAt?: Date | null
    /**
     * The original thrown value, when the lane still has it. Only used to recognise a refusal by
     * the tenant's AI budget (and the period end it reported); never stored.
     */
    cause?: unknown
  }): Promise<PreparedWorkStatus | null> {
    const existing = await this.db
      .selectFrom('prepared_job')
      .select([
        'attempt',
        'max_attempts',
        'lane',
        'job_version',
        'lane_registry_hash',
        'requirement_id',
        'metrics_json',
      ])
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst()

    if (!existing) return null

    // A refusal by the tenant's enforced AI budget made no provider call and says nothing about
    // the job. It is not an attempt: the job waits for the next budget period (finding F38).
    if (isPreparedWorkBudgetRefusal({ error: input.error, cause: input.cause })) {
      return this.holdForBudget({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        lane: existing.lane,
        jobVersion: existing.job_version,
        laneRegistryHash: existing.lane_registry_hash,
        tracked: existing.requirement_id !== null,
        sourceCode: typeof input.error.code === 'string' ? input.error.code : null,
        resumeHint: preparedWorkBudgetResumeHint(input.cause),
      })
    }

    // Same for a provider that refuses the stored key (quota, billing, rejected): the failure is
    // the key's, a person is notified, and the job waits without using an attempt (finding F49).
    const keyIssue = preparedWorkProviderKeyIssue(input.cause)
    if (keyIssue) {
      return this.holdForBudget({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        lane: existing.lane,
        jobVersion: existing.job_version,
        laneRegistryHash: existing.lane_registry_hash,
        tracked: existing.requirement_id !== null,
        sourceCode: keyIssue.reason,
        resumeHint: null,
        providerKey: { issue: keyIssue, waitCount: preparedWorkWaitCount(existing.metrics_json) },
      })
    }

    const classification =
      input.retryAt === undefined
        ? classifyPreparedWorkError({
            lane: existing.lane,
            attempt: existing.attempt,
            error: input.error,
          })
        : null
    const saved = existing.lane === 'prepared.atomic_unit' ? await this.db.selectFrom('prepared_job').select(unconsumedEmailPaidResult('prepared_job').as('ready'))
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.preparedJobId).executeTakeFirst() : undefined
    const effectiveRetryAt = saved?.ready ? new Date(Date.now()+1000) : input.retryAt === undefined ? classification?.retryAt : input.retryAt
    const retry = (saved?.ready || existing.attempt < existing.max_attempts) && effectiveRetryAt
    const status: PreparedWorkStatus = retry ? 'retry_scheduled' : 'permanent_error'
    const classifiedError = classification
      ? {
          ...input.error,
          class: classification.errorClass,
          retryable: classification.retryable,
          backoff_seconds: classification.backoffSeconds,
        }
      : input.error
    const settle = (db: Kysely<Database>) => db
      .updateTable('prepared_job')
      .set({
        status,
        run_after: retry ? effectiveRetryAt! : new Date(),
        lease_owner: null,
        lease_until: null,
        error_json: jsonb(classifiedError),
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .where(sql<boolean>`(job_version <> ${CHAT_MEMORY_APPLY_VERSION} OR lease_until > clock_timestamp())`)
      .returning('id')
      .executeTakeFirst()
    const settleMemoryPass = async (db: Kysely<Database>) => {
      const settled = await settle(db)
      if (settled?.id) await settleMemoryPassRuns(sql`(SELECT * FROM public.prepared_job
        WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.preparedJobId}::uuid)`, new Date()).execute(db)
      return settled
    }
    // A terminally failed pass and its run end in one transaction.
    const updated = status !== 'permanent_error' || existing.job_version !== 'chat_memory_pass'
      ? await settle(this.db)
      : this.db.isTransaction ? await settleMemoryPass(this.db)
        : await this.db.transaction().execute(settleMemoryPass)

    if (!updated?.id) return null
    await this.requirements.markFailed({
      tenantId: input.tenantId,
      preparedJobId: updated.id,
      retryScheduled: status === 'retry_scheduled',
      error: classifiedError,
    })
    return status
  }

  /**
   * Gives a claim back because the tenant's enforced AI budget refused the call. The attempt the
   * claim counted is refunded, the job waits (`retry_scheduled`) until the refusing budget period
   * ends, and the row says why: `error_json.code = 'AI_BUDGET_EXHAUSTED'` with `waiting_until`,
   * mirrored in `metrics_json.waiting_reason`. Waiting jobs of the same kind are moved to the same
   * moment so they are not claimed one by one for the same refusal. Fenced like `fail`.
   */
  private async holdForBudget(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    lane: string
    jobVersion: string
    laneRegistryHash: string
    tracked: boolean
    sourceCode: string | null
    resumeHint: Date | null
    /** Set for a provider-key hold; the resume time is then the ladder or the provider's hint. */
    providerKey?: { issue: Pick<ProviderKeyIssue, 'retryAfterMs'>; waitCount: number }
  }): Promise<PreparedWorkStatus | null> {
    const now = new Date()
    const reason = input.providerKey
      ? PREPARED_WORK_PROVIDER_KEY_WAITING_REASON
      : PREPARED_WORK_BUDGET_WAITING_REASON
    const waitCount = (input.providerKey?.waitCount ?? 0) + 1
    const resumeAt = input.providerKey
      ? preparedWorkProviderKeyResumeAt(now, input.providerKey.waitCount, input.providerKey.issue)
      : await resolvePreparedWorkBudgetResumeAt(this.db, {
          tenantId: input.tenantId,
          now,
          hint: input.resumeHint,
        })
    const error = preparedWorkBudgetHoldError({
      resumeAt,
      now,
      sourceCode: input.sourceCode,
      reason,
    })
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'retry_scheduled',
        attempt: sql`GREATEST(attempt - 1, 0)`,
        run_after: resumeAt,
        lease_owner: null,
        lease_until: null,
        error_json: jsonb(error),
        metrics_json: sql`prepared_job.metrics_json || ${jsonb(
          preparedWorkBudgetHoldMetrics({
            resumeAt,
            now,
            reason,
            ...(input.providerKey ? { waitCount } : {}),
          })
        )}`,
      } as any)
      .where('id', '=', input.preparedJobId)
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .where(sql<boolean>`(job_version <> ${CHAT_MEMORY_APPLY_VERSION} OR lease_until > clock_timestamp())`)
      .returning('id')
      .executeTakeFirst()

    if (!updated?.id) return null
    await this.requirements.markFailed({
      tenantId: input.tenantId,
      preparedJobId: updated.id,
      retryScheduled: true,
      error,
    })
    try {
      await deferPreparedWorkBudgetSiblings(this.db, {
        tenantId: input.tenantId,
        preparedJobId: updated.id,
        lane: input.lane,
        laneRegistryHash: input.laneRegistryHash,
        jobVersion: input.jobVersion,
        tracked: input.tracked,
        resumeAt,
        now,
        reason,
      })
    } catch (siblingError) {
      // The held job is settled; siblings that were not moved are parked when they are refused.
      console.error(
        `[prepared-work] budget hold could not defer waiting jobs: lane=${input.lane} ` +
          `reason=${siblingError instanceof Error ? siblingError.name : 'unknown'}`
      )
    }
    console.warn(
      `[prepared-work] ${reason}: prepared_job=${updated.id} lane=${input.lane} ` +
        `variant=${input.jobVersion} waiting_until=${resumeAt.toISOString()} attempt_counted=false`
    )
    return 'retry_scheduled'
  }

  async cancelByParentBrokerRun(input: {
    tenantId: string
    parentBrokerRunId: string
    reason: string
    limit?: number
  }): Promise<number> {
    const cancelled = await sql<{ id: string }>`
      WITH candidates AS (
        SELECT id
        FROM public.prepared_job
        WHERE tenant_id = ${input.tenantId}::uuid
          AND parent_broker_run_id = ${input.parentBrokerRunId}::uuid
          AND status IN ('pending', 'retry_scheduled', 'running')
        ORDER BY created_at ASC, id ASC
        LIMIT ${Math.max(1, Math.min(input.limit ?? 1000, 1000))}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE public.prepared_job AS job
      SET
        status = 'cancelled',
        lease_owner = NULL,
        lease_until = NULL,
        error_json = jsonb_build_object(
          'code', 'PREPARED_WORK_CANCELLED',
          'reason', ${input.reason},
          'cancelled_at', NOW()
        )
      FROM candidates
      WHERE job.id = candidates.id
      RETURNING job.id::text
    `.execute(this.db)
    for (const row of cancelled.rows) {
      await this.requirements.markCancelled({
        tenantId: input.tenantId,
        preparedJobId: row.id,
        reason: input.reason,
      })
    }
    return cancelled.rows.length
  }

  async cancel(input: {
    tenantId: string
    preparedJobId: string
    reason: string
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        status: 'cancelled',
        lease_owner: null,
        lease_until: null,
        error_json: jsonb({ code: 'PREPARED_WORK_CANCELLED', reason: input.reason }),
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
      .returning('id')
      .executeTakeFirst()
    if (!updated?.id) return false
    await this.requirements.markCancelled(input)
    return true
  }

  /** Housekeeping scope only: never authorizes a source claim or changes worker rollout. */
  async listRetirementTenantIds(): Promise<string[]> {
    const actor = getDatabaseTenantContext()
    if (!actor?.isPlatformAdmin || actor.tenantRole !== 'platform_worker' || actor.userId || actor.tenantId)
      throw new Error('PREPARED_HOUSEKEEPING_PLATFORM_CONTEXT_REQUIRED')
    // Some source ledgers intentionally have strict tenant-only RLS, even for a platform
    // worker. Ask only which tenants hold ledger rows; inspect/update each ledger
    // inside that tenant's worker context below.
    return listTenantsWithWork('prepared_retirement')
  }

  async retireObsoleteSources(input: { tenantId: string; limit: number; maxAgeDays: number }) {
    return retireObsoleteSourceJobs({ ...input, db: this.db })
  }

  /** Recover recorded metadata reasons in bounded pages; never invent a source outcome. */
  async repairMissingSkipReasons(input: { tenantId: string; limit: number }): Promise<number> {
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || actor.tenantId !== input.tenantId)
      throw new Error('POLICY_TENANT_MISMATCH')
    if (!Number.isSafeInteger(input.limit) || input.limit < 1)
      throw new Error('INVALID_RETIREMENT_BUDGET')
    // Keep attachment-history repair independent of the prepared-job marker.
    // A generation check prevents a concurrent eligible write from being lost.
    const state = await sql<{ generation: string; done: boolean }>`
      SELECT generation::text, done FROM public.prepared_skip_reason_repair_state
      WHERE tenant_id = ${input.tenantId}::uuid
    `.execute(this.db)
    const generation = state.rows[0]?.generation ?? '0'
    const result = state.rows[0]?.done ? { rows: [] as Array<{ id: string }> } : await sql<{ id: string }>`
      WITH locked AS MATERIALIZED (
        SELECT job.id, job.tenant_id, job.source_job_table, job.source_job_id,
          job.lane, job.metrics_json, job.error_json
        FROM public.prepared_job job
        WHERE job.tenant_id = ${input.tenantId}::uuid AND job.status = 'skipped'
          AND NULLIF(btrim(job.error_json->>'reason'), '') IS NULL
          AND (job.error_json IS NULL OR jsonb_typeof(job.error_json) IN ('object', 'null'))
        ORDER BY job.id LIMIT ${Math.min(input.limit, 500)} FOR UPDATE OF job SKIP LOCKED
      ), recovered AS (
        SELECT locked.id, locked.tenant_id,
          COALESCE(NULLIF(btrim(original.skip_reason), ''),
            CASE WHEN locked.lane = 'prepared.atomic_unit'
              AND locked.metrics_json->>'processing_outcome' = 'stale_reprocess_required'
              THEN 'stale_reprocess_required' END,
            NULLIF(btrim(locked.error_json->>'code'), ''),
            'Grund beim Import nicht übernommen') AS reason
        FROM locked LEFT JOIN public.object_enrichment_job original
          ON locked.source_job_table = 'object_enrichment_job'
          AND original.tenant_id = locked.tenant_id
          AND original.id = CASE
            WHEN locked.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN locked.source_job_id::uuid END
      )
      UPDATE public.prepared_job job
      SET error_json = COALESCE(NULLIF(job.error_json, 'null'::jsonb), '{}'::jsonb)
        || jsonb_build_object('reason', recovered.reason)
      FROM recovered WHERE job.id = recovered.id AND job.tenant_id = recovered.tenant_id
        AND job.tenant_id = ${input.tenantId}::uuid AND job.status = 'skipped'
        AND NULLIF(btrim(job.error_json->>'reason'), '') IS NULL
      RETURNING job.id::text
    `.execute(this.db)
    if (!state.rows[0]?.done && result.rows.length === 0) {
      // An ordinary visibility check sees rows skipped by SKIP LOCKED. A concurrent
      // eligible write increments generation in its transaction and wins over done.
      await sql`
        INSERT INTO public.prepared_skip_reason_repair_state (tenant_id, generation, done)
        SELECT ${input.tenantId}::uuid, 0, true
        WHERE NOT EXISTS (
          SELECT 1 FROM public.prepared_job job
          WHERE job.tenant_id = ${input.tenantId}::uuid AND job.status = 'skipped'
            AND NULLIF(btrim(job.error_json->>'reason'), '') IS NULL
            AND (job.error_json IS NULL OR jsonb_typeof(job.error_json) IN ('object', 'null'))
        )
        ON CONFLICT (tenant_id) DO UPDATE SET done = true
          WHERE public.prepared_skip_reason_repair_state.generation = ${generation}::bigint
      `.execute(this.db)
    }
    const remaining = input.limit - result.rows.length
    const attachments = remaining > 0 && actor.tenantRole === 'tenant_worker' && !actor.userId && !actor.isPlatformAdmin
      ? await repairMissingAttachmentHistoryReasons({ db: this.db, tenantId: input.tenantId, limit: remaining })
      : 0
    return result.rows.length + attachments
  }

  /** Metadata-only retirement; source visibility is never treated as proof of deletion. */
  async retireObsolete(input: {
    tenantId?: string
    maxAgeDays: number
    limit: number
    now?: Date
    sourceCutoffAt?: Date
    apply: boolean
    /** Cursor advances over every open metadata row, including healthy rows. */
    scanCursor?: string
  }): Promise<{
    retired: Array<{ id: string; tenantId: string; reason: string; keeperId?: string }>
    hasMore: boolean
    counts: Record<string, number>
    countsScope: 'page'
    scanHasMore: boolean
    nextScanCursor: string | null
    diagnostics: { open: number | null; activeLease: number | null; unknownSource: number | null }
  }> {
    const context = getDatabaseTenantContext()
    if (input.tenantId !== undefined && !input.tenantId.trim()) throw new Error('POLICY_TENANT_REQUIRED')
    if (input.tenantId && context?.tenantId && input.tenantId !== context.tenantId)
      throw new Error('POLICY_TENANT_MISMATCH')
    const tenantId = input.tenantId ?? context?.tenantId
    if (!tenantId && !context?.isPlatformAdmin) throw new Error('POLICY_TENANT_REQUIRED')
    if (tenantId && context?.isPlatformAdmin && !context.tenantId && !context.userId)
      return runWithDatabaseTenantContext({ ...context, tenantId }, () => this.retireObsolete({ ...input, tenantId }))
    if (!Number.isFinite(input.maxAgeDays) || input.maxAgeDays <= 0 ||
        !Number.isSafeInteger(input.limit) || input.limit < 1) throw new Error('INVALID_RETIREMENT_BUDGET')
    const now = input.now ?? new Date()
    const oldest = new Date(now.getTime() - input.maxAgeDays * 86_400_000)
    const scope = tenantId ? sql`AND job.tenant_id = ${tenantId}::uuid` : sql``
    const cutoffReason = input.sourceCutoffAt
      ? sql`WHEN job.created_at < ${input.sourceCutoffAt}
          AND NOT (${preparedMailKnowledgeWork('job', 'source')}
            OR ${preparedChatSourceIndexWork('job', 'source')}) THEN 'before_demo_cutoff'`
      : sql``
    const cursor = input.scanCursor ? sql`AND job.id > ${input.scanCursor}::uuid` : sql``
    // Split the exhaustive status/requirement branches so existing partial open-job indexes
    // remain usable. The page is bounded before any source/RLS or duplicate work.
    const classifier = sql`
      /* named_plan:prepared_scan_sources_v1 */ WITH scan_sources AS MATERIALIZED (
        (SELECT job.* FROM public.prepared_job job
          WHERE job.requirement_id IS NULL AND job.status IN ('pending', 'retry_scheduled') ${scope} ${cursor}
          ORDER BY job.id LIMIT ${input.limit + 1})
        UNION ALL
        (SELECT job.* FROM public.prepared_job job
          WHERE job.requirement_id IS NOT NULL AND job.status IN ('pending', 'retry_scheduled') ${scope} ${cursor}
          ORDER BY job.id LIMIT ${input.limit + 1})
        UNION ALL
        (SELECT job.* FROM public.prepared_job job
          WHERE job.status = 'running' ${scope} ${cursor}
          ORDER BY job.id LIMIT ${input.limit + 1})
      ), scanned AS MATERIALIZED (
        SELECT * FROM scan_sources ORDER BY id LIMIT ${input.limit + 1}
      ), scan_page AS MATERIALIZED (
        SELECT * FROM scanned ORDER BY id LIMIT ${input.limit}
      ), identity_jobs AS MATERIALIZED (
        SELECT * FROM scan_page
        UNION ALL
        SELECT keeper.* FROM public.prepared_job keeper
        JOIN (SELECT DISTINCT tenant_id, requirement_id FROM scan_page WHERE requirement_id IS NOT NULL) target
          ON target.tenant_id = keeper.tenant_id AND target.requirement_id = keeper.requirement_id
        WHERE keeper.status IN ('pending', 'retry_scheduled', 'running')
          AND NOT EXISTS (SELECT 1 FROM scan_page page WHERE page.id = keeper.id)
        UNION ALL
        SELECT keeper.* FROM public.prepared_job keeper
        JOIN (SELECT DISTINCT tenant_id, source_job_id FROM scan_page
          WHERE requirement_id IS NULL AND lane = 'prepared.refresh'
            AND job_version = ${CONTACT_OVERVIEW_REFRESH_VERSION}
            AND source_job_table = 'contact_overview_projection') target
          ON target.tenant_id = keeper.tenant_id AND target.source_job_id = keeper.source_job_id
        WHERE keeper.requirement_id IS NULL AND keeper.lane = 'prepared.refresh'
          AND keeper.job_version = ${CONTACT_OVERVIEW_REFRESH_VERSION}
          AND keeper.source_job_table = 'contact_overview_projection'
          AND keeper.status IN ('pending', 'retry_scheduled', 'running')
          AND NOT EXISTS (SELECT 1 FROM scan_page page WHERE page.id = keeper.id)
      ), base AS MATERIALIZED (
        SELECT job.*,
          ((job.status IN ('pending', 'retry_scheduled') AND (job.lease_until IS NULL OR job.lease_until <= ${now}))
            OR (job.status = 'running' AND job.lease_until IS NOT NULL AND job.lease_until < ${now})) AS may_retire,
          (job.object_ref_id IS NOT NULL AND source.id IS NULL) AS unknown_source,
          CASE
            ${cutoffReason}
            WHEN EXISTS (
              SELECT 1 FROM public.asset_processing_jobs cancelled_source
              WHERE job.source_job_table='asset_processing_jobs'
                AND cancelled_source.tenant_id=job.tenant_id
                AND cancelled_source.id=CASE WHEN job.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN job.source_job_id::uuid END
                AND cancelled_source.job_type IN (${sql.join(PRESERVED_ASSET_JOB_TYPES)})
                AND cancelled_source.last_error->>'code'='ASSET_JOB_CANCELLED_BY_USER'
            ) THEN 'source_cancelled_by_user'
            WHEN EXISTS (
              SELECT 1 FROM public.asset_processing_jobs retired_source
              WHERE job.source_job_table='asset_processing_jobs'
                AND retired_source.tenant_id=job.tenant_id
                AND retired_source.id=CASE WHEN job.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN job.source_job_id::uuid END
                AND retired_source.status='skipped'
                AND retired_source.last_error->>'code'='OBSOLETE_WORK_RETIRED'
            ) OR EXISTS (
              SELECT 1 FROM public.object_enrichment_job retired_source
              WHERE job.source_job_table='object_enrichment_job'
                AND retired_source.tenant_id=job.tenant_id
                AND retired_source.id=CASE WHEN job.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN job.source_job_id::uuid END
                AND retired_source.status='skipped'
                AND retired_source.error->>'code'='OBSOLETE_WORK_RETIRED'
            ) THEN 'requirement_obsolete'
            WHEN source.deleted_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM public.email_message mail
              WHERE source.object_type = 'email_message' AND mail.tenant_id = job.tenant_id
                AND mail.id = source.object_id AND mail.deleted_at IS NOT NULL
            ) OR EXISTS (
              SELECT 1 FROM public.asset_processing_jobs source_job
              JOIN public.assets asset ON asset.tenant_id = source_job.tenant_id AND asset.id = source_job.asset_id
              JOIN public.asset_versions version ON version.id = source_job.asset_version_id AND version.asset_id = asset.id
              WHERE job.source_job_table = 'asset_processing_jobs'
                AND source_job.tenant_id = job.tenant_id AND source_job.id = CASE
                  WHEN job.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN job.source_job_id::uuid END
                AND (asset.deleted_at IS NOT NULL OR version.deleted_at IS NOT NULL)
            ) THEN 'source_deleted'
            WHEN requirement.id IS NOT NULL AND (
              requirement.is_current IS FALSE
              OR requirement.lane_id IS DISTINCT FROM job.lane
              OR requirement.lane_version IS DISTINCT FROM job.lane_definition_version
              OR requirement.registry_version IS DISTINCT FROM job.lane_registry_version
              OR requirement.object_ref_id IS DISTINCT FROM job.object_ref_id
              OR requirement.source_hash IS DISTINCT FROM job.source_hash
              OR requirement.source_version IS DISTINCT FROM job.source_version
              OR requirement.processing_revision IS DISTINCT FROM job.processing_revision
              OR requirement.admission_policy_revision IS DISTINCT FROM job.admission_policy_revision
              OR requirement.admission_policy_hash IS DISTINCT FROM job.admission_policy_hash
              OR requirement.registry_hash IS DISTINCT FROM job.lane_registry_hash
              OR job.lane_registry_hash <> ${PREPARATION_LANE_REGISTRY_HASH}
              OR (source.id IS NOT NULL AND (source.source_hash IS DISTINCT FROM job.source_hash
                OR (job.source_version IS NOT NULL AND source.source_version IS DISTINCT FROM job.source_version)))
            ) THEN 'requirement_obsolete'
            WHEN job.status IN ('pending', 'retry_scheduled') AND job.lane = 'prepared.embedding'
              AND job.job_version = 'prepared-embedding.v1' AND source.object_type = 'asset'
              AND ${mailFileModelWindowExpired({ tenantId: sql`job.tenant_id`, assetId: sql`source.object_id` })}
              THEN 'mail_model_window_expired'
            WHEN job.attempt >= job.max_attempts AND NOT ${unconsumedEmailPaidResult('job')} THEN 'attempts_exhausted'
            -- An unfinished current chat source index is still needed for history search.
            -- This is source indexing only, never historical chat knowledge extraction.
            -- Deletion, obsolete generations and exhausted attempts were checked above.
            WHEN job.created_at < ${oldest} AND NOT COALESCE((
              ${preparedChatSourceIndexWork('job', 'source')}
              AND requirement.profile_key = 'base' AND requirement.is_current = TRUE
              AND requirement.policy_status = 'allowed'
            ), FALSE) AND NOT EXISTS (
              SELECT 1 FROM public.asset_processing_jobs preserved_source
              WHERE job.source_job_table = 'asset_processing_jobs'
                AND preserved_source.tenant_id = job.tenant_id
                AND preserved_source.id = CASE
                  WHEN job.source_job_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN job.source_job_id::uuid END
                AND preserved_source.job_type IN (${sql.join(PRESERVED_ASSET_JOB_TYPES)})
            ) THEN 'max_age_exceeded'
          END AS base_reason
        FROM identity_jobs job
        LEFT JOIN public.object_ref source ON source.tenant_id = job.tenant_id AND source.id = job.object_ref_id
        LEFT JOIN public.prepared_object_requirement requirement
          ON requirement.tenant_id = job.tenant_id AND requirement.id = job.requirement_id
      ), duplicate_targets AS MATERIALIZED (
        SELECT id, first_value(id) OVER (
          PARTITION BY tenant_id, lane, requirement_id, object_ref_id, source_hash, source_version,
            processing_revision, admission_policy_revision, admission_policy_hash, job_version,
            lane_registry_version, lane_registry_hash, lane_definition_version, parent_broker_run_id,
            source_job_table, source_job_id, metrics_json
          ORDER BY CASE WHEN status = 'running' AND lease_until > ${now} THEN 0 ELSE 1 END,
            created_at, id
        ) AS keeper_id
        FROM base
        WHERE base_reason IS NULL AND NOT (status = 'running' AND lease_until IS NULL)
          AND (requirement_id IS NOT NULL OR (
            lane = 'prepared.refresh' AND job_version = ${CONTACT_OVERVIEW_REFRESH_VERSION}
            AND source_job_table = 'contact_overview_projection'
            AND source_job_id IS NOT NULL AND metrics_json->>'projection_id' = source_job_id
            AND metrics_json->>'revision' ~ '^[1-9][0-9]*$'
          ))
      ), classified AS NOT MATERIALIZED (
        SELECT job.*, COALESCE(job.base_reason,
          CASE WHEN duplicate.keeper_id <> job.id THEN 'duplicate_complete_target' END) AS reason,
          CASE WHEN duplicate.keeper_id <> job.id THEN duplicate.keeper_id END AS keeper_id
        FROM base job JOIN scan_page page ON page.id = job.id
        LEFT JOIN duplicate_targets duplicate ON duplicate.id = job.id
      )`
    type Candidate = { id: string; tenant_id: string; reason: string; keeper_id: string | null }
    const inspect = async (db: Kysely<Database> | Transaction<Database>) => {
      const result = await sql<{ candidates: Candidate[]; counts: Record<string, number>; scan_has_more: boolean; next_scan_cursor: string | null; diagnostics: {
        open: number; activeLease: number; unknownSource: number } }>`
        ${classifier}
        SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'tenant_id', tenant_id,
          'reason', reason, 'keeper_id', keeper_id) ORDER BY id)
          FROM classified WHERE may_retire AND reason IS NOT NULL), '[]'::jsonb) AS candidates,
          (SELECT count(*) FROM scanned) > ${input.limit} AS scan_has_more,
          CASE WHEN (SELECT count(*) FROM scanned) > ${input.limit}
            THEN (SELECT id::text FROM scan_page ORDER BY id DESC LIMIT 1) END AS next_scan_cursor,
          COALESCE((SELECT jsonb_object_agg(reason, amount) FROM (
            SELECT reason, count(*)::integer amount FROM classified
            WHERE may_retire AND reason IS NOT NULL GROUP BY reason) totals), '{}'::jsonb) AS counts,
          jsonb_build_object('open', count(*), 'activeLease', count(*) FILTER (WHERE lease_until > ${now}),
            'unknownSource', count(*) FILTER (WHERE unknown_source)) AS diagnostics
        FROM classified
      `.execute(db)
      return result.rows[0]!
    }
    const metadata = (rows: Candidate[]) => rows.map(row => ({ id: row.id, tenantId: row.tenant_id,
      reason: row.reason, ...(row.keeper_id ? { keeperId: row.keeper_id } : {}) }))
    if (!input.apply) {
      const view = await inspect(this.db)
      return { retired: metadata(view.candidates), hasMore: view.scan_has_more, scanHasMore: view.scan_has_more,
        nextScanCursor: view.next_scan_cursor, counts: view.counts, countsScope: 'page', diagnostics: view.diagnostics }
    }
    return this.db.transaction().execute(async trx => {
      const changed = await sql<{ retired: Candidate[]; scan_has_more: boolean; next_scan_cursor: string | null; scanned_count: number }>`
        ${classifier}, locked AS MATERIALIZED (
          SELECT job.id, job.tenant_id, job.status, job.lease_generation, job.lease_until, job.created_at, job.updated_at,
            candidate.reason, candidate.keeper_id
          FROM public.prepared_job job JOIN classified candidate ON candidate.id = job.id AND candidate.tenant_id = job.tenant_id
          WHERE candidate.may_retire AND candidate.reason IS NOT NULL
            AND job.updated_at IS NOT DISTINCT FROM candidate.updated_at
          ORDER BY job.created_at, job.id LIMIT ${input.limit + 1} FOR UPDATE OF job SKIP LOCKED
        ), selected AS MATERIALIZED (
          SELECT * FROM locked ORDER BY created_at, id LIMIT ${input.limit}
        ), keeper_locks AS MATERIALIZED (
          SELECT keeper.id FROM public.prepared_job keeper JOIN selected ON selected.keeper_id = keeper.id AND selected.tenant_id = keeper.tenant_id
          JOIN base proven ON proven.id = keeper.id AND proven.tenant_id = keeper.tenant_id
            AND proven.base_reason IS NULL AND keeper.updated_at IS NOT DISTINCT FROM proven.updated_at
          WHERE keeper.status IN ('pending', 'retry_scheduled', 'running')
          FOR UPDATE OF keeper SKIP LOCKED
        ), updated AS (
        UPDATE public.prepared_job job SET status = 'skipped', lease_owner = NULL, lease_until = NULL,
          error_json = jsonb_build_object('code', 'PREPARED_WORK_RETIRED', 'reason', locked.reason,
            'retired_at', ${now.toISOString()}::text, 'keeper_id', locked.keeper_id, 'max_age_days', ${input.maxAgeDays}::numeric),
          updated_at = ${now}
        FROM selected locked WHERE job.id = locked.id AND job.tenant_id = locked.tenant_id
          AND job.status = locked.status AND job.lease_generation = locked.lease_generation
          AND job.updated_at IS NOT DISTINCT FROM locked.updated_at
          AND job.lease_until IS NOT DISTINCT FROM locked.lease_until
          AND ((job.status IN ('pending', 'retry_scheduled') AND (job.lease_until IS NULL OR job.lease_until <= ${now}))
            OR (job.status = 'running' AND job.lease_until IS NOT NULL AND job.lease_until < ${now}))
          AND (locked.keeper_id IS NULL OR EXISTS (SELECT 1 FROM keeper_locks WHERE keeper_locks.id = locked.keeper_id))
        RETURNING job.id::text, job.tenant_id::text, locked.reason, locked.keeper_id::text
        ) SELECT COALESCE((SELECT jsonb_agg(updated) FROM updated), '[]'::jsonb) AS retired,
          (SELECT count(*) FROM scanned) > ${input.limit} AS scan_has_more,
          CASE WHEN (SELECT count(*) FROM scanned) > ${input.limit}
            THEN (SELECT id::text FROM scan_page ORDER BY id DESC LIMIT 1) END AS next_scan_cursor,
          (SELECT count(*)::integer FROM scan_page) AS scanned_count
      `.execute(trx)
      const rows = changed.rows[0]!.retired
      const requirements = new PreparedObjectRequirementService(trx)
      const counts: Record<string, number> = {}
      for (const row of rows) {
        await requirements.markSkipped({ tenantId: row.tenant_id,
          preparedJobId: row.id, reason: row.reason, retirement: true })
        counts[row.reason] = (counts[row.reason] ?? 0) + 1
      }
      return { retired: metadata(rows), hasMore: changed.rows[0]!.scan_has_more,
        scanHasMore: changed.rows[0]!.scan_has_more, nextScanCursor: changed.rows[0]!.next_scan_cursor,
        counts, countsScope: 'page', diagnostics: { open: changed.rows[0]!.scanned_count, activeLease: null, unknownSource: null } }
    })
  }

  async recoverExpired(input: {
    tenantId?: string | null
    preparedJobId?: string | null
    lanes?: string[]
    limit: number
    now?: Date
    /** Demo's immutable source arrival boundary; omitted in App/Dev. */
    sourceCutoffAt?: Date
  }): Promise<Array<{ id: string; status: PreparedWorkStatus }>> {
    const context = getDatabaseTenantContext()
    if (input.tenantId && context?.tenantId && context.tenantId !== input.tenantId)
      throw new Error('POLICY_TENANT_MISMATCH')
    if (input.sourceCutoffAt && input.tenantId && context?.isPlatformAdmin && !context.tenantId && !context.userId) {
      return runWithDatabaseTenantContext({ ...context, tenantId: input.tenantId }, () => this.recoverExpired(input))
    }
    const now = input.now ?? new Date()
    const tenantPredicate = input.tenantId
      ? sql`AND job.tenant_id = ${input.tenantId}::uuid`
      : sql``
    const preparedJobPredicate = input.preparedJobId
      ? sql`AND job.id = ${input.preparedJobId}::uuid`
      : sql``
    const canonicalLanes = (input.lanes ?? []).map(
      (lane) => resolvePreparationLane(lane)?.id ?? lane
    )
    const lanePredicate = canonicalLanes.length
      ? sql`AND job.lane IN (${sql.join(canonicalLanes.map((lane) => sql`${lane}`))})`
      : sql``
    // Read only the caller-visible source. Missing/withdrawn work is cancelled, never replayed.
    const processableAssetSource = sql`EXISTS (
      SELECT 1 FROM public.asset_processing_jobs AS source_job
      JOIN public.assets AS asset ON asset.id = source_job.asset_id
        AND asset.tenant_id = source_job.tenant_id
      JOIN public.asset_versions AS version ON version.id = source_job.asset_version_id
        AND version.asset_id = asset.id
      WHERE source_job.tenant_id = job.tenant_id
        AND source_job.id::text = job.source_job_id
        AND (source_job.status IN ('pending', 'running')
          OR (source_job.status = 'failed' AND source_job.attempts < source_job.max_attempts))
        AND asset.deleted_at IS NULL AND asset.no_ai_usage IS NOT TRUE
        AND (asset.work_capture_id IS NULL OR asset.processing_authorized_at IS NOT NULL)
        AND version.deleted_at IS NULL
    )`
    const sourceUnprocessable = sql`(job.source_job_table = 'asset_processing_jobs'
      AND NOT ${processableAssetSource})`
    const uuidPattern = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    const memoryPassMetadata = sql`job.metrics_json -> 'memory_pass'`
    const boundMemoryRun = sql`memory_run.tenant_id = job.tenant_id
      AND memory_run.session_id::text = ${memoryPassMetadata} ->> 'session_id'
      AND memory_run.lease_generation = job.lease_generation
      AND memory_run.scope_kind = 'chat_memory_pass'
      AND memory_run.tool_scope_snapshot_json ->> 'prepared_job_id' = job.id::text
      AND memory_run.tool_scope_snapshot_json ->> 'source_run_id' = ${memoryPassMetadata} ->> 'source_run_id'
      AND (memory_run.lease_owner IS NULL OR memory_run.lease_expires_at IS NULL
        OR memory_run.lease_expires_at <= ${now})`
    const openMemoryRun = sql`memory_run.finished_at IS NULL AND memory_run.chat_turn_id IS NULL`
    // Close withdrawn sources in Demo maintenance without widening the execution cutoff.
    const withdrawnMemoryRunPredicate = input.sourceCutoffAt
      ? sql`OR (
            ${openMemoryRun}
            AND job.source_job_id ~ ${uuidPattern}
            AND NOT EXISTS (
              SELECT 1 FROM public.chat_turn AS source_turn
              WHERE source_turn.tenant_id = job.tenant_id
                AND source_turn.id = CASE WHEN job.source_job_id ~ ${uuidPattern}
                  THEN job.source_job_id::uuid END
            )
          )`
      : sql``
    // Parked runs can have finished_at, so only terminal stop reasons allow job-only settlement.
    const memoryRunMaintenanceJoin = sql`LEFT JOIN LATERAL (
      SELECT memory_run.finished_at IS NOT NULL AS already_terminal,
        CASE WHEN memory_run.finished_at IS NULL THEN memory_run.id END AS withdrawn_run_id
      FROM public.agent_session_run AS memory_run
      WHERE job.lane = 'prepared.atomic_unit'
        AND job.job_version = 'chat_memory_pass'
        AND job.source_job_table = 'chat_turn'
        AND memory_run.id = CASE WHEN ${memoryPassMetadata} ->> 'pass_run_id' ~ ${uuidPattern}
          THEN (${memoryPassMetadata} ->> 'pass_run_id')::uuid END
        AND ${boundMemoryRun}
        AND (
          (memory_run.finished_at IS NOT NULL
            AND memory_run.stop_reason IN ('abandoned', 'memory_pass_completed', 'memory_pass_failed', 'memory_pass_skipped')
            AND (memory_run.chat_turn_id IS NULL OR memory_run.chat_turn_id::text = job.source_job_id))
          ${withdrawnMemoryRunPredicate}
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.ai_provider_attempt AS attempt
          WHERE attempt.tenant_id = memory_run.tenant_id AND attempt.run_id = memory_run.id::text
            AND NOT EXISTS (
              SELECT 1 FROM public.ai_provider_attempt_outcome AS outcome
              WHERE outcome.tenant_id = attempt.tenant_id AND outcome.attempt_id = attempt.id
            )
        )
    ) AS memory_maintenance ON TRUE`
    const sourceCutoffPredicate = input.sourceCutoffAt
      ? sql`AND (
          memory_maintenance.already_terminal
          OR memory_maintenance.withdrawn_run_id IS NOT NULL
          OR EXISTS (
            SELECT 1
            FROM public.object_ref AS source_ref
            WHERE source_ref.tenant_id = job.tenant_id
              AND source_ref.id = job.object_ref_id
              AND (${preparedSourceArrivedAfter(input.sourceCutoffAt, 'source_ref')}
                OR ${preparedMailKnowledgeWork('job', 'source_ref')}
                OR ${preparedChatSourceIndexWork('job', 'source_ref')})
          )
          -- The object-wiki lane's arrival is the reader's request (the job row), not the page
          -- subject's creation; same rule as untracked discovery in PreparedLaneExecutionService.
          OR (
            job.lane = 'prepared.object_wiki'
            AND job.created_at > ${input.sourceCutoffAt}
            AND EXISTS (
              SELECT 1
              FROM public.object_ref AS subject_ref
              WHERE subject_ref.tenant_id = job.tenant_id
                AND subject_ref.id = job.object_ref_id
                AND subject_ref.deleted_at IS NULL
            )
          )
          OR (
            job.source_job_table = 'asset_processing_jobs'
            AND (
              EXISTS (
                SELECT 1 FROM public.asset_processing_jobs AS source_job
                JOIN public.asset_versions AS version ON version.id = source_job.asset_version_id
                WHERE source_job.tenant_id = job.tenant_id
                  AND source_job.id::text = job.source_job_id
                  AND source_job.created_at > ${input.sourceCutoffAt}
              )
              -- Object-ref-free private work can be terminalized from its envelope metadata.
              -- This branch cannot admit old/hidden content to execution.
              OR (job.created_at > ${input.sourceCutoffAt} AND ${sourceUnprocessable})
            )
          )
          OR ${preparedContactOverviewAfterCutoff(input.sourceCutoffAt, 'job')}
          OR ${chatMemoryPassSourceAfterCutoff(input.sourceCutoffAt, 'job')}
          OR ${chatMemoryApplySourceAfterCutoff(input.sourceCutoffAt, 'job')}
          OR ${preparedExplicitCorrection('job', input.sourceCutoffAt)}
          OR ${preparedAtomicRelinkMergeAfterCutoff(input.sourceCutoffAt, 'job')}
          OR (
            job.source_job_table = 'semantic_source_admission_checkpoint'
            AND EXISTS (
              SELECT 1
              FROM public.semantic_source_admission_checkpoint AS checkpoint
              WHERE checkpoint.tenant_id = job.tenant_id
                AND checkpoint.id::text = job.source_job_id
                AND (checkpoint.scan_floor_at >= ${input.sourceCutoffAt} OR ${mailKnowledgePolicyCheckpoint()})
            )
          )
        )`
      : sql``
    const result = await sql<{
      id: string
      tenant_id: string
      status: PreparedWorkStatus
      error_code: string
    }>`
      WITH candidates AS (
        SELECT job.id, job.tenant_id, job.lease_generation, job.attempt, job.max_attempts, job.metrics_json,
          ${unconsumedEmailPaidResult('job')} AS paid_result_ready,
          CASE WHEN job.lane = 'prepared.atomic_unit'
            AND job.job_version IN ('email-message-materialization.v1', 'email-attachment-materialization.v1')
            AND job.metrics_json -> 'operator_recovery' ->> 'scope' IN ('wissen27','wissen27-rework54')
            AND job.metrics_json -> 'operator_recovery' ->> 'original_attempt' ~ '^[0-9]+$'
            AND job.metrics_json -> 'operator_recovery' ->> 'granted_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
          THEN job.attempt = (job.metrics_json -> 'operator_recovery' ->> 'original_attempt')::integer + 1
            AND NOT EXISTS (SELECT 1 FROM public.ai_provider_attempt provider_attempt
              WHERE provider_attempt.tenant_id = job.tenant_id AND provider_attempt.job_id = job.id::text
                AND provider_attempt.started_at >= (job.metrics_json -> 'operator_recovery' ->> 'granted_at')::timestamptz)
          ELSE FALSE END AS unspent_email_recovery,
          ${sourceUnprocessable} AS source_unprocessable,
          memory_maintenance.already_terminal AS memory_run_already_terminal,
          memory_maintenance.withdrawn_run_id
        FROM public.prepared_job AS job
        ${memoryRunMaintenanceJoin}
        WHERE job.status = 'running'
          AND job.lease_until IS NOT NULL
          AND job.lease_until < ${now}
          ${tenantPredicate}
          ${preparedJobPredicate}
          ${lanePredicate}
          ${sourceCutoffPredicate}
        ORDER BY job.lease_until ASC, job.updated_at ASC, job.id ASC
        LIMIT ${input.limit}
        FOR UPDATE OF job SKIP LOCKED
      )
      ${input.sourceCutoffAt ? sql`, closed_memory_runs AS (
        UPDATE public.agent_session_run AS memory_run
        SET finished_at = ${now}, updated_at = ${now}, stop_reason = 'memory_pass_skipped',
          decision_state_after = 'done_candidate', lease_owner = NULL, lease_expires_at = NULL
        FROM candidates AS job
        WHERE memory_run.id = job.withdrawn_run_id AND ${boundMemoryRun} AND ${openMemoryRun}
        RETURNING memory_run.id, memory_run.tenant_id
      )` : sql``}, recovered AS (
      UPDATE public.prepared_job AS job
      SET
        status = CASE
          WHEN candidates.memory_run_already_terminal THEN 'cancelled'
          ${input.sourceCutoffAt ? sql`WHEN closed_memory_runs.id IS NOT NULL THEN 'cancelled'` : sql``}
          WHEN candidates.source_unprocessable THEN 'cancelled'
          WHEN candidates.unspent_email_recovery THEN 'retry_scheduled'
          WHEN COALESCE((candidates.metrics_json ->> 'legacy_backfill')::boolean, FALSE) THEN 'permanent_error'
          WHEN candidates.paid_result_ready OR candidates.attempt < candidates.max_attempts THEN 'retry_scheduled'
          ELSE 'permanent_error'
        END,
        -- Only refund this unspent claim, never historical attempts or a started provider call.
        attempt = CASE WHEN candidates.unspent_email_recovery AND NOT COALESCE(candidates.source_unprocessable, FALSE)
          THEN job.attempt - 1 ELSE job.attempt END,
        metrics_json = CASE WHEN candidates.unspent_email_recovery AND NOT COALESCE(candidates.source_unprocessable, FALSE)
          THEN job.metrics_json || jsonb_build_object('waiting_reason', 'EMAIL_SOURCE_INFRASTRUCTURE_WAITING',
            'unspent_lease_recovered_at', ${now.toISOString()}::text) ELSE job.metrics_json END,
        run_after = ${now},
        lease_owner = NULL,
        lease_until = NULL,
        error_json = jsonb_build_object(
          'code', CASE
            WHEN candidates.memory_run_already_terminal THEN 'MEMORY_PASS_RUN_ALREADY_TERMINAL'
            ${input.sourceCutoffAt ? sql`WHEN closed_memory_runs.id IS NOT NULL THEN 'MEMORY_PASS_SOURCE_WITHDRAWN'` : sql``}
            WHEN candidates.source_unprocessable THEN 'PREPARED_ASSET_SOURCE_NOT_PROCESSABLE'
            WHEN COALESCE((candidates.metrics_json ->> 'legacy_backfill')::boolean, FALSE)
              THEN 'PREPARED_WORK_LEGACY_LEASE_EXPIRED'
            ELSE 'PREPARED_WORK_LEASE_EXPIRED'
          END,
          'message', CASE
            WHEN candidates.memory_run_already_terminal THEN 'Memory pass already finished; work cancelled without replay.'
            ${input.sourceCutoffAt ? sql`WHEN closed_memory_runs.id IS NOT NULL THEN 'Chat turn was withdrawn; memory pass cancelled without replay.'` : sql``}
            WHEN candidates.source_unprocessable THEN 'Asset source is unavailable or no longer processable; work cancelled without replay.'
            WHEN COALESCE((candidates.metrics_json ->> 'legacy_backfill')::boolean, FALSE)
              THEN 'A legacy prepared-work lease expired and requires operator review before replay.'
            ELSE 'Prepared work lease expired before terminal completion.'
          END,
          'recovered_at', ${now.toISOString()}::text
        )
      FROM candidates
      ${input.sourceCutoffAt ? sql`LEFT JOIN closed_memory_runs
        ON closed_memory_runs.tenant_id = candidates.tenant_id AND closed_memory_runs.id = candidates.withdrawn_run_id` : sql``}
      WHERE job.id = candidates.id AND job.tenant_id = candidates.tenant_id AND job.status = 'running'
        ${input.sourceCutoffAt ? sql`AND (candidates.withdrawn_run_id IS NULL OR closed_memory_runs.id IS NOT NULL)` : sql``}
      RETURNING job.*
      ), failed_memory_runs AS (
        ${settleMemoryPassRuns(sql`recovered`, now)}
      )
      SELECT id::text, tenant_id::text, status::text, error_json ->> 'code' AS error_code FROM recovered
    `.execute(this.db)

    for (const row of result.rows) {
      if (row.status === 'cancelled') {
        await this.requirements.markCancelled({
          tenantId: row.tenant_id,
          preparedJobId: row.id,
          reason: row.error_code,
        })
        continue
      }
      await this.requirements.markFailed({
        tenantId: row.tenant_id,
        preparedJobId: row.id,
        retryScheduled: row.status === 'retry_scheduled',
        error: { code: 'PREPARED_WORK_LEASE_EXPIRED' },
      })
    }
    return result.rows.map(({ id, status }) => ({ id, status }))
  }
}
