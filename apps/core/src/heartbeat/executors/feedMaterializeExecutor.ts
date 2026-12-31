import { readHeartbeatEmailMessage, heartbeatEmailScope } from '../../db/repositories/emailMessage'
import { emailIndexExecutionAllowed } from '../../services/email-index/EmailIndexReleaseExecution'
import { clearUnstartedEmailLaneLease } from '../lease'
import { isEmailMessageCorrespondence } from '../../services/MailIdentityService'
import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { calculateBackoff } from '../backoff'
import { releaseFeedLease } from '../lease'
import { createPipelineRunStore } from '../pipelineRunStore'
import { emailTriageService } from '../../services/EmailTriageService'
import { preparedFeedService } from '../../services/PreparedFeedService'
import { getOrCreateUnassignedHatId } from '../../services/hat-context'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

export interface FeedMaterializeJobData {
  tenant_id: string
  message_id?: string
  item_id?: string
  worker_id: string
}

export interface FeedMaterializeResult {
  success: boolean
  materialized: boolean
  duration_ms: number
  error?: string
  skipped_reason?: 'index_release_ineligible' | 'not_correspondence'
}

export async function executeFeedMaterialize(
  job: Job<FeedMaterializeJobData>
): Promise<FeedMaterializeResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)

  const tenant_id = job.data.tenant_id
  const worker_id = job.data.worker_id
  const message_id = job.data.message_id ?? job.data.item_id
  if (!message_id) {
    throw new Error('Feed materialize job missing message identifier')
  }

  const message = await readHeartbeatEmailMessage(heartbeatEmailScope(tenant_id, db), message_id)

  if (!message) {
    throw new Error(`Email message not found: ${message_id}`)
  }

  if (!isEmailMessageCorrespondence(message)) {
    await clearUnstartedEmailLaneLease(db, tenant_id, message_id, worker_id, 'feed')
    return { success: true, materialized: false, duration_ms: Date.now() - startedAt, skipped_reason: 'not_correspondence' }
  }

  if (!(await emailIndexExecutionAllowed(db,message))) {
    await clearUnstartedEmailLaneLease(db,tenant_id,message_id,worker_id,'feed')
    return {success:true,materialized:false,duration_ms:Date.now()-startedAt,skipped_reason:'index_release_ineligible'}
  }

  const claimResult = await store.claimFeedMaterialize({
    tenant_id,
    message_id,
    worker_id,
    metadata: {
      thread_id: message.thread_id,
      source_provider: message.source_provider,
    },
  })

  if (!claimResult.claimed && claimResult.reason === 'already_succeeded') {
    await releaseFeedLease(db, tenant_id, message_id, worker_id, true)
    return { success: true, materialized: true, duration_ms: 0 }
  }

  const runId = claimResult.run_id
  if (!runId) {
    throw new Error('Failed to claim pipeline run for feed lane')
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

    await releaseFeedLease(db, tenant_id, message_id, worker_id, false, {
      error: {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: 'Permanent error after max retry attempts',
      },
    })

    return {
      success: false,
      materialized: false,
      duration_ms: Date.now() - startedAt,
      error: 'Max retry attempts exceeded',
    }
  }

  try {
    const receivedAt = message.received_at ?? message.sent_at ?? new Date()
    const triageSettings = await emailTriageService.getEffectiveSettings({
      tenantId: tenant_id,
      userId: message.user_id,
    })
    const triage = await emailTriageService.evaluateMessage(
      {
        tenant_id,
        user_id: message.user_id,
        email_message_id: message_id,
        subject: message.subject,
        snippet: message.snippet,
        body_text: message.body_text,
        from_addr: message.from_addr,
        flags: message.flags,
      },
      triageSettings
    )

    const priorityScore = triage.route === 'spam' ? 0 : triage.triage_score

    await db
      .selectNoFrom(
        sql<boolean>`heartbeat_upsert_email_brief(
          ${tenant_id}::uuid,
          ${message.user_id}::uuid,
          ${message_id}::uuid,
          ${message.thread_id}::uuid,
          ${message.subject}::text,
          ${message.snippet ?? null}::text,
          ${receivedAt}::timestamptz,
          ${priorityScore}::integer,
          ${JSON.stringify({
            source: 'heartbeat-v1',
            triage: {
              route: triage.route,
              spam_score: triage.spam_score,
              sender_known: triage.sender_known,
              keyword_score: triage.keyword_score,
              attachment_score: triage.attachment_score,
              urgent_score: triage.urgent_score,
              important_score: triage.important_score,
              sender_policy: triage.sender_policy,
              lexical_signals: triage.lexical_signals,
              ai_step_enabled: triageSettings.ai_step_enabled,
              reasons: triage.reasons,
            },
          })}::jsonb,
          ${message.source_provider}::text,
          ${message.source_account_id}::uuid
        )`.as('upserted')
      )
      .executeTakeFirst()

    // Keep unified autonomy feed warm as heartbeat materializes prepared projections.
    // RLS on tenant/hats only exposes the tenant row to a context that carries a user of that tenant
    // (sara_app_tenant_select); the feed job carries tenant_id only, so the hat lookup ran blind and
    // threw HAT_CONTEXT_UNAVAILABLE on every run. Scope it to the message owner; no RLS or rights change.
    const unassignedHatId = await runWithDatabaseTenantContext(
      { tenantId: tenant_id, userId: message.user_id, tenantRole: 'worker', isPlatformAdmin: false },
      () => getOrCreateUnassignedHatId(db, tenant_id)
    )
    await preparedFeedService.compile({
      tenantId: tenant_id,
      userId: message.user_id,
      hatId: unassignedHatId,
      limit: Math.min(Math.max(triageSettings.feed_limit, 20), 120),
    })

    await store.markSuccess(runId, Date.now() - startedAt)
    await releaseFeedLease(db, tenant_id, message_id, worker_id, true)

    return {
      success: true,
      materialized: true,
      duration_ms: Date.now() - startedAt,
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))

    await store.markError(
      runId,
      {
        code: 'FEED_MATERIALIZE_ERROR',
        message: err.message,
      },
      { next_retry_at: backoff.nextRetryAt }
    )

    await releaseFeedLease(db, tenant_id, message_id, worker_id, false, {
      next_retry_at: backoff.nextRetryAt ?? undefined,
      error: {
        code: 'FEED_MATERIALIZE_ERROR',
        message: err.message,
      },
    })

    return {
      success: false,
      materialized: false,
      duration_ms: Date.now() - startedAt,
      error: err.message,
    }
  }
}
