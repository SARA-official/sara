import { randomUUID } from 'crypto'
import type { Job } from 'bullmq'
import { DrainableWorker as Worker } from '../workers/workerDrainControl'
import { getDatabase } from '../config/database'
import { getBullMQRedisConnection } from '../config/redis'
import {
  getCommunicationRebuildQueue,
  getCommunicationRebuildQueueName,
  type CommunicationRebuildJobData,
} from '../queues'
import { env } from '../config/env'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { emailThreadingService } from './EmailThreadingService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'
import {
  isAfterBackgroundProcessingCutoff,
  runAfterBackgroundProcessingCutoff,
} from '../workers/processingCutoff'

function getBackgroundProcessingCutoff(): string | undefined {
  return env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
}

function assertCommunicationRebuildTenantAllowed(tenantId: string): void {
  const allowedTenantIds = env.SARA_COMMUNICATION_REBUILD_TENANT_IDS ?? []
  if (
    (env.SARA_COMMUNICATION_REBUILD_TENANT_SCOPE_REQUIRED || allowedTenantIds.length > 0) &&
    !allowedTenantIds.includes(tenantId)
  ) {
    throw Object.assign(new Error('Communication rebuild is not enabled for this tenant'), {
      statusCode: 403,
    })
  }
}

function toJson(value: unknown): any {
  return JSON.stringify(value)
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  return typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function asNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item)).filter(Boolean)
}

export class CommunicationRebuildJobService {
  private db = getDatabase()
  private worker: Worker<CommunicationRebuildJobData> | null = null

