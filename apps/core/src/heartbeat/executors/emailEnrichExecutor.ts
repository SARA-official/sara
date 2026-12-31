import { restoreBulkEnrichmentSkipped, readEnrichmentEmailMessage, heartbeatEmailScope, updateHeartbeatCorrespondence } from '../../db/repositories/emailMessage'
import {runEmailEnrichSummary,writeEmailEnrichSummary} from './emailEnrichSummary'
import { emailIndexExecutionAllowed } from '../../services/email-index/EmailIndexReleaseExecution'
import { env } from '../../config/env'
import { clearUnstartedEmailLaneLease } from '../lease'
import { EmailReplyJudgmentService } from '../../services/EmailReplyJudgmentService'
import { isEmailMessageCorrespondence } from '../../services/MailIdentityService'
import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { createHeartbeatConfig } from '../config'
import { calculateBackoff } from '../backoff'
import { releaseEnrichLease } from '../lease'
import { createPipelineRunStore } from '../pipelineRunStore'
import { emailTriageService } from '../../services/EmailTriageService'
import { emailSenderPolicyService } from '../../services/EmailSenderPolicyService'
import { EMAIL_TRIAGE_DETERMINISTIC_STEP_B_FALLBACK_REASONS } from '../../services/emailTriageFallbackReasons'

export interface EmailEnrichJobData {
  tenant_id: string
  message_id?: string
  item_id?: string
  worker_id: string
}

export interface EmailEnrichResult {
  success: boolean
  summary: string | null
  action_items: string[]
  duration_ms: number
  error?: string
  skipped_reason?: 'index_release_ineligible' | 'not_correspondence' | 'ai_policy' | 'm7_not_selected' | 'm7_daily_limit' | 'm7_awaiting_restart' | 'm7_outside_cohort'
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}


