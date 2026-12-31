import * as preparedJob from '../../db/repositories/preparedJob'
import { currentSettingsMailPolicyApplied } from './EmailAtomicUnitSettingsPolicyCompatibility'
import { applySettingsAdmissionCoverage } from '../semantic-memory/admission/SemanticSourceAdmissionSettingsCoverage'
import type { SemanticSourceAdmissionDatabase } from '../semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { preparedSourceArrivedAfter, preparedMailKnowledgeSource } from './PreparedWorkAdmissionService'
import {
  PREPARED_SEMANTIC_SOURCE_POLICY_VERSION,
  PreparedSemanticSourcePolicyJobMetadataSchema,
  PreparedSemanticSourcePolicySchedule,
  type PreparedSemanticSourcePolicyJobMetadata,
} from './PreparedSemanticSourcePolicySchedule'
import { preparedObjectRequirementInvalidationLockIdentity } from './PreparedEmailSignalRefreshSchedule'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const POLICY_OBJECT_BATCH_SIZE = 100

const SOURCE_OBJECT_TYPE: Readonly<Record<string, string>> = Object.freeze({
  chat: 'chat_message',
  email_message: 'email_message',
  email_thread: 'email_thread',
  email_attachment: 'email_attachment',
})

export interface PreparedSemanticSourcePolicyLifecycleResult {
  preparedJobId: string
  lane: 'prepared.refresh'
  completed: boolean
  nextPreparedJobId: string | null
  metrics: Record<string, unknown>
}

interface PolicyJobRow {
  lane: string
  job_version: string
  source_job_table: string | null
  source_job_id: string | null
  admission_policy_revision: string | null
  admission_policy_hash: string | null
  metrics_json: Record<string, unknown>
  priority_class: PreparedJobPriorityClass
}

interface CheckpointRow {
  id: string
  source_family: string
  source_account_id: string | null
  admission_policy_revision: string
  admission_policy_hash: string
  policy_change_kind: 'none' | 'contraction' | 'expansion' | 'profile_change'
  coverage_state:
    | 'idle'
    | 'scanning'
    | 'current'
    | 'coverage_expanding'
    | 'stale_reprocess_required'
    | 'partial'
    | 'blocked'
    | 'failed'
    | 'invalidating'
    | 'paused'
    | 'cancelled'
  control_state: 'active' | 'paused' | 'cancel_requested'
}

class SemanticSourcePolicyInterruptionError extends Error {
  constructor(readonly controlState: 'paused' | 'cancel_requested') {
    super(`SEMANTIC_SOURCE_POLICY_${controlState.toUpperCase()}`)
    this.name = 'SemanticSourcePolicyInterruptionError'
  }
}

/**
 * Executes one bounded semantic policy generation through canonical Prepared Work.
 *
 * This stage invalidates/retires stale Prepared Work generations. Source adapters remain
 * responsible for discovering and re-preparing canonical source objects, while Atomic Unit
 * lifecycle owners remain responsible for append-only assertion/head invalidation.
 */
export class PreparedSemanticSourcePolicyLifecycleService {
  private readonly ledger: PreparedWorkLedgerService
  private readonly schedule: PreparedSemanticSourcePolicySchedule

