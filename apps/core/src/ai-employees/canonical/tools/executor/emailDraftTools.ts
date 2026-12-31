import { getOwnedEmailReplyContext } from '../../../../db/repositories/emailMessage'
import { emailHtmlToText, textToEmailHtml } from '../../../../services/outbound/emailHtml'
import { draftTextWithoutSignature } from '../../../../services/outbound/drafts/draftSignature'
import { readCurrentMailAssessments } from '../../../../services/EmailMessageAssessmentRead'
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { coreEngine } from '../../../../coreengine/coreEngine'
import { tenantAccessService } from '../../../../services/TenantAccessService'
import { previewMailCompose } from '../../sources/mail-compose/compose'
import { chatMailStyleSource } from '../../sources/mail-compose/chatContext'
import { MailComposeError } from '../../sources/mail-compose/errors'
import { assertNoJudgedMailDraftPlaceholder, judgeMailDraftText } from '../../sources/mail-compose/validation'
import { defaultIntegrationAccountService } from '../../../../services/DefaultIntegrationAccountService'
import { DraftError, outboundDraftService, type MailboxDraftCreateResult } from '../../../../services/outbound/drafts/OutboundDraftService'
import { executeSaraInfoCapability } from '../../../../toolbroker/writes/SaraInfoCapability'
import { proposeMailComposeRule, mailComposePreviewSchema } from '../../sources/mail-compose/settings'
import { evaluateOutboundGateForSender } from '../../../../services/outbound/delivery/OutboundHardGateSettingService'
import { outboundGateMessage } from '../../../../services/outbound/delivery/OutboundHardGate'
import { principalMailRefusal, recordPrincipalMailRead } from './principalMailExposure'
import { policyDeniedError } from './errors'
import { getReferenceStore } from './references'
import { proactiveOperationRefusal, proactiveWakeSourcePredicate, readProactiveOperationBindings } from '../../../../services/ProactivePolicy'
import { findOpenBackgroundThreadDraft, readBackgroundReplyThread } from '../../../../services/ProactiveResponsibility'
import { getDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import {
  formatStructuredError,
  executionError,
  validationError,
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'

const MAIL_DRAFT_SETTINGS_PATH = '/settings/integrations#your-accounts'
const MAIL_DRAFT_REASONS = new Set([
  'MAIL_DRAFT_PERMISSION_REQUIRED',
  'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
  'MAIL_DRAFT_UNSUPPORTED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_INVALID_RECIPIENT',
  'PROVIDER_REJECTED',
  'SENDER_REAUTH_REQUIRED',
  'SENDER_NOT_PERMITTED',
  'PREFLIGHT_FAILED',
  'PROVIDER_OUTCOME_UNKNOWN',
])
const MAIL_DRAFT_ACCOUNT_SELECTION_REASONS = new Set([
  'reply_mailbox',
  'explicit_user_selection',
  'stored_default',
  'only_draft_capable_account',
  'unknown',
])
type WriterDraft = Awaited<ReturnType<typeof previewMailCompose>>
type DraftComposition = ReturnType<typeof mailComposePreviewSchema.parse>['composition']

function writerComposition(draft: WriterDraft): DraftComposition {
  return { workload: 'mail.compose', model: draft.model, provider: draft.provider, prompt_id: draft.prompt_id,
    trace_id: draft.trace_id, formality_source: draft.formality_source,
    reference_warnings: draft.thread_grounding.reference_warnings, intent_corrections: draft.thread_grounding.intent_corrections }
}

function writerStyleSource(draft: WriterDraft) {
  return { kind: draft.evidence.examples.length ? draft.evidence.sample_scope : 'writer_instruction',
    style_samples: draft.evidence.examples.length }
}

const noNewComposition = { kind: 'not_composed', style_samples: 0 }

function existingDraftReceipt(draftId: string, threadId: string) {
  return JSON.stringify({ status: 'ok', state: 'existing', outcome: 'executed_no_effect', canonical_receipt: true,
    sent: false, saved: false, style_source: noNewComposition, draft_id: draftId, draft_ref: `outbound_draft:${draftId}`,
    thread_ref: `email_thread:${threadId}`, message: 'I already have an unsent draft in this thread. I did not create or send another one.' })
}
/** Same durable step => same existing draft receipt; a new user turn is a new request. */
export function emailDraftRequestId(input: CanonicalAgentExecutorInput): string | null {
  const runtime = input.runtime
  const stepId = runtime?.stepId ?? runtime?.toolCallId
  if (!input.userId || !runtime?.sessionId || !runtime.runId || !stepId) return null
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        tenant: input.tenantId,
        user: input.userId,
        session: runtime.sessionId,
        run: runtime.runId,
        step: stepId,
        tool: 'email_draft_create',
      })
    )
    .digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

