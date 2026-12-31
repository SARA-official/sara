import { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import * as preparedJob from '../../db/repositories/preparedJob'
import { PreparedEmailCoverageStateService } from '../prepared-metadata/PreparedEmailCoverageStateService'
import { PreparedEmailSignalPipelineService } from './PreparedEmailSignalPipelineService'
import {
  ensurePreparedEmailSignalRefresh,
  PREPARED_EMAIL_SIGNAL_REFRESH_VERSION,
} from './PreparedEmailSignalRefreshSchedule'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const REFRESH_BATCH_SIZE = 10

export interface PreparedEmailSignalRefreshExecutionResult {
  preparedJobId: string
  lane: 'prepared.refresh'
  completed: boolean
  nextPreparedJobId: string | null
  metrics: Record<string, unknown>
}

export class PreparedEmailSignalRefreshService {
  private readonly ledger: PreparedWorkLedgerService
  private readonly emailSignals: PreparedEmailSignalPipelineService
  private readonly coverage: PreparedEmailCoverageStateService

  constructor(private readonly db: Kysely<Database>) {
    this.ledger = new PreparedWorkLedgerService(db)
    this.emailSignals = new PreparedEmailSignalPipelineService(db)
    this.coverage = new PreparedEmailCoverageStateService(db)
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedEmailSignalRefreshExecutionResult> {
    const job = await preparedJob.getEmailSignalRefreshJob(this.db, input)
    if (
      job.lane !== 'prepared.refresh' ||
      job.job_version !== PREPARED_EMAIL_SIGNAL_REFRESH_VERSION ||
      job.metrics_json.refresh_kind !== 'email_signals_tenant'
    ) {
      throw new Error('UNSUPPORTED_PREPARED_REFRESH_JOB')
    }

    try {
      const cursor =
        typeof job.metrics_json.cursor === 'string' && job.metrics_json.cursor.trim()
          ? job.metrics_json.cursor
          : null
      const dependencyRevision = String(job.metrics_json.dependency_revision ?? '').trim()
      if (!dependencyRevision) throw new Error('PREPARED_REFRESH_DEPENDENCY_REVISION_MISSING')
      if (!cursor) await this.coverage.refreshTenant({ tenantId: input.tenantId })

      let query = this.db
        .selectFrom('object_ref')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_type', '=', 'email_message')
        .where('deleted_at', 'is', null)
        .where('no_ai_usage', '=', false)
        .orderBy('id', 'asc')
        .limit(REFRESH_BATCH_SIZE + 1)
      if (cursor) query = query.where('id', '>', cursor)
      const rows = await query.execute()
      const batch = rows.slice(0, REFRESH_BATCH_SIZE)
      let scheduled = 0
      for (const row of batch) {
        if (
          !(await this.ledger.hasActiveLease({
            tenantId: input.tenantId,
            preparedJobId: input.preparedJobId,
            workerId: input.workerId,
            leaseGeneration: input.leaseGeneration,
          }))
        ) {
          throw new DOMException('Prepared refresh cancellation requested.', 'AbortError')
        }
        const ensured = await this.emailSignals.ensureForObject({
          tenantId: input.tenantId,
          objectRefId: row.id,
          priorityClass: job.priority_class === 'p5' ? 'p5' : 'p4',
        })
        if (ensured) scheduled += 1
      }

      const hasMore = rows.length > REFRESH_BATCH_SIZE
      const next = hasMore
        ? await ensurePreparedEmailSignalRefresh({
            db: this.db,
            tenantId: input.tenantId,
            reason: String(job.metrics_json.refresh_reason ?? 'continued_refresh'),
            dependencyRevision,
            cursor: batch[batch.length - 1]?.id ?? cursor,
            priorityClass: job.priority_class,
            runAfter: new Date(Date.now() + 30_000),
          })
        : null
      const metrics = {
        scanned_object_count: batch.length,
        scheduled_signal_job_count: scheduled,
        has_more: hasMore,
        next_cursor: hasMore ? (batch[batch.length - 1]?.id ?? null) : null,
      }
      const completed = await this.ledger.complete({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        metrics,
      })
      if (!completed) throw new Error('PREPARED_EMAIL_REFRESH_COMPLETION_FENCE_REJECTED')
      return {
        preparedJobId: input.preparedJobId,
        lane: 'prepared.refresh',
        completed: true,
        nextPreparedJobId: next?.id ?? null,
        metrics,
      }
    } catch (error) {
      await this.ledger.fail({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        // A budget refusal is recognised by the ledger and parks the job (finding F38).
        cause: error,
        error: {
          code: 'PREPARED_EMAIL_REFRESH_EXECUTION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }
}
