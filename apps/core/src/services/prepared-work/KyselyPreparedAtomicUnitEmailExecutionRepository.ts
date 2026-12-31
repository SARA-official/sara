import { unconsumedEmailPaidResult } from './PreparedEmailPaidResultStore'
import { SemanticSourceOutcomeStore } from '../semantic-memory/admission/SemanticSourceOutcomeStore'
import { emailAtomicUnitPolicyCompatible } from './EmailAtomicUnitSettingsPolicyCompatibility'
import { configuredPreparedLeaseSeconds } from './PreparedAtomicUnitChatMaterializationPipelineService'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../config/database'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import type { EmailSemanticSourceFamily } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import {
  emailProcessingOutcomeFingerprint,
  normalizeEmailSettlement,
  readExactEmailThreadGeneration,
} from './PreparedAtomicUnitEmailExecutionMapping'
import {
  PREPARED_WORK_BUDGET_WAITING_REASON,
  PREPARED_WORK_PROVIDER_KEY_WAITING_REASON,
  PREPARED_WORK_SOURCE_WAITING_REASON,
  PREPARED_WORK_ROLLOUT_WAITING_REASON,
  PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON,
  deferPreparedWorkBudgetSiblings,
  preparedWorkProviderKeyResumeAt,
  preparedWorkBudgetHoldError,
  preparedWorkBudgetHoldMetrics,
  preparedWorkHoldBackoff,
  preparedWorkWaitCount,
  resolvePreparedWorkBudgetResumeAt,
} from './PreparedWorkBudgetHold'
import type {
  PreparedAtomicUnitEmailMaterializationLease,
  PreparedAtomicUnitEmailOutcomeCompletionInput,
  PreparedAtomicUnitEmailOutcomeCompletionPort,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const MAX_SAFE_COUNT = 1_000_000_000
const CONTENT_SAFE_CODE = /^[A-Z0-9_]{1,64}$/
/** How long an extraction job waits for its mail's segments before it fails for good. */
const SOURCE_WAIT_LIMIT_MS = 24 * 60 * 60 * 1000

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

/** Atomically settles the exact Prepared Work lease and its current semantic requirement. */
export class KyselyPreparedAtomicUnitEmailExecutionRepository implements PreparedAtomicUnitEmailOutcomeCompletionPort {
  constructor(private readonly db: Kysely<Database>) {}

  /** Fence the short EMAIL write before candidate work. Preserve source -> requirement ->
   * job lock order used by the canonical yielding checkpoint. No paid work belongs here. */
  async fenceMaterialization(lease: PreparedAtomicUnitEmailMaterializationLease): Promise<void> {
    if (!this.db.isTransaction) throw new Error('EMAIL_MATERIALIZATION_TRANSACTION_REQUIRED')
    const identity = await this.db.selectFrom('prepared_job')
      .select(['object_ref_id', 'requirement_id'])
      .where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId)
      .where('lane', '=', 'prepared.atomic_unit').executeTakeFirst()
    if (!identity?.object_ref_id || !identity.requirement_id) {
      throw new Error('PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED')
    }
    const source = await this.db.selectFrom('object_ref').select('id')
      .where('tenant_id', '=', lease.tenantId).where('id', '=', identity.object_ref_id)
      .where('object_type', 'in', ['email_message', 'email_thread', 'email_attachment'])
      .forUpdate().executeTakeFirst()
    const requirement = await this.db.selectFrom('prepared_object_requirement').select('id')
      .where('tenant_id', '=', lease.tenantId).where('id', '=', identity.requirement_id)
      .where('object_ref_id', '=', identity.object_ref_id).where('is_current', '=', true)
      .forUpdate().executeTakeFirst()
    const job = await this.db.updateTable('prepared_job')
      .set({ lease_until: sql<Date>`clock_timestamp() + ${configuredPreparedLeaseSeconds()} * interval '1 second'` })
      .where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId)
      .where('object_ref_id', '=', identity.object_ref_id)
      .where('requirement_id', '=', identity.requirement_id)
      .where('lane', '=', 'prepared.atomic_unit').where('status', '=', 'running')
      .where('lease_owner', '=', lease.workerId)
      .where('lease_generation', '=', String(lease.leaseGeneration))
      .where('lease_until', '>', sql<Date>`clock_timestamp()`)
      .returning('id').executeTakeFirst()
    if (!source || !requirement || !job) {
      throw new Error('PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED')
    }
    // Full generation, policy and current-evidence checks still run in this snapshot,
    // and complete() applies its existing exact settlement fence again at the end.
  }

  async complete(input: PreparedAtomicUnitEmailOutcomeCompletionInput) {
    validateCompletionInput(input)
    try {
      const settle = async (trx: Transaction<Database>) => {
        const now = new Date()
        const query = trx
          .selectFrom('prepared_job as job')
          .innerJoin('prepared_object_requirement as requirement', (join) =>
            join
              .onRef('requirement.tenant_id', '=', 'job.tenant_id')
              .onRef('requirement.id', '=', 'job.requirement_id')
          )
          .innerJoin('object_ref as object', (join) =>
            join
              .onRef('object.tenant_id', '=', 'job.tenant_id')
              .onRef('object.id', '=', 'job.object_ref_id')
          )
          .select([
            'job.id',
            'job.requirement_id',
            'job.object_ref_id',
            'job.source_job_table',
            'job.source_job_id',
            'job.source_hash',
            'job.source_version',
            'job.processing_revision',
            'job.admission_policy_revision',
            'job.admission_policy_hash',
            'job.job_version',
            'job.lane_registry_hash',
            'job.attempt',
            'job.max_attempts',
            'job.metrics_json',
            'job.created_at',
            'requirement.requirement_key',
            'requirement.lane_id',
            'requirement.lane_variant',
            'requirement.input_fingerprint',
            'requirement.is_current',
            'requirement.source_hash as requirement_source_hash',
            'requirement.source_version as requirement_source_version',
            'requirement.processing_revision as requirement_processing_revision',
            'requirement.admission_policy_revision as requirement_admission_policy_revision',
            'requirement.admission_policy_hash as requirement_admission_policy_hash',
            'requirement.registry_hash',
            'object.object_type',
            'object.object_id',
            'object.updated_at as object_updated_at',
            'object.source_hash as object_source_hash',
            'object.source_version as object_source_version',
            'object.deleted_at',
            'object.no_ai_usage',
          ])
          .where('job.id', '=', input.preparedJobId)
          .where('job.tenant_id', '=', input.tenantId)
          .where('job.lane', '=', 'prepared.atomic_unit')
          .where('job.status', '=', 'running')
          .where('job.lease_owner', '=', input.workerId)
          .where('job.lease_generation', '=', String(input.leaseGeneration))
          .where('job.lease_until', '>', now)
        // The canonical checkpoint locks source -> requirement -> job; do not acquire
        // the legacy joined lock first on a yielding execution.
        const row =
          input.outcome === 'partial'
            ? await query.executeTakeFirst()
            : await query.forUpdate().executeTakeFirst()
        if (!row) return { accepted: false as const }
        const currentIdentity = settlementIdentityIsCurrent(row)
        const staleClaim =
          input.outcome === 'stale_reprocess_required' && settlementClaimIdentityIsValid(row)
        if (!currentIdentity && !staleClaim) return { accepted: false as const }

        // A job that has waited a day for its source no longer waits: it gets the terminal
        // failure a missing source used to be at once (finding F50).
        const sourceWaitExpired =
          input.budgetHold?.reason === PREPARED_WORK_SOURCE_WAITING_REASON &&
          now.getTime() - new Date(row.created_at).getTime() > SOURCE_WAIT_LIMIT_MS
        if (sourceWaitExpired) {
          input = {
            ...input,
            outcome: 'failed_terminal',
            failure: { code: 'EMAIL_PREPARED_SOURCE_UNAVAILABLE', class: 'validation' },
            budgetHold: undefined,
          }
        }
        const normalized = normalizeEmailSettlement(input, row.attempt, row.max_attempts)
        const admission = await createSemanticSourceAdmissionService(
          trx as unknown as Kysely<Database>
        ).read({ tenantId: input.tenantId, objectRefId: row.object_ref_id! })
        const admissionCurrent = Boolean(
          admission?.admitted &&
          admission.applicable &&
          admission.sourceFamily === row.object_type &&
          admission.object.objectRefId === row.object_ref_id &&
          admission.object.objectType === row.object_type &&
          admission.object.objectId === row.object_id &&
          admission.object.sourceHash === row.source_hash &&
          admission.object.sourceVersion === String(row.source_version) &&
          row.admission_policy_revision !== null && row.admission_policy_hash !== null &&
          // Identical to readCurrentFence before extraction: settings-only bookkeeping
          // revisions do not invalidate an otherwise still-admitted source generation.
          await emailAtomicUnitPolicyCompatible(trx as unknown as Kysely<Database>, {
            tenantId: input.tenantId, sourceFamily: row.object_type,
            policyRevision: row.admission_policy_revision,
            policyHash: row.admission_policy_hash, current: admission,
          })
        )
        if (
          !staleClaim &&
          (normalized.outcome === 'blocked_policy'
            ? admissionCurrent && !row.deleted_at && !row.no_ai_usage
            : !admissionCurrent || row.deleted_at || row.no_ai_usage)
        ) {
          return { accepted: false as const }
        }

        const previousMetrics = row.metrics_json as Record<string, unknown> | null
        const priorOutcomes = previousMetrics?.replacement_outcomes
        const partitionOutcomes = input.metrics.replacement_outcomes
        // The settlement and checkpoint both merge by JSON key. Keep all committed partitions.
        const settlementMetrics = Array.isArray(priorOutcomes) && Array.isArray(partitionOutcomes)
          ? { ...input.metrics, replacement_outcomes: [...priorOutcomes, ...partitionOutcomes] }
          : input.metrics
        if (input.outcome === 'partial') {
          const expectedCheckpointVersion = Number(previousMetrics?.checkpoint_version ?? 0)
          const accepted = await new PreparedWorkLedgerService(
            trx as unknown as Kysely<Database>
          ).yieldCheckpoint({
            tenantId: input.tenantId,
            preparedJobId: input.preparedJobId,
            workerId: input.workerId,
            leaseGeneration: input.leaseGeneration,
            sourceHash: row.source_hash,
            sourceVersion: row.source_version,
            processingRevision: row.processing_revision,
            expectedCheckpointVersion,
            metrics: { ...settlementMetrics, error_code: input.metrics.error_code ?? null,
              extraction_progress: input.continuation },
          })
          if (accepted) await sql`UPDATE prepared_email_paid_result SET consumed_at=clock_timestamp()
            WHERE tenant_id=${input.tenantId}::uuid AND prepared_job_id=${input.preparedJobId}::uuid AND consumed_at IS NULL`.execute(trx)
          return accepted
            ? { accepted: true as const, outcome: 'partial' as const }
            : { accepted: false as const }
        }

        const threadGeneration =
          !staleClaim &&
          row.object_type === 'email_thread' &&
          ['completed', 'permanent_error', 'skipped'].includes(normalized.jobStatus)
            ? await readExactEmailThreadGeneration(trx, {
                tenantId: input.tenantId,
                threadObjectId: row.object_id,
                threadObjectRefId: row.object_ref_id!,
                expectedSourceHash: row.source_hash,
                expectedSourceVersion: String(row.source_version),
              })
            : null
        if (
          !staleClaim &&
          row.object_type === 'email_thread' &&
          ['completed', 'permanent_error', 'skipped'].includes(normalized.jobStatus) &&
          !threadGeneration
        ) {
          return { accepted: false as const }
        }

        const requirementValues = requirementSettlementValues(input, normalized, now)
        const requirement =
          staleClaim && !row.is_current
            ? { id: row.requirement_id! }
            : await trx
                .updateTable('prepared_object_requirement')
                .set(requirementValues as never)
                .where('tenant_id', '=', input.tenantId)
                .where('id', '=', row.requirement_id!)
                .where('is_current', '=', true)
                .where('input_fingerprint', '=', row.input_fingerprint)
                .where('registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
                .where('source_hash', '=', row.source_hash)
                .where(sql<boolean>`source_version IS NOT DISTINCT FROM ${row.source_version}`)
                .where(
                  sql<boolean>`processing_revision IS NOT DISTINCT FROM ${row.processing_revision}`
                )
                .where(
                  sql<boolean>`admission_policy_revision IS NOT DISTINCT FROM ${row.admission_policy_revision}`
                )
                .where(
                  sql<boolean>`admission_policy_hash IS NOT DISTINCT FROM ${row.admission_policy_hash}`
                )
                .returning('id')
                .executeTakeFirst()
        if (!requirement) return { accepted: false as const }

        // A budget refusal waits for the end of the refusing period and is not an attempt (F38).
        // Any hold: the job waits and the attempt is refunded. Only the time differs -- the end
        // of the refusing budget period, or the usual ladder over the holds so far.
        const holdReason = normalized.budgetHold
          ? (input.budgetHold?.reason ?? PREPARED_WORK_BUDGET_WAITING_REASON)
          : null
        const waitCount = preparedWorkWaitCount(row.metrics_json) + 1
        const budgetResumeAt =
          holdReason === null
            ? null
            : holdReason === PREPARED_WORK_BUDGET_WAITING_REASON
              ? await resolvePreparedWorkBudgetResumeAt(trx, {
                  tenantId: input.tenantId,
                  now,
                  hint: input.budgetHold?.resumeAt ?? null,
                })
              : holdReason === PREPARED_WORK_PROVIDER_KEY_WAITING_REASON
                ? preparedWorkProviderKeyResumeAt(now, waitCount - 1, {
                    retryAfterMs: input.budgetHold?.retryAfterMs ?? null,
                  })
                : (input.budgetHold?.resumeAt ?? preparedWorkHoldBackoff(now, waitCount - 1))
        const error = budgetResumeAt
          ? preparedWorkBudgetHoldError({
              resumeAt: budgetResumeAt,
              now,
              sourceCode: input.failure?.code ?? null,
              reason: holdReason!,
            })
          : normalized.failure
            ? {
                ...normalized.failure,
                retryable: normalized.retryScheduled,
              }
            : normalized.outcome === 'blocked_policy'
              ? { reason: 'POLICY_BLOCKED' }
              : normalized.outcome === 'stale_reprocess_required'
                ? { reason: 'stale_reprocess_required' }
                : null
        const metrics = {
          ...settlementMetrics,
          // A successful fenced settlement replaces the current diagnostic, including
          // a rejection left by a previous lease; never leave a stale stall in the (i).
          error_code: input.metrics.error_code ?? null,
          processing_outcome: normalized.outcome,
          ...(threadGeneration ? { thread_generation: threadGeneration } : {}),
          ...(budgetResumeAt
            ? preparedWorkBudgetHoldMetrics({
                resumeAt: budgetResumeAt,
                now,
                reason: holdReason!,
                waitCount,
              })
            : {}),
        }
        const job = await trx
          .updateTable('prepared_job')
          .set({
            status: normalized.jobStatus,
            ...(budgetResumeAt ? { attempt: sql`CASE WHEN ${unconsumedEmailPaidResult('prepared_job')} THEN attempt ELSE GREATEST(attempt - 1, 0) END` } : {}),
            run_after:
              budgetResumeAt ?? (normalized.retryScheduled ? retryAt(now, row.attempt) : now),
            lease_owner: null,
            lease_until: null,
            error_json: error ? jsonb(error) : null,
            metrics_json: sql`prepared_job.metrics_json || ${jsonb(metrics)}`,
          } as never)
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.preparedJobId)
          .where('status', '=', 'running')
          .where('lease_owner', '=', input.workerId)
          .where('lease_generation', '=', String(input.leaseGeneration))
          .where('lease_until', '>', now)
          .returning('id')
          .executeTakeFirst()
        if (!job) throw new EmailSettlementFenceLostError()
        const keepRejectedPaidResult = normalized.jobStatus === 'permanent_error' &&
          normalized.failure?.code === 'EMAIL_MATERIALIZATION_VALIDATION_FAILED'
        if (['completed','permanent_error','skipped'].includes(normalized.jobStatus) && !keepRejectedPaidResult) {
          await sql`UPDATE prepared_email_paid_result SET consumed_at=clock_timestamp()
            WHERE tenant_id=${input.tenantId}::uuid AND prepared_job_id=${input.preparedJobId}::uuid AND consumed_at IS NULL`.execute(trx)
        }
        if ((row.object_type === 'email_message' || row.object_type === 'email_attachment') &&
            (normalized.jobStatus === 'completed' || normalized.outcome === 'stale_reprocess_required')) {
          const abstention = typeof input.metrics.abstention_code === 'string' ? input.metrics.abstention_code : null
          const recovered = row.metrics_json?.operator_recovery as { origin?: string; test_actor?: string } | undefined
          await new SemanticSourceOutcomeStore(trx).record({
            tenantId: input.tenantId, sourceFamily: row.object_type, sourceId: row.object_id,
            cursorAt: row.object_updated_at, policyHash: admission?.policyHash ?? row.admission_policy_hash!,
            sourceHash: row.source_hash, sourceVersion: String(row.source_version), preparedJobId: input.preparedJobId,
            outcome: normalized.outcome === 'stale_reprocess_required' ? 'superseded' :
              abstention ? 'abstained' : 'processed',
            reason: normalized.outcome === 'stale_reprocess_required' ? 'SOURCE_STATE_CHANGED' : abstention ?? 'SOURCE_PROCESSED',
            origin: recovered?.origin, testActor: recovered?.test_actor,
          })
        }
        return {
          accepted: true as const,
          outcome: normalized.outcome,
          // A spent budget and a refused key hit every waiting job of the kind alike; a mail
          // waiting for its own source says nothing about the others.
          ...(budgetResumeAt && holdReason !== PREPARED_WORK_SOURCE_WAITING_REASON &&
            holdReason !== PREPARED_WORK_ROLLOUT_WAITING_REASON && holdReason !== PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON
            ? {
                budgetHold: {
                  reason: holdReason!,
                  resumeAt: budgetResumeAt,
                  now,
                  lane: 'prepared.atomic_unit',
                  laneRegistryHash: row.lane_registry_hash,
                  jobVersion: row.job_version,
                },
              }
            : {}),
        }
      }
      const settled = this.db.isTransaction
        ? await settle(this.db as Transaction<Database>)
        : await this.db.transaction().setIsolationLevel('serializable').execute(settle)
      if (!settled.accepted) {
        // Transactional callers record only after rollback in the production factory.
        if (!this.db.isTransaction) await recordEmailCompletionFenceRejection(this.db, input)
        return settled
      }
      if ('budgetHold' in settled && settled.budgetHold) {
        // After the settlement, outside its serializable transaction: the other waiting email
        // jobs would each be claimed once only to be refused the same way.
        try {
          await deferPreparedWorkBudgetSiblings(this.db, {
            tenantId: input.tenantId,
            preparedJobId: input.preparedJobId,
            tracked: true,
            ...settled.budgetHold,
          })
        } catch {
          console.error('[prepared-work] budget hold could not defer waiting email jobs')
        }
        console.warn(
          `[prepared-work] ${settled.budgetHold.reason}: prepared_job=${input.preparedJobId} ` +
            `lane=prepared.atomic_unit variant=${settled.budgetHold.jobVersion} ` +
            `waiting_until=${settled.budgetHold.resumeAt.toISOString()} attempt_counted=false`
        )
      }
      return { accepted: true as const, outcome: settled.outcome }
    } catch (error) {
      if (error instanceof EmailSettlementFenceLostError) {
        if (!this.db.isTransaction) await recordEmailCompletionFenceRejection(this.db, input)
        return { accepted: false as const }
      }
      throw error
    }
  }
}