/** The draft owner verifies the live B binding and keeps review metadata outside mail content. */
export async function executeCanonicalAgentEmailDraftReviewCommentTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName !== 'email_draft_review_comment') return null
  const principal = getDatabaseTenantContext()?.canonicalAgentOperation
  if (!input.userId || !principal || principal.tenantId !== input.tenantId ||
      principal.userId !== input.userId || principal.sessionId !== input.runtime?.sessionId ||
      principal.runId !== input.runtime?.runId)
    return policyDeniedError('Only the authenticated background B run may comment on an owned draft.')
  const payload = parsed.data as { draft_id: string; comment: string }
  try {
    const draft = await outboundDraftService.setReviewComment(
      { tenantId: input.tenantId, userId: input.userId }, payload.draft_id, payload.comment
    )
    return JSON.stringify({ status: 'success', outcome: 'executed', canonical_receipt: true,
      draft_id: draft.id, draft_ref: `outbound_draft:${draft.id}`, draft_version: draft.version,
      review_comment: draft.review_comment, review_comment_author: draft.review_comment_author,
      review_comment_at: draft.review_comment_at, sent: false,
      message: 'Saved B review comment separately. Draft content and version are unchanged.' })
  } catch (error) {
    if (error instanceof DraftError) return formatStructuredError({
      error_code: error.statusCode === 403 ? 'POLICY_DENIED' : 'EXECUTION_ERROR',
      message: error.message, detected: { reason: error.code },
      runtime_retryable: false, planner_retryable: false,
    })
    throw error
  }
}

export async function executeCanonicalAgentEmailDraftTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName !== 'email_draft_create') return null
  const requestId = emailDraftRequestId(input)
  if (!input.userId || !requestId) {
    return validationError(
      'A mailbox draft requires the authenticated requesting user and durable session/run/step identity.'
    )
  }
  const payload = parsed.data as {
    mode?: 'preview' | 'draft'
    to_addrs?: Array<{ email: string; name?: string }>
    cc_addrs?: Array<{ email: string; name?: string }>
    subject?: string
    body_text: string
    reply_message_id?: string
    source_account_id?: string
    writing_rule?: string
  }
  // Draft creation now reads private correspondence. Apply the existing mail-reader authority,
  // including revoked/foreign-content principal checks, before any source/model request.
  if (await isChatThreadTenantVisible(ctx)) return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
  const mailReadInput = { ...input, referenceStore: getReferenceStore(input), toolName: 'workspace_read' as const, payload: { domain: 'email' } }
  const refusal = await principalMailRefusal(mailReadInput, ctx.db)
  if (refusal) return refusal
  let composed: WriterDraft | undefined
  let chatMailReads: readonly unknown[] | null = null
  let ownerRequest: string | undefined
  let ruleProposal: { rule: string; state: 'pending_owner_confirmation' | 'already_active'; location: string } | undefined
  let backgroundRun = false
  // Chat mail-writing calls produce the durable composer object. Model-selected preview
  // cannot silently downgrade the owner's draft request; Tasks/background retain preview.
  const previewOnly = () => payload.mode === 'preview' &&
    (input.runtime?.readSurface !== 'chat' || backgroundRun)
  const existingReplyDraft = async () => {
    if (previewOnly() || !payload.reply_message_id) return null
    const threadId = await readBackgroundReplyThread(ctx.db, { tenantId: input.tenantId,
      userId: input.userId!, replyMessageId: payload.reply_message_id })
    const draft = await findOpenBackgroundThreadDraft(ctx.db, { tenantId: input.tenantId, userId: input.userId!, threadId })
    return draft ? { id: draft.id, threadId } : null
  }
  let existingChatDraft: Awaited<ReturnType<typeof existingReplyDraft>> = null
  const chatComposition = (): DraftComposition => {
    const answeredBy = input.runtime?.answeredBy
    return {
      workload: 'mail.compose', model: answeredBy?.model ?? 'unknown', provider: answeredBy?.provider ?? 'unknown',
      prompt_id: answeredBy?.prompt_id ?? 'unknown', trace_id: input.runtime!.runId!, formality_source: 'Chat',
    }
  }
  const chatStyleSource = (recipients: readonly { email: string }[]) => chatMailReads
    ? chatMailStyleSource(chatMailReads, recipients.map(address => address.email))
    : { kind: 'read_receipt_unavailable', style_samples: 0 }
  const storeDecisionOptions = async (draft: Pick<MailboxDraftCreateResult['draft'], 'id' | 'version' | 'subject' | 'body_text' | 'body_html'>, composed: WriterDraft) => {
    // The draft owner has committed this exact version. Keep immutable option data outside
    // its replay snapshot and never attach newly generated alternatives to an old replay body.
    if (!Array.isArray(composed.alternatives) || !Array.isArray(composed.rejection_reasons))
      return { state: 'unavailable', reason: 'writer_options_missing' }
    // Compare the exact substantive message before associating new suggestions with a replay.
    // The saved plain alternative also contains Core's separately marked account signature.
    if (draft.subject !== composed.subject ||
        draftTextWithoutSignature(draft.body_text ?? '', draft.body_html) !== emailHtmlToText(textToEmailHtml(composed.body_text)))
      return { state: 'not_inserted', reason: 'draft_snapshot_differs_from_composition' }
    try {
      const { rows } = await sql<{ id: string }>`
        INSERT INTO public.decision_option_set
          (tenant_id,user_id,target_type,target_id,target_version,alternatives,rejection_reasons,producer,prompt_id,trace_id,model)
        SELECT d.tenant_id,d.user_id,'outbound_draft',d.id,d.version,
          ${JSON.stringify(composed.alternatives)}::jsonb,${JSON.stringify(composed.rejection_reasons)}::jsonb,
          ${backgroundRun ? 'background' : 'chat'},${composed.prompt_id},${composed.trace_id ?? null}::uuid,${composed.model}
        FROM public.outbound_draft d WHERE d.id=${draft.id}::uuid
          AND d.tenant_id=${input.tenantId}::uuid AND d.user_id=${input.userId}::uuid
          AND d.version=${draft.version} AND d.state='draft'
          AND d.subject=${draft.subject} AND d.body_text=${draft.body_text}
          AND d.body_html IS NOT DISTINCT FROM ${draft.body_html}
        ON CONFLICT (tenant_id,target_type,target_id,target_version) DO NOTHING RETURNING id
      `.execute(ctx.db)
      return { state: rows.length ? 'stored' : 'not_inserted',
        ...(rows.length ? { option_set_id: rows[0].id } : { reason: 'existing_options_or_draft_changed' }) }
    } catch {
      // A committed draft still exists. Do not claim composition failed or retry a provider write.
      return { state: 'failed', reason: 'decision_options_persistence_failed' }
    }
  }
  const savedDraftCard = (draft: MailboxDraftCreateResult['draft'], composition: DraftComposition) => {
    return draft && draft.bcc_addrs?.length === 0 && draft.attachments?.length === 0 && Array.isArray(draft.to_addrs) && Array.isArray(draft.cc_addrs)
      ? mailComposePreviewSchema.parse({
          schema: 'sara.mail-compose-preview.v1', request_id: requestId,
          draft_id: draft.id, draft_version: draft.version,
          send_available: !draft.body_html,
          subject: draft.subject, body_text: draft.body_text,
          to_addrs: draft.to_addrs.map(({ email, name }) => ({ email, ...(name ? { name } : {}) })),
          cc_addrs: draft.cc_addrs.map(({ email, name }) => ({ email, ...(name ? { name } : {}) })),
          reply_message_id: draft.reply_message_id, thread_id: draft.thread_id,
          source_account_id: draft.source_account_id,
          composition,
        }) : null
  }
  const reviseExistingDraft = async (existing: { id: string; threadId: string }, composed?: WriterDraft): Promise<string> => {
    const actor = { tenantId: input.tenantId, userId: input.userId! }
    const { subject, body_text } = composed ?? payload
    let recipient = 'das Gespräch'
    try {
      const before = await outboundDraftService.get(actor, existing.id)
      recipient = before.to_addrs?.[0]?.name || before.to_addrs?.[0]?.email || recipient
      // patch owns creator/editor proof, version fencing and preservation of the previous body.
      await input.runtime?.throwIfStopped?.()
      const draft = await outboundDraftService.patch(actor, existing.id, {
        request_id: requestId, expected_version: before.version,
        ...(subject !== undefined ? { subject } : {}),
        body_text, body_html: textToEmailHtml(body_text),
      })
      const decisionOptions = composed ? await storeDecisionOptions(draft, composed) :
        { state: 'unavailable', reason: 'chat_authored' }
      const card = savedDraftCard(draft, composed ? writerComposition(composed) : chatComposition())
      return JSON.stringify({
        ...(card ? { mail_compose: card } : {}),
        decision_options_storage: decisionOptions,
        style_source: composed ? writerStyleSource(composed) : chatStyleSource(draft.to_addrs ?? []),
        ...(composed ? {
          decision_option_validation: composed.decision_option_validation,
          thread_grounding: composed.thread_grounding,
          context_coverage: composed.context_coverage, calendar_availability: composed.calendar_availability,
          draft_notices: composed.draft_notices,
          stage_timings_ms: composed.stage_timings_ms, compose_trace_id: composed.compose_trace_id,
        } : { authoring_source: 'chat', send_requires_owner_click: true }),
        status: 'ok', state: 'updated', outcome: 'executed', canonical_receipt: true,
        saved: true, sent: false, draft_id: draft.id, draft_version: draft.version,
        draft_ref: `outbound_draft:${draft.id}`, thread_ref: `email_thread:${existing.threadId}`,
        reason: composed ? 'new facts in thread/calendar' : 'owner request in Chat',
        message: `Updated existing draft ${draft.id} to version ${draft.version}. No parallel draft was created.`,
        mailbox_provider_updated: false })
    } catch (error) {
      if (error instanceof DraftError && error.code === 'SARA_DRAFT_NOT_OWNED' &&
        input.runtime?.readSurface === 'chat' && !backgroundRun) {
        const composerPath = `/emails?draft=${existing.id}`
        const draftCreatedAt = error.details?.draft_created_at
        return formatStructuredError({
          error_code: 'POLICY_DENIED',
          message: `This email thread already has a draft from ${draftCreatedAt} without verified SARA authorship. The existing draft is available in the mail Composer at ${composerPath}.`,
          detected: {
            reason: error.code,
            draft_created_at: draftCreatedAt,
            composer_path: composerPath,
          },
          recovery: {
            strategy: 'inform_user',
            instruction: 'In the owner’s language, say when the existing draft was created (Vienna time), where it is, and that it was left untouched. Offer a new reply draft as text in chat or link to composer_path so the owner can revise the existing draft.',
          },
          runtime_retryable: false,
          planner_retryable: false,
        })
      }
      if (error instanceof DraftError && error.code === 'SARA_DRAFT_HUMAN_EDITED') {
        let info: string | null = null
        if (backgroundRun) {
          const payload = { title: 'Entwurf anpassen?',
            message: `Ich hätte den Entwurf an ${recipient} wegen neuer Fakten im Gespräch oder Kalender angepasst – soll ich? Deinen Text habe ich unverändert gelassen.`,
            source_ref: `email_thread:${existing.threadId}`, urgency: 'normal', needs_decision: true,
            decision_question: 'Soll ich den Entwurf wegen der neuen Fakten anpassen?' }
          const nextInput = { ...input, toolName: 'user_info_send' as const, payload }
          const denied = await proactiveOperationRefusal(ctx.db, nextInput)
          info = denied ?? await executeSaraInfoCapability({ ...ctx, input: nextInput, parsed: { data: payload } })
        }
        return JSON.stringify({ ...JSON.parse(existingDraftReceipt(existing.id, existing.threadId)),
          reason: 'SARA_DRAFT_HUMAN_EDITED', info_result: info ? JSON.parse(info) : null,
          message: 'The user edited this draft. I preserved their text. Ask the user before revising it.',
          corrective_action: 'Inform the user what would change and why; do not overwrite the draft.' })
      }
      if (error instanceof DraftError) return formatStructuredError({
        error_code: error.statusCode === 403 ? 'POLICY_DENIED' : 'EXECUTION_ERROR',
        message: error.message, detected: { reason: error.code }, runtime_retryable: false, planner_retryable: false,
      })
      throw error
    }
  }
  const writeMailDraft = () => previewMailCompose({
    tenantId: input.tenantId, userId: input.userId!,
    recipient: payload.to_addrs?.[0]?.email, intent: payload.body_text, subject: payload.subject,
    reply_message_id: payload.reply_message_id, sessionId: input.runtime?.sessionId,
    runId: input.runtime?.runId, chatThreadId: input.runtime?.chatThreadId,
    ownerRequest, intentSource: 'model_hint',
    options: previewOnly() ? 'none' : backgroundRun ? 'full' : 'reasons',
    onMailRead: result => recordPrincipalMailRead(mailReadInput, result),
    checkAccess: async () => {
      await input.runtime?.throwIfStopped?.()
      if (await principalMailRefusal(mailReadInput, ctx.db))
        throw new MailComposeError('MAIL_COMPOSE_ACCESS_WITHDRAWN', 'Mail access for this run was withdrawn. No draft was saved.', 403)
    },
    additionalRecipients: [...(payload.to_addrs?.slice(1) ?? []), ...(payload.cc_addrs ?? [])].map(address => address.email),
  })
  const compositionFailure = (error: unknown) => {
    if (!(error instanceof MailComposeError)) {
      const failure = error as { name?: unknown; code?: unknown } | null | undefined
      console.warn('[mail.compose.unclassified_error]', {
        name: typeof failure?.name === 'string' ? failure.name : null,
        code: typeof failure?.code === 'string' ? failure.code : null,
      })
    }
    return executionError(error instanceof MailComposeError ? error.message
      : 'Recipient-specific mail composition did not complete. No draft was saved or sent.',
    { composition_error_code: error instanceof MailComposeError ? error.code : 'MAIL_COMPOSE_UNAVAILABLE' },
    { strategy: 'inform_the_user_without_recreating_the_draft',
      ...(error instanceof MailComposeError ? { user_message: error.message, instruction: 'Tell the owner this same refusal, including the missing read, deadline and explicit retry/narrower-read recovery. Do not claim a shorter context was complete.' } : {}) }, { runtimeRetryable: false, plannerRetryable: false })
  }
  try {
    const bindings = await readProactiveOperationBindings(ctx.db, input)
    if (bindings.some(binding => binding.userId !== input.userId))
      return policyDeniedError('The background draft principal does not match the authenticated user.')
    backgroundRun = bindings.length > 0
    if (bindings.some(binding => binding.settings.prepare_mail_drafts === false))
      return formatStructuredError({ error_code: 'POLICY_DENIED',
        message: 'Mail draft preparation is disabled in your Proactive settings. Use user_info_send to explain what needs a reply and why.',
        detected: { reason: 'proactive_mail_drafts_disabled' },
        recovery: { strategy: 'inform_user', tool_name: 'user_info_send' },
        runtime_retryable: false, planner_retryable: false })
    if (backgroundRun && payload.reply_message_id) {
      const assessment = (await readCurrentMailAssessments(ctx.db, input.tenantId, input.userId,
        [`email_message:${payload.reply_message_id}`])).get(`email_message:${payload.reply_message_id}`)
      if (assessment?.status === 'complete' && assessment.important === false && assessment.needs_decision === false)
        return formatStructuredError({ error_code: 'POLICY_DENIED',
          message: 'Mail processing assessed this mail as not important with no decision needed. Do not prepare a reply draft; at most mention it through user_info_send.',
          detected: { reason: 'proactive_mail_assessed_no_reply', assessment },
          recovery: { strategy: 'inform_user', tool_name: 'user_info_send' },
          runtime_retryable: false, planner_retryable: false })
    }
    // A mail routine may repeat a completed tool call with a new step ID. Reuse only
    // a draft proven by a successful step in this exact run and still open for this reply.
    if (!previewOnly() && payload.reply_message_id && input.runtime?.sessionId && input.runtime.runId) {
      const session = await ctx.db.selectFrom('agent_session').select('session_type')
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.runtime.sessionId)
        .where('active_run_id', '=', input.runtime.runId).executeTakeFirst()
      if (session?.session_type === 'mail_routine') {
        const steps = await ctx.db.selectFrom('agent_session_step').select(['input_json', 'result_json'])
          .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.runtime.sessionId)
          .where('run_id', '=', input.runtime.runId).where('tool_key', '=', 'email_draft_create')
          .where('result_status', '=', 'success').orderBy('step_index', 'asc').execute()
        for (const step of steps) {
          if (step.input_json?.reply_message_id !== payload.reply_message_id) continue
          let receipt: any
          try { receipt = JSON.parse(step.result_json?.tool_result ?? '{}') } catch { continue }
          if (!receipt.saved || typeof receipt.draft_id !== 'string') continue
          const draft = await ctx.db.selectFrom('outbound_draft').select(['id', 'thread_id'])
            .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
            .where('id', '=', receipt.draft_id).where('reply_message_id', '=', payload.reply_message_id)
            .where('state', '=', 'draft').executeTakeFirst()
          if (draft) return JSON.stringify({ status: 'ok', state: 'existing', outcome: 'executed_no_effect',
            canonical_receipt: true, saved: true, sent: false, already_drafted: true,
            style_source: noNewComposition,
            draft_id: draft.id, draft_ref: `outbound_draft:${draft.id}` })
        }
      }
    }
    // Only a bound human turn supplies owner instructions. A verified system wake remains
    // an admitted execution source, but is never relabelled as the owner's literal request.
    const runtime = input.runtime
    if (runtime?.chatTurnId && runtime.sessionId && runtime.runId) {
      let sourceQuery = ctx.db.selectFrom('chat_turn as turn')
        .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
        .innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
        .select(['message.content', 'message.role'])
        .where('turn.tenant_id', '=', input.tenantId).where('thread.tenant_id', '=', input.tenantId)
        .where('turn.id', '=', runtime.chatTurnId)
        .where('turn.requested_by_user_id', '=', input.userId)
        .where('turn.agent_session_id', '=', runtime.sessionId).where('turn.active_run_id', '=', runtime.runId)
        .where('turn.status', '=', 'running').where('turn.cancel_requested_at', 'is', null)
        .whereRef('message.thread_id', '=', 'turn.thread_id')
        .where(sql<boolean>`(message.role = 'user' OR ${proactiveWakeSourcePredicate('turn', 'message')})`).where('message.ai_context_enabled', '=', true)
        .where('message.superseded_by_message_id', 'is', null).where('thread.owner_user_id', '=', input.userId)
      if (runtime.chatThreadId) sourceQuery = sourceQuery.where('turn.thread_id', '=', runtime.chatThreadId)
      if (runtime.sourceMessageId) sourceQuery = sourceQuery.where('message.id', '=', runtime.sourceMessageId)
      const source = await sourceQuery.executeTakeFirst()
      if (!source?.content) return policyDeniedError('The active owner request is no longer available. No draft was saved or sent.')
      if (source.role === 'user') ownerRequest = source.content
    }
    if (payload.writing_rule) {
      const access = await tenantAccessService.resolveTenantContextFresh({ userId: input.userId, requestedTenantId: input.tenantId })
      if (!access.isPlatformAdmin && access.tenantRole !== 'admin')
        return policyDeniedError('Workspace settings permission is required to save a mail writing rule. Nothing was saved.')
      const rule = payload.writing_rule.trim()
      let settings
      try {
        settings = await proposeMailComposeRule({ tenantId: input.tenantId, userId: input.userId, rule }, ctx.db)
      } catch (error) {
        if (!(error instanceof MailComposeError) || error.code !== 'MAIL_VOICE_TEXT_NOT_STYLE') throw error
        return JSON.stringify({ state: 'rejected_not_style', saved: false, sent: false,
          style_source: noNewComposition,
          code: error.code, error: error.message,
          writing_rule_proposal: { rule, state: 'rejected_not_style', location: '/automations' },
          recovery: { strategy: 'inform_user', instruction: 'Explain this rejection to the owner in their language. The writing rule was not saved and no draft was created. Ask for style wishes only; do not silently discard or rewrite the rejected rule.' } })
      }
      ruleProposal = { rule, state: settings.rules.includes(rule) ? 'already_active' : 'pending_owner_confirmation', location: '/automations' }
    }
    // Both new drafts and revisions in the bound owner Chat use the Chat-authored text.
    if (ownerRequest && runtime?.readSurface === 'chat' && !backgroundRun) {
      try {
        // Reuse the reply source admission before saving or looking up an existing draft.
        existingChatDraft = await existingReplyDraft()
      } catch {
        return policyDeniedError('The reply thread could not be rechecked. No draft was created or sent.')
      }
      // Use the Sent reads already completed by Chat for this turn.
      const reads = await ctx.db.selectFrom('agent_session_step')
        .select(sql<string | null>`result_json->>'tool_result'`.as('tool_result'))
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', runtime.sessionId!)
        .where('run_id', '=', runtime.runId!).where('tool_key', '=', 'workspace_read')
        .where('result_status', '=', 'success').execute().catch(() => null)
      chatMailReads = reads?.map(read => read.tool_result) ?? null
      assertNoJudgedMailDraftPlaceholder(await judgeMailDraftText({
        tenantId: input.tenantId, userId: input.userId, runId: runtime.runId,
        text: payload.subject ? `${payload.subject}\n\n${payload.body_text}` : payload.body_text,
        outgoingAttachmentCount: 0, isReply: Boolean(payload.reply_message_id), placeholderOnly: true,
      }))
    } else {
      composed = await writeMailDraft()
    }
    await input.runtime?.throwIfStopped?.()
    const withdrawn = await principalMailRefusal(mailReadInput, ctx.db)
    if (withdrawn) return withdrawn
  } catch (error) {
    return compositionFailure(error)
  }
  if (composed && previewOnly()) {
    // Resolve only observed owner-scoped context. The save route rechecks its current authority;
    // the browser never guesses a tenant or mailbox from the recipient or the chat model.
    let sourceAccountId: string | null = null
    let threadId: string | null = null
    if (payload.reply_message_id) {
      const original = await getOwnedEmailReplyContext({ tenantId: input.tenantId, trx: ctx.db }, input.userId, payload.reply_message_id)
      if (!original?.source_account_id || !original.thread_id)
        return validationError('The original reply mailbox is unavailable. No preview can be saved with guessed reply context.')
      sourceAccountId = original.source_account_id
      threadId = original.thread_id
    } else if (payload.source_account_id) {
      const account = await ctx.db.selectFrom('integration_account').select('id')
        .where('id', '=', payload.source_account_id).where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId).executeTakeFirst()
      if (!account) return policyDeniedError('The selected mail account is not available to this user.')
      sourceAccountId = account.id
    } else {
      const account = await defaultIntegrationAccountService.resolveDefaultAccount(input.tenantId, input.userId, 'mail')
      if (account.state === 'available') sourceAccountId = account.account.id
    }
    const toAddrs = payload.to_addrs?.length ? payload.to_addrs : [{ email: composed.recipient }]
    const ccAddrs = payload.cc_addrs ?? []
    const gate = await evaluateOutboundGateForSender(ctx.db, {
      tenantId: input.tenantId, userId: input.userId,
      recipients: { to: toAddrs, cc: ccAddrs },
    })
    const preview = mailComposePreviewSchema.parse({
      schema: 'sara.mail-compose-preview.v1', request_id: requestId,
      send_available: sourceAccountId !== null && gate.allowed,
      ...(!gate.allowed ? { send_unavailable_reason: outboundGateMessage(gate) } : {}),
      subject: composed.subject, body_text: composed.body_text,
      to_addrs: toAddrs,
      cc_addrs: ccAddrs, reply_message_id: payload.reply_message_id ?? null,
      thread_id: threadId, source_account_id: sourceAccountId,
      composition: writerComposition(composed),
    })
    return JSON.stringify({ state: 'preview', saved: false, sent: false, mail_compose: preview,
      style_source: writerStyleSource(composed),
      thread_grounding: composed.thread_grounding,
        context_coverage: composed.context_coverage, calendar_availability: composed.calendar_availability,
        draft_notices: composed.draft_notices,
      writing_context: composed.owner_request_context,
      ...(ruleProposal ? { writing_rule_proposal: ruleProposal } : {}) })
  }
  const { mode: _mode, writing_rule: _writingRule, ...draftPayload } = payload
  // The writer rechecks the thread after composing. Core also checks under the create lock.
  if (existingChatDraft || composed) {
    try {
      const existing = existingChatDraft ?? await existingReplyDraft()
      if (existing) return await reviseExistingDraft(existing, composed)
    } catch {
      return policyDeniedError('The reply thread could not be rechecked. No draft was created or sent.')
    }
  }
  const { subject, body_text } = composed ?? draftPayload
  const traceId = randomUUID()
  const result = await coreEngine.execute(
    {
      source: 'chat',
      lane: 'execution',
      tenant_id: input.tenantId,
      actor: { type: 'user', id: input.userId },
      principal_type: 'human',
      principal_id: input.userId,
      thread_id: input.runtime?.chatThreadId ?? undefined,
      active_hat_id: input.runtime?.activeHatId ?? null,
      idempotency_key: `email-draft:${requestId}`,
      raw_intent: { intent: 'email.draft.create', payload: { ...draftPayload,
        subject, body_text, body_html: textToEmailHtml(body_text), request_id: requestId } },
    },
    {
      traceId,
      authenticatedTenantId: input.tenantId,
      authenticatedUserId: input.userId,
      authenticatedChatTurnId: input.runtime?.chatTurnId ?? undefined,
      actorContext: {
        traceId,
        source: 'canonical-agent',
        actorType: 'ai_employee',
        actorId: input.agentId,
        tenantId: input.tenantId,
      },
    }
  )
  const created = (Array.isArray(result.data) ? result.data : []).find(
    (item: any) => item?.type === 'email.draft.create.result'
  ) as
    | {
        state: string
        draft_id?: string
        draft_snapshot?: MailboxDraftCreateResult['draft']
        subject?: string
        account_selection_reason?: string
        provider_draft?: { provider: string; id: string; account_id: string; account_email: string }
        error?: {
          code: string
          message: string
          status: number
          accounts?: Array<{ id: string; email: string; provider: string }>
          reason?: string
          settings_path?: string
          existing_draft_id?: string
          thread_id?: string
        }
      }
    | undefined
  if (result.status !== 'success' || result.execution?.status === 'error' || !created) {
    return executionError(
      'Mailbox draft creation did not complete; no send was requested.',
      { core_error_code: result.errors?.[0]?.code ?? null },
      { strategy: 'inform_the_user_without_recreating_the_draft' },
      { runtimeRetryable: false, plannerRetryable: false }
    )
  }
  if (created.state !== 'refused' && created.provider_draft && created.draft_id) {
    // Bind the card to the exact saved snapshot returned by the canonical draft owner,
    // never to a newly composed text paired with a separately fetched/current version.
    const draft = created.draft_snapshot
    const composition = composed ? writerComposition(composed) : chatComposition()
    const decisionOptions = composed && draft ? await storeDecisionOptions(draft, composed) :
      { state: 'unavailable', reason: composed ? 'draft_snapshot_missing' : 'chat_authored' }
    const preview = draft ? savedDraftCard(draft, composition) : null
    const accountSelectionReason =
      typeof created.account_selection_reason === 'string' &&
      MAIL_DRAFT_ACCOUNT_SELECTION_REASONS.has(created.account_selection_reason)
        ? created.account_selection_reason
        : 'unknown'
    return JSON.stringify({
      state: created.state,
      saved: true,
      sent: false,
      style_source: composed ? writerStyleSource(composed) : chatStyleSource(draft?.to_addrs ?? draftPayload.to_addrs ?? []),
      ...(ruleProposal ? { writing_rule_proposal: ruleProposal } : {}),
      composition: { workload: composition.workload, model: composition.model, prompt_id: composition.prompt_id,
        trace_id: composition.trace_id, formality_source: composition.formality_source,
        reference_warnings: composition.reference_warnings, intent_corrections: composition.intent_corrections },
      decision_options_storage: decisionOptions,
      ...(composed ? {
        writing_context: composed.owner_request_context,
        decision_option_validation: composed.decision_option_validation,
        thread_grounding: composed.thread_grounding,
        context_coverage: composed.context_coverage, calendar_availability: composed.calendar_availability,
        draft_notices: composed.draft_notices,
        stage_timings_ms: composed.stage_timings_ms, compose_trace_id: composed.compose_trace_id,
      } : { authoring_source: 'chat' }),
      action_log_id: result.action_log_id,
      draft_id: created.draft_id,
      ...(preview ? { mail_compose: preview, draft_version: preview.draft_version,
        send_available: preview.send_available, send_requires_owner_click: true } : {}),
      draft_ref: `outbound_draft:${created.draft_id}`,
      subject: created.subject,
      provider_draft: created.provider_draft,
      account_selection_reason: accountSelectionReason,
      account_selection_guidance: {
        source: 'account_selection_reason',
        unknown: 'do_not_claim_default',
        offer_other_accounts: false,
      },
    })
  }
  const error = created.error
  if (error) {
    if (error.code === 'PROACTIVE_THREAD_DRAFT_EXISTS' && error.existing_draft_id && error.thread_id) {
      try {
        const withdrawn = await principalMailRefusal(mailReadInput, ctx.db)
        if (withdrawn) return withdrawn
        return await reviseExistingDraft({ id: error.existing_draft_id, threadId: error.thread_id }, composed)
      } catch (error) {
        return compositionFailure(error)
      }
    }
    const accounts =
      error.code === 'MAIL_DRAFT_ACCOUNT_REQUIRED' && Array.isArray(error.accounts)
        ? error.accounts
        : []
    const choose = accounts.length >= 2
    const noCapableAccount = error.code === 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT'
    const reason =
      typeof error.reason === 'string' && MAIL_DRAFT_REASONS.has(error.reason)
        ? error.reason
        : undefined
    const settingsPath =
      noCapableAccount || error.settings_path === MAIL_DRAFT_SETTINGS_PATH
        ? MAIL_DRAFT_SETTINGS_PATH
        : undefined
    return formatStructuredError({
      error_code: choose
        ? 'AMBIGUOUS_MATCH'
        : error.status === 403
          ? 'POLICY_DENIED'
          : 'EXECUTION_ERROR',
      message: error.message,
      detected: {
        draft_error_code: error.code,
        ...(reason ? { reason } : {}),
        ...(settingsPath ? { settings_path: settingsPath } : {}),
        ...(choose ? { accounts } : {}),
      },
      recovery: choose
        ? {
            strategy: 'ask_user_to_choose_sender_with_response_choices',
            tool_name: 'chat_message_create',
            example: {
              response_choices: accounts.map(
                (account: { id: string; email: string; provider: string }) => ({
                  label: `${account.email} (${account.provider})`,
                  value: `${account.email} (${account.provider}, source_account_id=${account.id})`,
                })
              ),
            },
          }
        : {
            strategy: noCapableAccount
              ? 'connect_a_mail_account'
              : 'inform_the_user_without_recreating_the_draft',
            ...(settingsPath ? { example: { settings_path: settingsPath } } : {}),
          },
      runtime_retryable: false,
      planner_retryable: choose,
    })
  }
  return executionError(
    'The provider did not confirm a mailbox draft; do not recreate or claim it was sent.',
    undefined,
    undefined,
    { runtimeRetryable: false, plannerRetryable: false }
  )
}