export async function executeEmailEnrich(job: Job<EmailEnrichJobData>): Promise<EmailEnrichResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)

  const tenant_id = job.data.tenant_id
  const worker_id = job.data.worker_id
  const message_id = job.data.message_id ?? job.data.item_id
  if (!message_id) {
    throw new Error('Enrich job missing message identifier')
  }

  const message = await readEnrichmentEmailMessage(heartbeatEmailScope(tenant_id, db), message_id)

  if (!message) {
    throw new Error(`Email message not found: ${message_id}`)
  }

  const correspondence = isEmailMessageCorrespondence(message)
  if (!correspondence || !message.ai_allowed) {
    await clearUnstartedEmailLaneLease(db, tenant_id, message_id, worker_id, 'enrich')
    return { success: true, summary: null, action_items: [], duration_ms: Date.now() - startedAt, skipped_reason: correspondence ? 'ai_policy' : 'not_correspondence' }
  }

  if (!(await emailIndexExecutionAllowed(db,message))) {
    await clearUnstartedEmailLaneLease(db,tenant_id,message_id,worker_id,'enrich')
    return {success:true,summary:null,action_items:[],duration_ms:Date.now()-startedAt,skipped_reason:'index_release_ineligible'}
  }

  await new EmailReplyJudgmentService(db).recordObserved({ message })

  const claimResult = await store.claimEnrich({
    tenant_id,
    message_id,
    worker_id,
    metadata: {
      thread_id: message.thread_id,
      source_provider: message.source_provider,
    },
  })

  if (!claimResult.claimed && claimResult.reason === 'already_succeeded') {
    await releaseEnrichLease(db, tenant_id, message_id, worker_id, true)
    return { success: true, summary: message.ai_summary, action_items: [], duration_ms: 0 }
  }

  const runId = claimResult.run_id
  if (!runId) {
    throw new Error('Failed to claim pipeline run for enrich lane')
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

    await releaseEnrichLease(db, tenant_id, message_id, worker_id, false)

    return {
      success: false,
      summary: null,
      action_items: [],
      duration_ms: Date.now() - startedAt,
      error: 'Max retry attempts exceeded',
    }
  }

  try {
    const senderPolicy = await emailSenderPolicyService.resolvePolicyForSender({
      tenantId: tenant_id,
      userId: message.user_id,
      fromAddr: message.from_addr,
    })
    if (senderPolicy.action === 'deny') {
      const mergedFlags = {
        sender_policy: {
          action: senderPolicy.action,
          source: senderPolicy.source,
          reason: senderPolicy.reason,
          sender_email_norm: senderPolicy.sender_email_norm,
          domain_norm: senderPolicy.domain_norm,
          policy_id: senderPolicy.policy_id,
          policy_scope: senderPolicy.policy_scope,
          policy_selector: senderPolicy.policy_selector,
          checked_at: new Date().toISOString(),
        },
        triage_step_status: {
          step_a_done: true,
          step_b_done: false,
          skipped_reason: 'sender_policy_deny',
          generated_at: new Date().toISOString(),
        },
      }
      await updateHeartbeatCorrespondence(heartbeatEmailScope(tenant_id, db), message_id, {
          flags: sql`COALESCE(flags, '{}'::jsonb) || ${jsonb(mergedFlags)}`,
          ai_processing_state: 'skipped',
          ai_error: null,
        })

      await store.markSuccess(runId, Date.now() - startedAt)
      await releaseEnrichLease(db, tenant_id, message_id, worker_id, true)
      return {
        success: true,
        summary: message.ai_summary,
        action_items: [],
        duration_ms: Date.now() - startedAt,
      }
    }

    const triageSettings = await emailTriageService.getEffectiveSettings({
      tenantId: tenant_id,
      userId: message.user_id,
    })
    const m7Enabled = Boolean(triageSettings.m7?.enabled && triageSettings.enabled
      && triageSettings.ai_step_enabled && env.EMAIL_TRIAGE_ENABLED && env.EMAIL_TRIAGE_AI_STEP_ENABLED)

    // Bulk-banded KEEP mail reaches this branch to finish enrichment and feed without
    // calling the LLM. Preserve the existing M7 and explicit sender-policy overrides.
    // An explicit sender-policy allow overrides the band (the receipts path).
    if (senderPolicy.action !== 'allow' && !m7Enabled) {
      const latestQualification = await db
        .selectFrom('email_qualification')
        .select(['mailbox_context_json'])
        .where('tenant_id', '=', tenant_id)
        .where('email_id', '=', message_id)
        .orderBy('processed_at', 'desc')
        .limit(1)
        .executeTakeFirst()
      const mailboxContext = (latestQualification?.mailbox_context_json ?? null) as Record<
        string,
        unknown
      > | null
      if (mailboxContext?.bulk_band === 'bulk') {
        const mergedFlags = {
          triage_step_status: {
            step_a_done: true,
            step_b_done: false,
            skipped_reason: 'bulk_band',
            generated_at: new Date().toISOString(),
          },
        }
        await updateHeartbeatCorrespondence(heartbeatEmailScope(tenant_id, db), message_id, {
            flags: sql`COALESCE(flags, '{}'::jsonb) || ${jsonb(mergedFlags)}`,
            ai_processing_state: 'skipped',
            feed_state: 'skipped',
            ai_error: null,
          })

        await store.markSuccess(runId, Date.now() - startedAt)
        await releaseEnrichLease(db, tenant_id, message_id, worker_id, true)
        // Successful lease release writes completed; retain the bulk skip as the final state.
        await restoreBulkEnrichmentSkipped(heartbeatEmailScope(tenant_id, db), message_id)
        return {
          success: true,
          summary: message.ai_summary,
          action_items: [],
          duration_ms: Date.now() - startedAt,
        }
      }
    }

    const {summary,actionItems,deterministic,aiStep,contentPreview,parsedOutput,inputChars,totalChars}=
      await runEmailEnrichSummary(message,triageSettings)
    await new EmailReplyJudgmentService(db).recordObserved({
      message,modelOutput:inputChars===totalChars&&totalChars>0?parsedOutput??null:null,model:aiStep.model,
    })
    const stepBFallbackUsed = Boolean(aiStep.trace?.fallback_used)
    const stepBFallbackReason =
      aiStep.trace?.fallback_reason ?? aiStep.reasoning ?? 'AI Step B returned fallback output.'
    // Deterministic fallback reasons (ai_step_disabled, no_model_configured) are
    // configuration states: the deterministic result is the final outcome and the
    // message completes. Only genuine runtime failures fall through to 'failed'
    // (— enabled-but-unconfigured used to starve in 'failed').
    const m7SkippedReason = aiStep.m7 && ['not_selected', 'daily_limit', 'awaiting_restart', 'outside_cohort'].includes(aiStep.m7.status)
      ? `m7_${aiStep.m7.status}` as 'm7_not_selected' | 'm7_daily_limit' | 'm7_awaiting_restart' | 'm7_outside_cohort'
      : undefined
    const stepBDeterministicFallback =
      stepBFallbackUsed &&
      aiStep.trace?.fallback_reason != null &&
      EMAIL_TRIAGE_DETERMINISTIC_STEP_B_FALLBACK_REASONS.has(aiStep.trace.fallback_reason)

    try {
      if (!aiStep.m7 || !stepBFallbackUsed) await emailSenderPolicyService.createSuggestionFromClassification({
        tenantId: tenant_id,
        userId: message.user_id,
        emailMessageId: message_id,
        senderEmailNorm: await emailSenderPolicyService.resolveSenderEmail(message.from_addr),
        senderDisplay: typeof message.from_addr === 'string' ? message.from_addr : null,
        subject: message.subject,
        snippet: message.snippet,
        bodyText: message.body_text,
        category: aiStep.category,
        intent: aiStep.intent,
        confidence: aiStep.confidence,
        reasoning: aiStep.reasoning,
        config: {
          enabled: triageSettings.sender_suggestion_enabled,
          minConfidence: triageSettings.sender_suggestion_min_confidence,
          blacklistKeywords:
            triageSettings.sender_suggestion_blacklist_keywords.length > 0
              ? triageSettings.sender_suggestion_blacklist_keywords
              : triageSettings.sender_suggestion_keywords,
          whitelistKeywords: triageSettings.sender_suggestion_whitelist_keywords,
          matchFields: triageSettings.sender_suggestion_match_fields,
          matchMode: triageSettings.sender_suggestion_match_mode,
        },
      })
    } catch {
      // Suggestion queue is non-critical and must not fail enrich processing.
    }

    const mergedFlags = {
      mail_content_preview: contentPreview,
      triage_step_a: {
        route: deterministic.route,
        spam_score: deterministic.spam_score,
        sender_known: deterministic.sender_known,
        keyword_score: deterministic.keyword_score,
        attachment_score: deterministic.attachment_score,
        urgent_score: deterministic.urgent_score,
        important_score: deterministic.important_score,
        triage_score: deterministic.triage_score,
        sender_policy: deterministic.sender_policy,
        lexical_signals: deterministic.lexical_signals,
        reasons: deterministic.reasons,
        generated_at: new Date().toISOString(),
      },
      triage_step_b: aiStep,
      triage_step_status: {
        step_a_done: true,
        step_b_done: triageSettings.ai_step_enabled && !stepBFallbackUsed,
        ...(m7SkippedReason ? { skipped_reason: m7SkippedReason } : {}),
        step_b_fallback_used: stepBFallbackUsed,
        step_b_fallback_reason: stepBFallbackUsed ? stepBFallbackReason : null,
        generated_at: new Date().toISOString(),
      },
    }

    if (triageSettings.ai_step_enabled && stepBFallbackUsed && !stepBDeterministicFallback && !m7SkippedReason) {
      await writeEmailEnrichSummary(db,message,{ai_summary:summary,
          ai_action_items: jsonb(actionItems),
          flags: sql`COALESCE(flags, '{}'::jsonb) || ${jsonb(mergedFlags)}`,
          ai_processing_state: 'failed',
          ai_error: jsonb({
            code: 'STEP_B_FALLBACK',
            message: stepBFallbackReason,
          }),
        })

      await store.markError(
        runId,
        {
          code: 'STEP_B_FALLBACK',
          message: stepBFallbackReason,
        },
        { next_retry_at: backoff.nextRetryAt }
      )

      await releaseEnrichLease(db, tenant_id, message_id, worker_id, false, {
        next_retry_at: backoff.nextRetryAt ?? undefined,
      })

      return {
        success: false,
        summary,
        action_items: actionItems,
        duration_ms: Date.now() - startedAt,
        error: stepBFallbackReason,
      }
    }

    await writeEmailEnrichSummary(db,message,{ai_summary:summary,
        ai_action_items: jsonb(actionItems),
        flags: sql`COALESCE(flags, '{}'::jsonb) || ${jsonb(mergedFlags)}`,
        ai_processing_state: m7SkippedReason ? 'skipped' : 'completed',
        ai_error: null,
      })

    await store.markSuccess(runId, Date.now() - startedAt)
    await releaseEnrichLease(db, tenant_id, message_id, worker_id, true)

    if (!m7SkippedReason) {
      try {
        const { dispatchImmediateEmail } = await import('../immediateEmailDispatch')
        await dispatchImmediateEmail({ db, tenantId: tenant_id, messageId: message_id, lane: 'feed.materialize' })
      } catch {
        console.warn('[email-enrich] immediate feed handoff unavailable; heartbeat will recover')
      }
    }

    return {
      success: true,
      summary,
      action_items: actionItems,
      duration_ms: Date.now() - startedAt,
      ...(m7SkippedReason ? { skipped_reason: m7SkippedReason } : {}),
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))

    await store.markError(
      runId,
      {
        code: 'ENRICH_ERROR',
        message: err.message,
      },
      { next_retry_at: backoff.nextRetryAt }
    )

    await updateHeartbeatCorrespondence(heartbeatEmailScope(tenant_id, db), message_id, {
        ai_error: jsonb({ code: 'ENRICH_ERROR', message: err.message }),
      })

    await releaseEnrichLease(db, tenant_id, message_id, worker_id, false, {
      next_retry_at: backoff.nextRetryAt ?? undefined,
    })

    return {
      success: false,
      summary: null,
      action_items: [],
      duration_ms: Date.now() - startedAt,
      error: err.message,
    }
  }
}
