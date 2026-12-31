import { isHotWorker } from '../../config/demoHot'
import { withChatLifecycleCheckout } from '../../config/database-connection-scope'
import { Job } from 'bullmq'
import { getBullMQRedisConnection } from '../../config/redis'
import { getDatabase } from '../../config/database'
import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'
import {
  bridgeProbeElapsedMs,
  bridgeProbeIso,
  logBridgeBootstrapStage,
} from '../../config/bridge-bootstrap-probe'
import {
  formatDbStatementSnapshot,
  isDbStatementCounterLoggingEnabled,
  withDbStatementCounter,
} from '../../config/db-statement-counter'
import {
  recordStepTiming,
  timeStepAwait,
  withStepTimings,
} from '../../ai-employees/canonical/runtime/stepTimings'
import { captureLogolytics, recordChatTimestamp, recordLogolyticsTerminal, summarizeLogolyticsChatTurn } from '../../observability/logolytics'
import { recordAiEmployeeQueueWait } from '../aiEmployeeQueueWait'
import { prewarmCompletedChat } from '../chatCapabilityPrewarm'
import { aiEmployeeChatRunRecoveryService } from '../../services/AiEmployeeChatRunRecoveryService'
import { executeAiEmployeeRunJob } from '../../services/AiEmployeeRunExecutor'
import { recordScheduledWakePreRunFailure } from '../../ai-employees/agentTrigger'
import { resolveRunnableAgentLoopVersionId } from '../../ai-employees/registry'
import { isSessionWakeCausePreRunFenced } from '../../ai-employees/canonical/runtime/SessionWakeInbox'
import {
  captureActionApprovalPrediction,
  captureProposalReviewPrediction,
  captureReviewCenterPrediction,
} from '../../services/review-center/ReviewCenterPredictionService'
import { chatTurnLifecycleService } from '../../services/chat/ChatTurnLifecycleService'
import type {
  AiEmployeeRunJobData,
  ReviewCenterPredictionQueueJobData,
} from '../../queues'
import { DrainableWorker as Worker } from '../workerDrainControl'
import { runAfterBackgroundProcessingCutoff } from '../processingCutoff'
import {
  getBackgroundProcessingCutoff,
  runWorkerJobWithTenantContext,
  validateInteractiveJobBeforeTenantWork,
} from '../workerJobContext'
import type { WorkerRuntimeOwnership } from '../WorkerRuntimeOwnership'


async function markAiEmployeeTriggerRunFailed(
  job: Job<AiEmployeeRunJobData> | undefined,
  error: Error
): Promise<void> {
  const triggerId = job?.data?.trigger_id
  if (!triggerId) return

  const attempts = Number(job?.opts?.attempts ?? 1)
  if ((job?.attemptsMade ?? 0) < attempts) return

  await runWorkerJobWithTenantContext(
    job,
    async () => {
      await getDatabase()
        .updateTable('ai_employee_task_trigger')
        .set({
          last_dispatched_at: null,
          last_dispatch_reason: `run_failed:${error.message.slice(0, 180)}`,
          updated_at: new Date(),
        })
        .where('id', '=', triggerId)
        .execute()
    },
    { applyProcessingCutoff: false }
  )
}

/**
 * AI Employee Worker - Executes queued AI employee runs off the heartbeat thread.
 */