export async function recordEmailCompletionFenceRejection(
  db: Kysely<Database>, lease: PreparedAtomicUnitEmailMaterializationLease
): Promise<void> {
  try {
    const diagnostic = JSON.stringify({ error_code: 'PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED' })
    await db.updateTable('prepared_job').set({
      metrics_json: sql<Record<string, unknown>>`prepared_job.metrics_json || ${diagnostic}::jsonb`,
    }).where('tenant_id', '=', lease.tenantId).where('id', '=', lease.preparedJobId)
      .where('lane', '=', 'prepared.atomic_unit').where('status', '=', 'running')
      .where('lease_owner', '=', lease.workerId)
      .where('lease_generation', '=', String(lease.leaseGeneration))
      .where('lease_until', '>', sql<Date>`clock_timestamp()`)
      .execute()
  } catch {
    // Preserve/rethrow the original fence failure even if its diagnostic cannot be stored.
    console.warn('[prepared-work] email completion rejection diagnostic could not be stored')
  }
}

class EmailSettlementFenceLostError extends Error {}

function settlementIdentityIsCurrent(row: {
  requirement_id: string | null
  object_ref_id: string | null
  source_job_table: string | null
  source_job_id: string | null
  source_hash: string
  source_version: number | null
  processing_revision: string | null
  admission_policy_revision: string | null
  admission_policy_hash: string | null
  job_version: string
  lane_registry_hash: string
  requirement_key: string
  lane_id: string
  lane_variant: string
  requirement_source_hash: string
  requirement_source_version: number | null
  requirement_processing_revision: string | null
  requirement_admission_policy_revision: string | null
  requirement_admission_policy_hash: string | null
  registry_hash: string
  is_current: boolean
  object_type: string
  object_id: string
  object_source_hash: string
  object_source_version: number
}): boolean {
  return Boolean(
    settlementClaimIdentityIsValid(row) &&
    row.is_current &&
    row.source_hash === row.object_source_hash &&
    row.source_version === row.object_source_version
  )
}