  constructor(private readonly db: Kysely<Database>) {
    this.ledger = new PreparedWorkLedgerService(db)
    this.schedule = new PreparedSemanticSourcePolicySchedule(db)
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedSemanticSourcePolicyLifecycleResult> {
    const job = await this.readClaimedJob(input)
    const metadata = this.parseMetadata(job)
    const checkpoint = await this.readCheckpoint(input.tenantId, metadata.checkpoint_id)
    if (!this.isCurrentGeneration(job, metadata, checkpoint)) {
      const skipped = await this.ledger.skipClaimed({
        ...input,
        reason: 'SEMANTIC_SOURCE_POLICY_SUPERSEDED',
      })
      if (!skipped) throw new Error('SEMANTIC_SOURCE_POLICY_SKIP_FENCE_REJECTED')
      return this.result(input.preparedJobId, true, null, {
        outcome: 'superseded',
        processed_object_count: 0,
      })
    }
    if (checkpoint.control_state === 'paused') {
      const released = await this.ledger.releaseUnstartedClaim({
        ...input,
        reason: 'SEMANTIC_SOURCE_POLICY_PAUSED',
        runAfter: new Date(Date.now() + 60_000),
      })
      if (!released) throw new Error('SEMANTIC_SOURCE_POLICY_PAUSE_FENCE_REJECTED')
      return this.result(input.preparedJobId, true, null, {
        outcome: 'paused',
        processed_object_count: 0,
      })
    }
    if (checkpoint.control_state === 'cancel_requested') {
      await this.markCancelled(input.tenantId, checkpoint.id, metadata)
      const cancelled = await this.ledger.cancel({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        reason: 'SEMANTIC_SOURCE_POLICY_CANCEL_REQUESTED',
      })
      if (!cancelled) throw new Error('SEMANTIC_SOURCE_POLICY_CANCEL_FENCE_REJECTED')
      return this.result(input.preparedJobId, true, null, {
        outcome: 'cancelled',
        processed_object_count: 0,
      })
    }

    // Upgrade an already queued settings-only lifecycle through its existing checkpoint/lease
    // fences. A context switch must not walk or invalidate unrelated prepared generations.
    if (metadata.change_kind === 'profile_change' &&
        (metadata.source_family === 'email_message' || metadata.source_family === 'email_attachment') &&
        await currentSettingsMailPolicyApplied(this.db, {
          tenantId: input.tenantId, sourceFamily: metadata.source_family,
          policyRevision: metadata.policy.revision, policyHash: metadata.policy.hash,
        })) {
      await applySettingsAdmissionCoverage(this.db as unknown as Kysely<SemanticSourceAdmissionDatabase>, {
        tenantId: input.tenantId, sourceFamily: metadata.source_family,
        identity: metadata.policy, changeKind: metadata.change_kind, checkpointId: checkpoint.id,
      })
      const metrics = { outcome: 'admission_rechecked', processed_object_count: 0,
        invalidated_requirement_count: 0, cancelled_job_count: 0, has_more: false }
      const completed = await this.ledger.complete({ ...input, metrics })
      if (!completed) throw new Error('SEMANTIC_SOURCE_POLICY_COMPLETE_FENCE_REJECTED')
      return this.result(input.preparedJobId, true, null, metrics)
    }

    try {
      const page = await this.invalidatePreparedGenerations({
        tenantId: input.tenantId,
        checkpoint,
        metadata,
      })
      const next = page.hasMore
        ? await this.schedule.ensureCheckpoint({
            tenantId: input.tenantId,
            checkpointId: checkpoint.id,
            sourceFamily: checkpoint.source_family,
            policyRevision: metadata.policy.revision,
            policyHash: metadata.policy.hash,
            changeKind: metadata.change_kind,
            requestedOperationId: metadata.requested_operation_id,
            cursorObjectRefId: page.lastObjectRefId,
            priorityClass: job.priority_class,
          })
        : null
      const metrics = {
        outcome: page.hasMore ? 'continued' : 'prepared_generations_invalidated',
        processed_object_count: page.processedObjectCount,
        invalidated_requirement_count: page.invalidatedRequirementCount,
        cancelled_job_count: page.cancelledJobCount,
        has_more: page.hasMore,
      }
      if (!page.hasMore) {
        await this.markAwaitingAdapter(input.tenantId, checkpoint, metadata)
      }
      const completed = await this.ledger.complete({
        ...input,
        metrics,
      })
      if (!completed) throw new Error('SEMANTIC_SOURCE_POLICY_COMPLETION_FENCE_REJECTED')
      return this.result(input.preparedJobId, true, next?.id ?? null, metrics)
    } catch (error) {
      if (error instanceof SemanticSourcePolicyInterruptionError) {
        if (error.controlState === 'paused') {
          const released = await this.ledger.releaseUnstartedClaim({
            ...input,
            reason: 'SEMANTIC_SOURCE_POLICY_PAUSED',
            runAfter: new Date(Date.now() + 60_000),
          })
          if (!released) throw new Error('SEMANTIC_SOURCE_POLICY_PAUSE_FENCE_REJECTED')
          return this.result(input.preparedJobId, true, null, {
            outcome: 'paused',
            processed_object_count: 0,
          })
        }
        await this.markCancelled(input.tenantId, checkpoint.id, metadata)
        const cancelled = await this.ledger.cancel({
          tenantId: input.tenantId,
          preparedJobId: input.preparedJobId,
          reason: 'SEMANTIC_SOURCE_POLICY_CANCEL_REQUESTED',
        })
        if (!cancelled) throw new Error('SEMANTIC_SOURCE_POLICY_CANCEL_FENCE_REJECTED')
        return this.result(input.preparedJobId, true, null, {
          outcome: 'cancelled',
          processed_object_count: 0,
        })
      }
      await this.ledger.fail({
        ...input,
        error: {
          code: 'SEMANTIC_SOURCE_POLICY_EXECUTION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }

  private async readClaimedJob(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PolicyJobRow> {
    const job = await preparedJob.getPolicyClaimedJob(this.db, input)
    return job
  }

  private parseMetadata(job: PolicyJobRow): PreparedSemanticSourcePolicyJobMetadata {
    if (
      job.lane !== 'prepared.refresh' ||
      job.job_version !== PREPARED_SEMANTIC_SOURCE_POLICY_VERSION ||
      job.source_job_table !== 'semantic_source_admission_checkpoint' ||
      !job.source_job_id
    ) {
      throw new Error('UNSUPPORTED_PREPARED_SEMANTIC_SOURCE_POLICY_JOB')
    }
    const parsed = PreparedSemanticSourcePolicyJobMetadataSchema.safeParse(
      job.metrics_json.semantic_source_policy
    )
    if (!parsed.success || parsed.data.checkpoint_id !== job.source_job_id) {
      throw new Error('SEMANTIC_SOURCE_POLICY_JOB_METADATA_INVALID')
    }
    return parsed.data
  }

  private async readCheckpoint(tenantId: string, checkpointId: string): Promise<CheckpointRow> {
    return this.db
      .selectFrom('semantic_source_admission_checkpoint')
      .select([
        'id',
        'source_family',
        'source_account_id',
        'admission_policy_revision',
        'admission_policy_hash',
        'policy_change_kind',
        'coverage_state',
        'control_state',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', checkpointId)
      .executeTakeFirstOrThrow()
  }

  private isCurrentGeneration(
    job: PolicyJobRow,
    metadata: PreparedSemanticSourcePolicyJobMetadata,
    checkpoint: CheckpointRow
  ): boolean {
    return (
      job.admission_policy_revision === metadata.policy.revision &&
      job.admission_policy_hash === metadata.policy.hash &&
      checkpoint.source_family === metadata.source_family &&
      checkpoint.admission_policy_revision === metadata.policy.revision &&
      checkpoint.admission_policy_hash === metadata.policy.hash &&
      checkpoint.policy_change_kind === metadata.change_kind
    )
  }

  private async invalidatePreparedGenerations(input: {
    tenantId: string
    checkpoint: CheckpointRow
    metadata: PreparedSemanticSourcePolicyJobMetadata
  }): Promise<{
    processedObjectCount: number
    invalidatedRequirementCount: number
    cancelledJobCount: number
    hasMore: boolean
    lastObjectRefId: string | null
  }> {
    const objectType = SOURCE_OBJECT_TYPE[input.checkpoint.source_family]
    if (!objectType) throw new Error('SEMANTIC_SOURCE_POLICY_OBJECT_TYPE_UNREGISTERED')
    return this.db.transaction().execute(async (transaction) => {
      // Serialize tenant-wide `prepared_object_requirement` invalidation against every other path
      // that does the same. The UPDATE below is the shape #142 fixed for the
      // mail-signal path: a multi-row invalidation of a table I measured at 456 MB / 277,146 rows
      // on the live cluster (2026-08-17, read-only, and still growing), well past the
      // shared_buffers/4 threshold at which Postgres synchronizes concurrent sequential scans. Two
      // transactions then take row locks on the same rows in rotated order and deadlock.
      //
      // The "316 sync runs failed on deadlock detected in 24h" figure is NOT a measurement of mine:
      // it is quoted from #142's own comment in PreparedEmailSignalRefreshSchedule, recorded when
      // that table was 111 MB. It is cited as the precedent that established the mechanism, not as
      // evidence about today. What is measured today is the table size, which makes the condition
      // more easily met than when #142 was written, not less.
      //
      // The checkpoint's own FOR UPDATE does NOT cover this: it serializes this job against itself
      // for one checkpoint row, not against `invalidatePreparedEmailSignals` running concurrently
      // for the same tenant on the same table.
      //
      // Taken FIRST, before the checkpoint row lock, deliberately. The sibling path takes this
      // advisory lock as its opening statement; acquiring it after a row lock here would give the
      // two paths opposite acquisition orders and manufacture the deadlock this exists to remove.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${preparedObjectRequirementInvalidationLockIdentity(
        input.tenantId
      )}, 0))`.execute(transaction)
      const scanFloorAt = await this.lockCurrentCheckpoint(transaction, input)
      let query = transaction
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('object_type', '=', objectType)
        .orderBy('id', 'asc')
        .limit(POLICY_OBJECT_BATCH_SIZE + 1)
      if (input.checkpoint.source_account_id) {
        query = query.where('source_account_id', '=', input.checkpoint.source_account_id)
      }
      if (input.metadata.change_kind === 'expansion') {
        // Expansion admits new sources; it must not invalidate historical prepared generations.
        // Contraction/revocation deliberately keeps the unrestricted historical invalidation.
        const rootCutoff =
          getCapturedRuntimeEnvironmentIfPresent() === 'demo'
            ? resolveBackgroundProcessingCutoff({
                cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
                required: true,
              })
            : undefined
        const floor = rootCutoff && rootCutoff > scanFloorAt ? rootCutoff : scanFloorAt
        query = query.where(sql<boolean>`(${preparedSourceArrivedAfter(floor, 'object_ref')}
          OR ${preparedMailKnowledgeSource('object_ref')})`)
      }
      if (input.metadata.cursor_object_ref_id) {
        query = query.where('id', '>', input.metadata.cursor_object_ref_id)
      }
      const objectRows = await query.execute()
      const page = objectRows.slice(0, POLICY_OBJECT_BATCH_SIZE)
      const objectRefIds = page.map((row) => row.id)
      const requirementRows = objectRefIds.length
        ? await sql<{ id: string }>`
            UPDATE public.prepared_object_requirement AS requirement
            SET
              is_current = FALSE,
              state = 'stale',
              freshness_status = 'stale',
              policy_status = CASE
                WHEN ${input.metadata.change_kind} = 'contraction'
                  THEN 'blocked_policy'
                ELSE requirement.policy_status
              END,
              readiness_status = CASE
                WHEN ${input.metadata.change_kind} = 'contraction'
                  THEN 'blocked'
                ELSE 'stale'
              END,
              blocker_code = CASE
                WHEN ${input.metadata.change_kind} = 'contraction'
                  THEN 'SOURCE_POLICY_CONTRACTED'
                ELSE 'SOURCE_POLICY_REPROCESS_REQUIRED'
              END,
              invalidated_at = transaction_timestamp(),
              evaluated_at = transaction_timestamp()
            WHERE requirement.tenant_id = ${input.tenantId}::uuid
              AND requirement.object_ref_id IN (
                ${sql.join(objectRefIds.map((id) => sql`${id}::uuid`))}
              )
              AND requirement.is_current = TRUE
              AND requirement.admission_policy_hash IS DISTINCT FROM ${input.metadata.policy.hash}
            RETURNING requirement.id::text
          `.execute(transaction)
        : { rows: [] }
      const requirementIds = requirementRows.rows.map((row) => row.id)
      const jobRows = requirementIds.length
        ? await sql<{ id: string }>`
            UPDATE public.prepared_job AS job
            SET
              status = 'cancelled',
              lease_owner = NULL,
              lease_until = NULL,
              error_json = jsonb_build_object(
                'code', 'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED',
                'invalidated_at', transaction_timestamp()
              )
            WHERE job.tenant_id = ${input.tenantId}::uuid
              AND job.requirement_id IN (
                ${sql.join(requirementIds.map((id) => sql`${id}::uuid`))}
              )
              AND job.status IN ('pending', 'retry_scheduled', 'running')
            RETURNING job.id::text
          `.execute(transaction)
        : { rows: [] }
      return {
        processedObjectCount: page.length,
        invalidatedRequirementCount: requirementIds.length,
        cancelledJobCount: jobRows.rows.length,
        hasMore: objectRows.length > POLICY_OBJECT_BATCH_SIZE,
        lastObjectRefId: page.at(-1)?.id ?? input.metadata.cursor_object_ref_id,
      }
    })
  }

  private async lockCurrentCheckpoint(
    transaction: Transaction<Database>,
    input: {
      tenantId: string
      checkpoint: CheckpointRow
      metadata: PreparedSemanticSourcePolicyJobMetadata
    }
  ): Promise<Date> {
    const current = await transaction
      .selectFrom('semantic_source_admission_checkpoint')
      .select([
        'admission_policy_revision',
        'admission_policy_hash',
        'policy_change_kind',
        'control_state',
        'scan_floor_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.checkpoint.id)
      .forUpdate()
      .executeTakeFirstOrThrow()
    if (
      current.admission_policy_revision !== input.metadata.policy.revision ||
      current.admission_policy_hash !== input.metadata.policy.hash ||
      current.policy_change_kind !== input.metadata.change_kind
    ) {
      throw new Error('SEMANTIC_SOURCE_POLICY_GENERATION_STALE')
    }
    if (current.control_state === 'paused' || current.control_state === 'cancel_requested') {
      throw new SemanticSourcePolicyInterruptionError(current.control_state)
    }
    return current.scan_floor_at
  }

  private async markAwaitingAdapter(
    tenantId: string,
    checkpoint: CheckpointRow,
    metadata: PreparedSemanticSourcePolicyJobMetadata
  ): Promise<void> {
    const gapCode =
      metadata.change_kind === 'contraction'
        ? 'durable_au_invalidation_pending'
        : 'source_discovery_pending'
    const updated = await sql`
      UPDATE public.semantic_source_admission_checkpoint
      SET
        coverage_state = 'partial',
        gap_count = GREATEST(gap_count, 1),
        gap_codes = ARRAY(
          SELECT DISTINCT code
          FROM unnest(gap_codes || ARRAY[${gapCode}]::text[]) AS gap(code)
          ORDER BY code
        )
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ${checkpoint.id}::uuid
        AND admission_policy_revision = ${metadata.policy.revision}
        AND admission_policy_hash = ${metadata.policy.hash}
        AND policy_change_kind = ${metadata.change_kind}
        AND control_state = 'active'
    `.execute(this.db)
    if (updated.numAffectedRows !== 1n) {
      throw new Error('SEMANTIC_SOURCE_POLICY_CHECKPOINT_TRANSITION_REJECTED')
    }
  }

  private async markCancelled(
    tenantId: string,
    checkpointId: string,
    metadata: PreparedSemanticSourcePolicyJobMetadata
  ): Promise<void> {
    await this.db
      .updateTable('semantic_source_admission_checkpoint')
      .set({ coverage_state: 'cancelled' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', checkpointId)
      .where('admission_policy_revision', '=', metadata.policy.revision)
      .where('admission_policy_hash', '=', metadata.policy.hash)
      .where('control_state', '=', 'cancel_requested')
      .execute()
  }

  private result(
    preparedJobId: string,
    completed: boolean,
    nextPreparedJobId: string | null,
    metrics: Record<string, unknown>
  ): PreparedSemanticSourcePolicyLifecycleResult {
    return {
      preparedJobId,
      lane: 'prepared.refresh',
      completed,
      nextPreparedJobId,
      metrics,
    }
  }
}
