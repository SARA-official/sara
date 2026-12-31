import { readHeartbeatEmailMessage, heartbeatEmailScope } from '../../db/repositories/emailMessage'
import { emailIndexExecutionAllowed } from '../../services/email-index/EmailIndexReleaseExecution'
import { clearUnstartedEmailLaneLease } from '../lease'
import { isEmailMessageCorrespondence } from '../../services/MailIdentityService'
import type { Job } from 'bullmq'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { calculateBackoff } from '../backoff'
import { releaseGateLease } from '../lease'
import { createPipelineRunStore } from '../pipelineRunStore'
import { emailGateLaneAService } from '../../services/EmailGateLaneAService'
import {
  emailGateProductionService,
  EMAIL_GATE_LANE_E_RETRY_VERSION,
} from '../../services/EmailGateProductionService'

export interface EmailGateJobData {
  tenant_id: string
  message_id?: string
  item_id?: string
  worker_id: string
}

export interface EmailGateResult {
  success: boolean
  gate_decision: string | null
  lane_b_status: string | null
  lane_d_status: string | null
  duration_ms: number
  error?: string
  skipped_reason?: 'index_release_ineligible' | 'already_screened_history' | 'not_correspondence'
}

export async function executeEmailGate(job: Job<EmailGateJobData>): Promise<EmailGateResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)

  const tenant_id = job.data.tenant_id
  const worker_id = job.data.worker_id
  const message_id = job.data.message_id ?? job.data.item_id
  if (!message_id) {
    throw new Error('Gate job missing message identifier')
  }

  const message = await readHeartbeatEmailMessage(heartbeatEmailScope(tenant_id, db), message_id)

  if (!message) {
    throw new Error(`Email message not found: ${message_id}`)
  }

  if (!isEmailMessageCorrespondence(message)) {
    await clearUnstartedEmailLaneLease(db, tenant_id, message_id, worker_id, 'gate')
    return { success: true, gate_decision: null, lane_b_status: null, lane_d_status: null, duration_ms: Date.now() - startedAt, skipped_reason: 'not_correspondence' }
  }

  if (!(await emailIndexExecutionAllowed(db,message))) {
    await clearUnstartedEmailLaneLease(db,tenant_id,message_id,worker_id,'gate')
    return {success:true,gate_decision:null,lane_b_status:null,lane_d_status:null,duration_ms:Date.now()-startedAt,skipped_reason:'index_release_ineligible'}
  }

  const completeGate = async () => {
    const completed = await releaseGateLease(db, tenant_id, message_id, worker_id, true, {
      gate_processed_at: new Date(),
    })
    if (completed) {
      await emailGateProductionService.recordCompletedInboundVerdict({
        tenantId: tenant_id, userId: message.user_id, messageId: message_id,
      })
    }
  }

  const retryLaneE = await emailGateProductionService.hasRetryableLaneEJudgment({
    tenantId: tenant_id,
    messageId: message_id,
  })

  // Jobs queued under an older discovery policy must not reopen successful history.
  // Check durable prior pipeline success before settings, pipeline claims or provider calls.
  if (
    !retryLaneE &&
    (await emailGateProductionService.hasPreviouslyScreenedMessage({
      tenantId: tenant_id,
      messageId: message_id,
    }))
  ) {
    return {
      success: true,
      gate_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      duration_ms: Date.now() - startedAt,
      skipped_reason: 'already_screened_history',
    }
  }

  const settings = retryLaneE
    ? undefined
    : await emailGateLaneAService.getSettings({
        tenantId: tenant_id,
        userId: message.user_id,
      })
  const configHash = retryLaneE
    ? EMAIL_GATE_LANE_E_RETRY_VERSION
    : await emailGateProductionService.getProcessingConfigHash({
        tenantId: tenant_id,
        userId: message.user_id,
        laneASettings: settings,
      })
  const claimResult = await store.claimGate({
    tenant_id,
    message_id,
    worker_id,
    config_hash: configHash,
    step_version: retryLaneE
      ? EMAIL_GATE_LANE_E_RETRY_VERSION
      : emailGateProductionService.getProcessingVersion(),
    metadata: {
      thread_id: message.thread_id,
      source_provider: message.source_provider,
      config_hash: configHash,
    },
  })

  if (!claimResult.claimed && claimResult.reason === 'already_succeeded') {
    await completeGate()
    return {
      success: true,
      gate_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      duration_ms: 0,
    }
  }

  const runId = claimResult.run_id
  if (!runId) {
    throw new Error('Failed to claim pipeline run for gate lane')
  }

  const nextAttempt = claimResult.attempt + 1
  const backoff = calculateBackoff(nextAttempt, config.retryScheduleSeconds, config.maxAttempts)

  if (backoff.isPermanentError) {
    await store.markError(
      runId,
      {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: `Exceeded maximum retry attempts (${config.maxAttempts})`,
      },
      { is_permanent: true }
    )

    await releaseGateLease(db, tenant_id, message_id, worker_id, false, {
      error: { code: 'MAX_ATTEMPTS_EXCEEDED', message: 'Permanent error after max retry attempts' },
    })

    return {
      success: false,
      gate_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      duration_ms: Date.now() - startedAt,
      error: 'Max retry attempts exceeded',
    }
  }

  try {
    if (retryLaneE) {
      await emailGateProductionService.registerCurrentGateObjects({
        tenantId: tenant_id, userId: message.user_id, messageId: message_id,
      })
      await store.markSuccess(runId, Date.now() - startedAt)
      await completeGate()
      return {
        success: true,
        gate_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        duration_ms: Date.now() - startedAt,
      }
    }
    const result = await emailGateProductionService.processInboundMessage({
      tenantId: tenant_id,
      messageId: message_id,
      workerId: worker_id,
      laneASettings: settings,
    })

    if (result.skipped_reason === 'spam_not_done') {
      const message = `Spam prerequisite is not complete (spam_state=${result.spam_state ?? 'unknown'})`
      const error = {
        code: 'EMAIL_GATE_SPAM_NOT_DONE',
        message,
      }

      await store.markError(runId, error, { next_retry_at: backoff.nextRetryAt })
      await releaseGateLease(db, tenant_id, message_id, worker_id, false, {
        next_retry_at: backoff.nextRetryAt ?? undefined,
        error,
      })

      return {
        success: false,
        gate_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        duration_ms: Date.now() - startedAt,
        error: message,
      }
    }

    await store.markSuccess(runId, Date.now() - startedAt)
    await completeGate()

    try {
      const { isCanonicalKeepDecision } = await import('../lanes/emailEnrichLane')
      if (isCanonicalKeepDecision(result.lane_a_decision)) {
        const { dispatchImmediateEmail } = await import('../immediateEmailDispatch')
        await dispatchImmediateEmail({ db, tenantId: tenant_id, messageId: message_id, lane: 'email.enrich' })
      }
    } catch {
      console.warn('[email-gate] immediate enrich handoff unavailable; heartbeat will recover')
    }

    return {
      success: true,
      gate_decision: result.lane_a_decision,
      lane_b_status: result.lane_b_status,
      lane_d_status: result.lane_d_status,
      duration_ms: Date.now() - startedAt,
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    await store.markError(
      runId,
      {
        code: retryLaneE ? 'EMAIL_GATE_RECOVERY_ERROR' : 'EMAIL_GATE_ERROR',
        message: err.message,
      },
      { next_retry_at: backoff.nextRetryAt }
    )

    await releaseGateLease(db, tenant_id, message_id, worker_id, false, {
      next_retry_at: backoff.nextRetryAt ?? undefined,
      error: {
        code: retryLaneE ? 'EMAIL_GATE_RECOVERY_ERROR' : 'EMAIL_GATE_ERROR',
        message: err.message,
      },
    })

    return {
      success: false,
      gate_decision: null,
      lane_b_status: null,
      lane_d_status: null,
      duration_ms: Date.now() - startedAt,
      error: err.message,
    }
  }
}