function settlementClaimIdentityIsValid(row: {
  requirement_id: string | null
  object_ref_id: string | null
  source_job_table: string | null
  source_job_id: string | null
  source_hash: string
  source_version: number | null
  processing_revision: string | null
  admission_policy_revision: string | null
  admission_policy_hash: string | null
  job_version: string
  lane_registry_hash: string
  requirement_key: string
  lane_id: string
  lane_variant: string
  requirement_source_hash: string
  requirement_source_version: number | null
  requirement_processing_revision: string | null
  requirement_admission_policy_revision: string | null
  requirement_admission_policy_hash: string | null
  registry_hash: string
  object_type: string
  object_id: string
}): boolean {
  if (!isEmailSourceFamily(row.object_type)) return false
  const expectedProfile = EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[row.object_type]
  return Boolean(
    row.requirement_id &&
    row.object_ref_id &&
    row.source_job_table === row.object_type &&
    row.source_job_id === row.object_id &&
    row.source_hash === row.requirement_source_hash &&
    row.source_version === row.requirement_source_version &&
    row.processing_revision === row.requirement_processing_revision &&
    row.admission_policy_revision === row.requirement_admission_policy_revision &&
    row.admission_policy_hash === row.requirement_admission_policy_hash &&
    row.processing_revision === EMAIL_ATOMIC_UNIT_PROCESSING_REVISION &&
    row.requirement_key === 'atomic_units' &&
    row.lane_id === 'prepared.atomic_unit' &&
    row.lane_variant === expectedProfile &&
    row.job_version === expectedProfile &&
    row.lane_registry_hash === PREPARATION_LANE_REGISTRY_HASH &&
    row.registry_hash === PREPARATION_LANE_REGISTRY_HASH
  )
}