export async function createAiEmployeeWorker(input: {
  queueName: string
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
}): Promise<Worker<AiEmployeeRunJobData>> {
  // A refused envelope must not invoke the ordinary failure handler on its claimed IDs.
  const admitted = new WeakSet<Job<AiEmployeeRunJobData>>()
  const worker = new Worker<AiEmployeeRunJobData>(
    input.queueName,
    async (job: Job<AiEmployeeRunJobData>, token) => {
      return runAfterBackgroundProcessingCutoff(job, getBackgroundProcessingCutoff(), async () => {
        // The moment this worker actually has the job, against the moment it was enqueued. The
        // segment before the loop starts was measured at 26.9 s and this is its first boundary:
        // everything after this line is worker-side and attributable, everything before it is not.
        const claimReceivedAt = Date.now()
        const claimReceivedMonotonic = performance.now()
        logBridgeBootstrapStage('claim', {
          job: job.id,
          chat_turn: job.data.chat_turn_id,
          queue: input.queueName,
          enqueued_at: bridgeProbeIso(job.timestamp),
          claim_received_at: bridgeProbeIso(claimReceivedAt),
          claim_wait_ms: bridgeProbeElapsedMs(job.timestamp, claimReceivedAt),
        })
        // Counts the SQL statements this job issues, split at the INSERT that
        // stamps agent_session_run.started_at — the same boundary the measured
        // worker-setup span uses. Worker setup is round-trip bound rather than
        // query-plan bound, and pg_stat_statements cannot separate the two spans
        // because it carries no timestamps, so the split has to come from here.
        const workerTimings = job.data.source_type === 'chat' && job.data.chat_turn_id
          ? { 'worker.pre_turn.origin_unix_ms': claimReceivedAt,
              'worker.pre_turn.origin_monotonic_ms': claimReceivedMonotonic }
          : null
        const executeJob = () => withDbStatementCounter(
          async () => {
            const runtimeProvenance = await timeStepAwait('worker.pre_turn.validate_ms',
              () => validateInteractiveJobBeforeTenantWork(job, input))
            // How long this turn sat in the queue before a worker slot freed up. Without this the wait is
            // indistinguishable from a slow model in every after-the-fact record: the only other trace is
            // `chat_turn.updated_at`, which later updates overwrite.
            recordAiEmployeeQueueWait(job, input.queueName)
            const tenantContextStarted = performance.now()
            let tenantContextEntered = false
            return runWorkerJobWithTenantContext(
              job,
              async () => {
                // Only entry setup, not the model/run promise returned by this callback.
                if (!tenantContextEntered) {
                  recordStepTiming('worker.pre_turn.tenant_context_ms', performance.now() - tenantContextStarted)
                  tenantContextEntered = true
                }
                if (isHotWorker) {
                  const { assertHotChatWorkerJob } = await import('../../services/chat/executionOwnership/runtime')
                  await assertHotChatWorkerJob(getDatabase(), job, input.queueName)
                  admitted.add(job)
                }
                if (job.name === 'chat-context-compare' || job.data.chat_context_compare) {
                  const { processComparison } = await import('../../ai-employees/canonical/runtime/chatContextCompare')
                  return processComparison(job, token)
                }
                if (job.data.proactive_admission_id) {
                  if (!job.data.requested_by_user_id || job.name !== 'prepare-proactive-wake')
                    throw new Error('PROACTIVE_ADMISSION_JOB_INVALID')
                  const { ProactiveService } = await import('../../services/ProactiveService')
                  return new ProactiveService().prepareAdmission(job.data.tenant_id,
                    job.data.requested_by_user_id, job.data.proactive_admission_id)
                }
                const scheduledWakeClaim = job.data.scheduled_wake_claim
                if (
                  job.data.source === 'heartbeat' &&
                  job.data.reason === 'scheduled_recheck' &&
                  scheduledWakeClaim?.causeId &&
                  (await isSessionWakeCausePreRunFenced({
                    db: getDatabase(),
                    tenantId: job.data.tenant_id,
                    sessionId: scheduledWakeClaim.sessionId,
                    causeId: scheduledWakeClaim.causeId,
                    releaseSha: runtimeProvenance.workerReleaseSha,
                  }))
                ) {
                  await job.log(
                    `PRE_RUN_CLAIM_FENCED: cause ${scheduledWakeClaim.causeId} remains blocked for this worker release`
                  )
                  return {
                    sessionId: scheduledWakeClaim.sessionId,
                    runId: '',
                    versionId: resolveRunnableAgentLoopVersionId(job.data.version_id),
                    status: 'completed',
                    actionLogId: null,
                  }
                }
                const chatTurnId = job.data.chat_turn_id
                if (chatTurnId) {
                  const turn = await timeStepAwait('worker.pre_turn.provenance_ms',
                    () => chatTurnLifecycleService.recordRuntimeProvenance({
                      tenantId: job.data.tenant_id,
                      turnId: chatTurnId,
                      ingressEnvironment: runtimeProvenance.ingressEnvironment,
                      ingressReleaseSha: runtimeProvenance.ingressReleaseSha,
                      workerEnvironment: runtimeProvenance.workerEnvironment,
                      workerReleaseSha: runtimeProvenance.workerReleaseSha,
                    }))
                  if (turn) recordChatTimestamp('createdAtMs', turn.created_at)
                  if (!turn) {
                    const terminal = await chatTurnLifecycleService.get(job.data.tenant_id, chatTurnId)
                    if (terminal?.status === 'cancelled') {
                      recordLogolyticsTerminal({ status: 'interrupted', reason: 'cancelled' })
                      return {
                        sessionId: terminal.agent_session_id ?? '',
                        runId: '',
                        versionId: resolveRunnableAgentLoopVersionId(job.data.version_id),
                        status: 'completed',
                        actionLogId: null,
                      }
                    }
                    throw new Error(
                      `CHAT_TURN_PROVENANCE_RECORD_FAILED: turn ${chatTurnId} is missing or terminal`
                    )
                  }
                }
                return executeAiEmployeeRunJob(job.data, runtimeProvenance, {
                  updateProgress: (progress) => job.updateProgress(progress),
                  log: async (message) => {
                    await job.log(message)
                  },
                  recordChatTurnProvenance: false,
                })
              },
              { applyProcessingCutoff: false }
            )
          },
          (snapshot) => {
            if (!isDbStatementCounterLoggingEnabled()) return
            const lines = formatDbStatementSnapshot(snapshot).split('\n')
              .map(line => `[ai-employee] job ${job.id} ${line}`)
            for (const line of lines) console.log(line)
            void job.log(lines.join('\n')).catch(() => undefined)
          },
          job.name,
          Boolean(workerTimings) && isDbStatementCounterLoggingEnabled()
        )
        const run = () => workerTimings ? withStepTimings(workerTimings, executeJob) : executeJob()
        const jobKind = job.data.chat_context_compare ? 'compare' : job.data.chat_context_prewarm ? 'prewarm' : 'chat'
        const turnId = job.data.chat_turn_id ?? job.data.chat_context_compare?.turnId
        if (!turnId && jobKind !== 'prewarm') return run()

        const claimWaitMs = bridgeProbeElapsedMs(job.timestamp, claimReceivedAt)
        return summarizeLogolyticsChatTurn({
          turnId: turnId ?? null, tenantId: job.data.tenant_id, workerBuild: input.workerReleaseSha,
          jobKind, jobId: String(job.id), attempt: job.attemptsStarted, queueName: input.queueName,
          claimReceivedAtMs: claimReceivedAt, queueMs: claimWaitMs ?? null,
        }, () => captureLogolytics('chat', {
          tenantId: job.data.tenant_id,
          turnId,
          jobId: String(job.id),
        }, 'sara.chat.worker.turn', async end => {
          const result = await run()
          end({
            'sara.chat.worker.queue': input.queueName,
            ...(claimWaitMs == null ? {} : { 'sara.chat.worker.claim_wait_ms': claimWaitMs }),
          })
          return result
        }))
      })
    },
    {
      connection: getBullMQRedisConnection(input.queueName),
      // Same value as before, now named. `DEFAULT_AI_EMPLOYEE_WORKER_CONCURRENCY` carries the
      // measurement of what this limit costs and what it protects — read it before changing it.
      concurrency: getAiEmployeeChatRuntimeLimits().workerConcurrency,
      // A run's context build is synchronous for 50-130 s on a large thread (measured on the owner B
      // wake: native transcript phase 48-66 s). With BullMQ's 30 s default the lock expired during that
      // block, the job was replayed as stalled, the second claim was refused as busy and the turn
      // failed (04:25-04:44Z, three attempts). Five minutes keeps a dead worker detectable.
      lockDuration: 300_000,
    }
  )

  worker.on('completed', (job, result) => {
    const data = job.data
    if (result?.status === 'completed' && data.source_type === 'chat' && data.chat_turn_id &&
        data.tenant_id && data.requested_by_user_id && data.chat_thread_id)
      prewarmCompletedChat(data.tenant_id, data.requested_by_user_id, data.chat_thread_id)
    console.log(`✅ AI employee job ${job.id} completed`)
  })

  worker.on('failed', (job, err) => {
    console.error(`❌ AI employee job ${job?.id} failed:`, err.message)
    if (isHotWorker) {
      if (!job || !admitted.has(job)) return
      void withChatLifecycleCheckout(() => aiEmployeeChatRunRecoveryService.finalizeChatJobFailure(job, err))
        .catch(() => console.error('HOT_CHAT_FAILURE_RECONCILIATION_REQUIRED'))
      return
    }
    if (job?.name === 'chat-context-compare') return
    if (job) {
      void recordScheduledWakePreRunFailure({
        data: job.data,
        workerReleaseSha: input.workerReleaseSha,
        error: err,
      })
        .then((result) => {
          if (result.blocked) {
            console.error(
              `⛔ AI employee scheduled wake ${job.id} parked after ${result.consecutiveFailures} identical deterministic setup failures`
            )
          }
        })
        .catch((error) => {
          console.error(
            `❌ Failed to record scheduled wake setup failure for job ${job.id}:`,
            error instanceof Error ? error.message : String(error)
          )
        })
    }
    void withChatLifecycleCheckout(() => aiEmployeeChatRunRecoveryService.finalizeChatJobFailure(job, err)).catch((error) => {
      console.error(
        `❌ Failed to recover failed AI employee chat job ${job?.id}:`,
        error instanceof Error ? error.message : String(error)
      )
    })
    void markAiEmployeeTriggerRunFailed(job, err).catch((error) => {
      console.error(
        `❌ Failed to mark AI employee trigger failure for job ${job?.id}:`,
        error instanceof Error ? error.message : String(error)
      )
    })
  })

  console.log(`✅ AI employee worker created for ${input.queueName}`)
  return worker
}