  async enqueueJob(input: {
    tenantId: string
    userId: string
    limit: number
    offset?: number
    autoQueueRemaining?: boolean
    trigger?: 'manual' | 'follow_up'
    excludeCurrentJobId?: string
  }) {
    assertCommunicationRebuildTenantAllowed(input.tenantId)
    let activeJobQuery = this.db
      .selectFrom('communication_rebuild_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('status', 'in', ['pending', 'running'])
    // A running page must not dedupe its own successor. Keep all other active jobs eligible
    // so an overlapping manual request still does not create competing rebuilds.
    if (input.excludeCurrentJobId) {
      activeJobQuery = activeJobQuery.where('id', '!=', input.excludeCurrentJobId)
    }
    const existing = await activeJobQuery.orderBy('created_at', 'desc').executeTakeFirst()

    if (existing) return existing

    const job = await this.db
      .insertInto('communication_rebuild_job')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId,
        status: 'pending',
        limit_requested: Math.max(1, Math.min(input.limit, 10000)),
        total_threads: 0,
        processed_threads: 0,
        progress_percentage: 0,
        current_stage: 'queued',
        metadata_json: toJson({
          offset: Math.max(0, input.offset ?? 0),
          auto_queue_remaining: input.autoQueueRemaining !== false,
          trigger: input.trigger ?? 'manual',
          coverage_status: 'pending',
        }),
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    await getCommunicationRebuildQueue().add(
      'run-communication-rebuild',
      {
        tenant_id: input.tenantId,
        user_id: input.userId,
        communication_rebuild_job_id: job.id,
        offset: Math.max(0, input.offset ?? 0),
      },
      {
        jobId: job.id,
      }
    )

    return job
  }

  async listJobs(input: { tenantId: string; userId: string; limit?: number }) {
    assertCommunicationRebuildTenantAllowed(input.tenantId)
    return this.db
      .selectFrom('communication_rebuild_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .orderBy('created_at', 'desc')
      .limit(Math.max(1, Math.min(input.limit ?? 20, 100)))
      .execute()
  }

  async getJob(input: { tenantId: string; userId: string; jobId: string }) {
    assertCommunicationRebuildTenantAllowed(input.tenantId)
    return this.db
      .selectFrom('communication_rebuild_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('id', '=', input.jobId)
      .executeTakeFirst()
  }

  async cancelJob(input: {
    tenantId: string
    userId: string
    jobId: string
    canManageTenantJobs: boolean
    actor: RequestActorContext
  }) {
    // Cancellation must remain available after a rollout is disabled. A tenant admin can stop
    // another member's job in this tenant; ordinary members remain bound to their own job.
    return this.db.transaction().execute(async (trx) => {
      let jobQuery = trx
        .selectFrom('communication_rebuild_job')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.jobId)
        .forUpdate()
      if (!input.canManageTenantJobs) jobQuery = jobQuery.where('user_id', '=', input.userId)
      const job = await jobQuery.executeTakeFirst()

      if (!job) return { outcome: 'not_found' as const, job: null }
      if (job.status === 'cancelled') return { outcome: 'already_cancelled' as const, job }
      if (job.status !== 'pending' && job.status !== 'running') {
        return { outcome: 'not_active' as const, job }
      }

      const now = new Date()
      const cancelReason =
        job.user_id === input.userId ? 'owner_requested_stop' : 'tenant_admin_requested_stop'
      const cancelled = await trx
        .updateTable('communication_rebuild_job')
        .set({
          status: 'cancelled',
          current_stage: 'cancelled',
          current_thread_id: null,
          finished_at: now,
          updated_at: now,
          metadata_json: toJson({
            ...asObject(job.metadata_json),
            cancelled_at: now.toISOString(),
            cancelled_by_user_id: input.userId,
            cancelled_target_user_id: job.user_id,
            cancel_reason: cancelReason,
          }),
        })
        .where('id', '=', job.id)
        .where('tenant_id', '=', input.tenantId)
        .where('status', 'in', ['pending', 'running'])
        .returningAll()
        .executeTakeFirstOrThrow()

      await auditLogService.logMutation(trx, resolveMutationContext(input.tenantId, input.actor), {
        action: 'update',
        entityType: 'communication_rebuild_job',
        entityId: job.id,
        revisions: [
          {
            tableName: 'communication_rebuild_job',
            recordPk: job.id,
            op: 'U',
            before: job as unknown as Record<string, unknown>,
            after: cancelled as unknown as Record<string, unknown>,
          },
        ],
      })

      return { outcome: 'cancelled' as const, job: cancelled }
    })
  }

  async resumeJob(input: { tenantId: string; userId: string; jobId: string }) {
    assertCommunicationRebuildTenantAllowed(input.tenantId)
    const job = await this.getJob(input)
    if (!job) {
      throw new Error('Communication rebuild job not found')
    }

    if (job.status === 'pending' || job.status === 'running') {
      return job
    }

    if (job.status === 'completed') {
      throw new Error('Completed rebuild jobs cannot be resumed')
    }

    const jobMeta = asObject(job.metadata_json)
    const selectedThreadIds = asStringArray(jobMeta.selected_thread_ids)
    const isResumable = selectedThreadIds.length > 0 || (job.processed_threads || 0) > 0

    if (!isResumable) {
      throw new Error('This rebuild job has no resumable checkpoint')
    }

    const resumed = await this.db
      .updateTable('communication_rebuild_job')
      .set({
        status: 'pending',
        current_stage: 'queued',
        current_thread_id: null,
        error_message: null,
        finished_at: null,
        updated_at: new Date(),
        metadata_json: toJson({
          ...jobMeta,
          resume_requested_at: new Date().toISOString(),
          resume_from_processed_threads: job.processed_threads || 0,
          trigger: 'resume',
        }),
      })
      .where('id', '=', job.id)
      .returningAll()
      .executeTakeFirstOrThrow()

    await getCommunicationRebuildQueue().add(
      'resume-communication-rebuild',
      {
        tenant_id: resumed.tenant_id,
        user_id: resumed.user_id,
        communication_rebuild_job_id: resumed.id,
        offset: asNumber(jobMeta.offset, 0),
      },
      {
        jobId: `${resumed.id}:resume:${Date.now()}`,
      }
    )

    return resumed
  }

  async start(): Promise<void> {
    if (this.worker) return

    this.worker = new Worker<CommunicationRebuildJobData>(
      getCommunicationRebuildQueueName(getCapturedRuntimeEnvironment()),
      async (job: Job<CommunicationRebuildJobData>) => {
        assertCommunicationRebuildTenantAllowed(job.data.tenant_id)
        const cutoff = getBackgroundProcessingCutoff()
        return runAfterBackgroundProcessingCutoff(job, cutoff, () =>
          runWithDatabaseTenantContext(
            {
              tenantId: job.data.tenant_id,
              userId: job.data.user_id,
              tenantRole: 'worker',
              isPlatformAdmin: false,
            },
            async () => {
              await this.processJobById(job.data.communication_rebuild_job_id, job.data.tenant_id, {
                cutoff,
                log: (message) => job.log(message),
              })
              return {
                success: true,
                communication_rebuild_job_id: job.data.communication_rebuild_job_id,
              }
            }
          )
        )
      },
      {
        connection: getBullMQRedisConnection(),
        concurrency: 1,
      }
    )

    this.worker.on('completed', (job) => {
      console.log(`✅ Communication rebuild job ${job.id} completed`)
    })

    this.worker.on('failed', (job, err) => {
      console.error(`❌ Communication rebuild job ${job?.id} failed:`, err.message)
    })

    console.log('✅ Communication rebuild BullMQ worker created')
  }

  getWorker(): Worker<CommunicationRebuildJobData> | null {
    return this.worker
  }

  async stop(): Promise<void> {
    if (!this.worker) return
    await this.worker.close()
    this.worker = null
    console.log('✅ Communication rebuild BullMQ worker stopped')
  }

  private async processJobById(
    jobId: string,
    tenantId: string,
    cutoff: { cutoff?: string; log: (message: string) => Promise<unknown> }
  ): Promise<void> {
    assertCommunicationRebuildTenantAllowed(tenantId)
    const job = await this.db
      .selectFrom('communication_rebuild_job')
      .selectAll()
      .where('id', '=', jobId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!job) {
      throw new Error('Communication rebuild job not found')
    }

    // A queued BullMQ entry can outlive its durable cancellation. The ledger is authoritative.
    if (job.status === 'cancelled' || job.status === 'completed') return

    if (!isAfterBackgroundProcessingCutoff(job.created_at, cutoff.cutoff)) {
      await cutoff.log(
        `[processing-cutoff] skipped communication rebuild source: created_at=${job.created_at?.toISOString?.() ?? 'unknown'} cutoff=${cutoff.cutoff}`
      )
      return
    }

    const started = await this.db
      .updateTable('communication_rebuild_job')
      .set({
        status: 'running',
        current_stage: 'preparing_threads',
        started_at: job.started_at || new Date(),
        error_message: null,
        progress_percentage: 0,
      })
      .where('id', '=', job.id)
      .where('tenant_id', '=', tenantId)
      .where('status', 'in', ['pending', 'running', 'failed'])
      .returning('id')
      .executeTakeFirst()

    if (!started) return

    try {
      const jobMeta = asObject(job.metadata_json)
      const autoQueueRemaining = jobMeta.auto_queue_remaining !== false
      const { countRebuildThreads, selectRebuildThreads } = await import('../db/repositories/emailMessage')
      const scope = { tenantId: job.tenant_id, userId: job.user_id, trx: this.db }
      const totalAvailableRow = await countRebuildThreads(scope)
      const totalAvailable = asNumber(totalAvailableRow?.count, 0)
      const previousOffset = Math.max(0, asNumber(jobMeta.offset, 0))
      const page = await selectRebuildThreads(scope, {
        offset: previousOffset,
        limit: Math.max(1, Math.min(job.limit_requested, 10000)),
        previous: asStringArray(jobMeta.selected_thread_ids),
        processed: job.processed_threads || 0,
      })
      const offset = page.offset ?? previousOffset
      const ids = page.ids
      const batchTotal = ids.length
      const processedThroughThisBatch = offset + batchTotal
      const remainingThreads = Math.max(0, totalAvailable - processedThroughThisBatch)
      const coverageStatus = remainingThreads > 0 ? 'partial' : 'full'
      const resumeProcessed = Math.max(0, Math.min(page.processed, batchTotal))

      const selected = await this.db
        .updateTable('communication_rebuild_job')
        .set({
          total_threads: batchTotal,
          current_stage: batchTotal === 0 ? 'completed' : 'refreshing_threads',
          progress_percentage:
            batchTotal === 0
              ? 100
              : Math.max(0, Math.min(99, Math.round((resumeProcessed / batchTotal) * 100))),
          processed_threads: resumeProcessed,
          metadata_json: toJson({
            ...jobMeta,
            note: 'Refreshing thread state, participants, summaries, graph edges, cohorts, and workstreams.',
            offset,
            selected_threads: batchTotal,
            selected_thread_ids: ids,
            total_available_threads: totalAvailable,
            remaining_threads: Math.max(0, totalAvailable - (offset + resumeProcessed)),
            coverage_status: batchTotal === 0 ? 'full' : coverageStatus,
            overall_processed_threads: offset + resumeProcessed,
            overall_progress_percentage:
              totalAvailable > 0
                ? Math.round(((offset + resumeProcessed) / totalAvailable) * 100)
                : 100,
          }),
          finished_at: batchTotal === 0 ? new Date() : null,
          status: batchTotal === 0 ? 'completed' : 'running',
        })
        .where('id', '=', job.id)
        .where('status', '=', 'running')
        .returning('id')
        .executeTakeFirst()

      if (!selected) return

      if (batchTotal === 0) return

      let processed = resumeProcessed
      for (const threadId of ids.slice(resumeProcessed)) {
        const checkpoint = await this.db
          .updateTable('communication_rebuild_job')
          .set({
            current_thread_id: threadId,
            current_stage: 'refreshing_threads',
            processed_threads: processed,
            progress_percentage: Math.max(
              0,
              Math.min(99, Math.round((processed / batchTotal) * 100))
            ),
            metadata_json: toJson({
              ...jobMeta,
              note: 'Refreshing canonical thread state and all derived communication layers.',
              current_thread_index: processed + 1,
              total_threads: batchTotal,
              selected_threads: batchTotal,
              selected_thread_ids: ids,
              total_available_threads: totalAvailable,
              offset,
              remaining_threads: Math.max(0, totalAvailable - (offset + processed)),
              coverage_status: coverageStatus,
              overall_processed_threads: offset + processed,
              overall_progress_percentage:
                totalAvailable > 0
                  ? Math.min(99, Math.round(((offset + processed) / totalAvailable) * 100))
                  : 100,
            }),
          })
          .where('id', '=', job.id)
          .where('status', '=', 'running')
          .returning('id')
          .executeTakeFirst()

        if (!checkpoint) return

        await emailThreadingService.refreshThreadState({ tenantId: job.tenant_id, threadId })
        processed += 1

        const advanced = await this.db
          .updateTable('communication_rebuild_job')
          .set({
            processed_threads: processed,
            progress_percentage: Math.max(
              0,
              Math.min(99, Math.round((processed / batchTotal) * 100))
            ),
            metadata_json: toJson({
              ...jobMeta,
              note: 'Refreshing canonical thread state and all derived communication layers.',
              current_thread_index: processed + 1,
              total_threads: batchTotal,
              selected_threads: batchTotal,
              selected_thread_ids: ids,
              total_available_threads: totalAvailable,
              offset,
              remaining_threads: Math.max(0, totalAvailable - (offset + processed)),
              coverage_status: coverageStatus,
              overall_processed_threads: offset + processed,
              overall_progress_percentage:
                totalAvailable > 0
                  ? Math.min(99, Math.round(((offset + processed) / totalAvailable) * 100))
                  : 100,
            }),
          })
          .where('id', '=', job.id)
          .where('status', '=', 'running')
          .returning('id')
          .executeTakeFirst()

        if (!advanced) return
      }

      const stillRunning = await this.db
        .selectFrom('communication_rebuild_job')
        .select('status')
        .where('id', '=', job.id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
      if (stillRunning?.status !== 'running') return

      let nextJobId: string | null = null
      if (remainingThreads > 0 && autoQueueRemaining) {
        const followUpJob = await this.enqueueJob({
          tenantId: job.tenant_id,
          userId: job.user_id,
          limit: job.limit_requested,
          offset: offset + batchTotal,
          autoQueueRemaining: true,
          trigger: 'follow_up',
          excludeCurrentJobId: job.id,
        })
        nextJobId = followUpJob.id
      }

      await this.db
        .updateTable('communication_rebuild_job')
        .set({
          status: 'completed',
          current_stage: 'completed',
          processed_threads: processed,
          progress_percentage: 100,
          current_thread_id: null,
          finished_at: new Date(),
          metadata_json: toJson({
            ...jobMeta,
            note: 'Communication rebuild completed successfully.',
            selected_thread_ids: ids,
            total_threads: batchTotal,
            selected_threads: batchTotal,
            total_available_threads: totalAvailable,
            offset,
            remaining_threads: remainingThreads,
            coverage_status: coverageStatus,
            overall_processed_threads: offset + processed,
            overall_progress_percentage:
              totalAvailable > 0 ? Math.round(((offset + processed) / totalAvailable) * 100) : 100,
            next_job_id: nextJobId,
          }),
        })
        .where('id', '=', job.id)
        .where('status', '=', 'running')
        .execute()
    } catch (error: any) {
      await this.db
        .updateTable('communication_rebuild_job')
        .set({
          status: 'failed',
          current_stage: 'failed',
          finished_at: new Date(),
          error_message: error?.message || String(error),
        })
        .where('id', '=', job.id)
        .where('status', '!=', 'cancelled')
        .execute()
      throw error
    }
  }
}

export const communicationRebuildJobService = new CommunicationRebuildJobService()