function isEmailSourceFamily(value: string): value is EmailSemanticSourceFamily {
  return value === 'email_message' || value === 'email_thread' || value === 'email_attachment'
}

function requirementSettlementValues(
  input: PreparedAtomicUnitEmailOutcomeCompletionInput,
  normalized: ReturnType<typeof normalizeEmailSettlement>,
  now: Date
) {
  const details = {
    lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
    transition: 'semantic_processing_outcome',
    processing_outcome: normalized.outcome,
    ...(input.processedUnitCount !== undefined
      ? { processed_unit_count: input.processedUnitCount }
      : {}),
    ...(input.continuation
      ? {
          continuation: {
            remaining_unit_count: input.continuation.remainingUnitCount,
            next_batch_size: input.continuation.nextBatchSize,
          },
        }
      : {}),
    ...(normalized.failure
      ? { failure: { code: normalized.failure.code, class: normalized.failure.class } }
      : {}),
  }
  const common = {
    output_fingerprint: null,
    output_verified_at: null,
    satisfied_at: null,
    failure_code: normalized.failure?.code ?? null,
    failure_class: normalized.failure?.class ?? null,
    failure_retryable: normalized.failure ? normalized.retryScheduled : null,
    state_details_json: jsonb(details),
    evaluated_at: now,
  }
  if (
    normalized.outcome === 'processed_zero_units' ||
    normalized.outcome === 'processed_with_units'
  ) {
    return {
      ...common,
      state: 'satisfied',
      freshness_status: 'current',
      dependency_status: 'ready',
      policy_status: 'allowed',
      retry_status: 'not_applicable',
      readiness_status: 'ready',
      blocker_code: null,
      output_fingerprint: emailProcessingOutcomeFingerprint({
        preparedJobId: input.preparedJobId,
        outcome: normalized.outcome,
        processedUnitCount: input.processedUnitCount!,
      }),
      output_verified_at: now,
      satisfied_at: now,
    }
  }
  if (normalized.outcome === 'blocked_policy') {
    return {
      ...common,
      state: 'blocked_policy',
      freshness_status: 'unknown',
      dependency_status: 'ready',
      policy_status: 'blocked_policy',
      retry_status: 'not_applicable',
      readiness_status: 'blocked',
      blocker_code: 'POLICY_BLOCKED',
    }
  }
  if (normalized.outcome === 'stale_reprocess_required') {
    return {
      ...common,
      is_current: false,
      state: 'stale',
      freshness_status: 'stale',
      dependency_status: 'ready',
      policy_status: 'allowed',
      retry_status: 'not_applicable',
      readiness_status: 'stale',
      blocker_code: 'STALE_REPROCESS_REQUIRED',
      invalidated_at: now,
      superseded_at: now,
    }
  }
  if (normalized.retryScheduled) {
    return {
      ...common,
      state: 'retry_scheduled',
      freshness_status: 'unknown',
      dependency_status: 'ready',
      policy_status: 'allowed',
      retry_status: 'scheduled',
      readiness_status: 'preparing',
      blocker_code:
        normalized.outcome === 'partial'
          ? 'PARTIAL_CONTINUATION_SCHEDULED'
          : normalized.failure!.code,
    }
  }
  return {
    ...common,
    state: 'permanent_error',
    freshness_status: 'unknown',
    dependency_status: 'ready',
    policy_status: 'allowed',
    retry_status: 'exhausted',
    readiness_status: 'error',
    blocker_code: normalized.failure!.code,
  }
}