export async function createReviewCenterPredictionWorker(input: {
  queueName: string
  ownership: WorkerRuntimeOwnership
  workerReleaseSha: string
}): Promise<Worker<ReviewCenterPredictionQueueJobData>> {
  const worker = new Worker<ReviewCenterPredictionQueueJobData>(
    input.queueName,
    async (job) => {
      if (job.name !== 'review_center_prediction.capture') {
        throw new Error(`Unexpected Review Center prediction job: ${job.name}`)
      }
      await validateInteractiveJobBeforeTenantWork(job, input)
      return runWorkerJobWithTenantContext(job, () => {
        if (job.data.source_kind === 'action_approval') {
          return captureActionApprovalPrediction({
            tenantId: job.data.tenant_id,
            userId: job.data.user_id,
            actionLogId: job.data.action_log_id,
            expectedRevision: job.data.expected_revision,
            expectedSourceHash: job.data.expected_source_hash,
          })
        }
        if (job.data.source_kind === 'ai_proposal') {
          return captureProposalReviewPrediction({
            tenantId: job.data.tenant_id,
            userId: job.data.user_id,
            proposalId: job.data.proposal_id,
            expectedRevision: job.data.expected_revision,
            expectedSourceHash: job.data.expected_source_hash,
          })
        }
        return captureReviewCenterPrediction({
          tenantId: job.data.tenant_id,
          userId: job.data.user_id,
          reviewItemId: job.data.review_item_id,
          expectedRevision: job.data.expected_revision,
          expectedSourceHash: job.data.expected_source_hash,
        })
      })
    },
    { connection: getBullMQRedisConnection(), concurrency: 2 }
  )
  worker.on('failed', (job, error) => {
    console.error(`Review Center prediction job ${job?.id ?? 'unknown'} failed:`, error)
  })
  return worker
}