function validateCompletionInput(input: PreparedAtomicUnitEmailOutcomeCompletionInput): void {
  if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
    throw new Error('EMAIL_COMPLETION_LEASE_GENERATION_INVALID')
  }
  for (const value of [
    input.processedUnitCount,
    input.continuation?.remainingUnitCount,
    input.continuation?.nextBatchSize,
    input.continuation?.remainingSourceSpanCount,
  ]) {
    if (
      value !== undefined &&
      value !== null &&
      (!Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_COUNT)
    ) {
      throw new Error('EMAIL_COMPLETION_COUNT_INVALID')
    }
  }
  if (
    (input.outcome === 'processed_zero_units' && input.processedUnitCount !== 0) ||
    (input.outcome === 'processed_with_units' &&
      (!input.processedUnitCount || input.processedUnitCount < 1)) ||
    (input.outcome === 'partial' &&
      (!input.continuation ||
        (input.continuation.remainingUnitCount === null
          ? !input.continuation.remainingSourceSpanCount ||
            input.continuation.remainingSourceSpanCount < 1
          : input.continuation.remainingUnitCount < 1) ||
        input.continuation.nextBatchSize < 1)) ||
    (input.outcome !== 'partial' && input.continuation !== undefined) ||
    ((input.outcome === 'failed_retryable' || input.outcome === 'failed_terminal') &&
      !input.failure)
  ) {
    throw new Error('EMAIL_COMPLETION_OUTCOME_INVALID')
  }
  if (input.failure && !CONTENT_SAFE_CODE.test(input.failure.code)) {
    throw new Error('EMAIL_COMPLETION_FAILURE_CODE_INVALID')
  }
}

function retryAt(now: Date, attempt: number): Date {
  const delaySeconds = [30, 120, 600][Math.min(Math.max(attempt - 1, 0), 2)]!
  return new Date(now.getTime() + delaySeconds * 1_000)
}
