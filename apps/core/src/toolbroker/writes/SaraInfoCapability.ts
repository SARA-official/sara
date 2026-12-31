import {todayDecisionOptionsSchema} from '@sara/contracts'
import { z } from 'zod'
import { sql } from 'kysely'
import { compileProviderSafeJsonSchema } from '../../ai-employees/canonical/tools/schemas'
import type { CanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import { projectModelMetadata } from '../../ai-employees/canonical/glossary/modelView'
import { PROACTIVE_KEY, readProactiveBinding, verifiedProactiveOperationPrincipal } from '../../services/ProactivePolicy'
import { proactiveNotificationRefusal } from '../../services/ProactiveDailyLimit'
import { NotificationService, type SaraDecisionOrigin } from '../../services/NotificationService'
import { KnowledgeRunAuthorityError, requireKnowledgeRunAuthority } from '../../services/atomic-units/KnowledgeRunAuthority'
import type { BResultInput } from '../../services/BResultService'

export const SARA_INFO_CAPABILITY_ID = 'user_info_send' as const
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const sourcePattern = new RegExp(`^(email_message|email_thread|task|calendar_event|person|contact|company):${UUID}$`, 'i')
const internalIdentifier = new RegExp(`${UUID}|\\b[a-z]{2,}(?:_[a-z0-9]{2,})+\\b|[\\[{]\\s*"[a-z_]+"\\s*:`, 'i')
const argumentsSchema = z.object({
  title: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1),
  source_ref: z.string().trim().min(1).nullable().optional().describe('Optional exact, currently readable reference returned by a reader, for example a topic T4, an atomic_unit for a rule or custom, or a calendar_event. Omit it when the question has no source.'),
  urgency: z.enum(['normal', 'time_critical']),
  needs_decision: z.boolean(),
  decision_question: z.string().trim().min(1).optional(),
  options: todayDecisionOptionsSchema.optional().describe('Your explicit decision choices, with labels in the user’s language and a semantic action_kind. This is data, never a tool call or execution grant. Use null when there are no concrete choices.'),
}).strict()

export function saraInfoCapabilityEntry(): CanonicalAgentToolRegistryEntry {
  const description = 'Ask the user through Info von SARA when you need an answer, or report an important Proactive finding. Use needs_decision=true to ask for a fact, a decision, a rule or a working custom, and write the full question in decision_question. Include an exact readable source_ref when useful, or omit it. The answer returns to the work or conversation that asked; the same open question shares one notification. Write in the user’s language without internal identifiers. In Proactive you can also send an important background finding with needs_decision=false and its source_ref. Use planner_report for system errors where it is offered.'
  const metadata = { action_class: 'H7' as const, version: '1.0.0', cardinality: 'one' as const, idempotent: true, side_effects: true,
    effect: 'write_internal', error_codes: ['AMBIGUOUS_MATCH', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'CIRCUIT_OPEN', 'CONFIRMATION_REQUIRED', 'CONFLICT', 'EXECUTION_ERROR', 'FORBIDDEN', 'IDEMPOTENCY_CONFLICT', 'MAIL_AUDIT_PRINCIPAL_MISMATCH', 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED', 'NOT_FOUND', 'OCC_ERROR', 'OWNER_CONTEXT_REQUIRED', 'PERMISSION_DENIED', 'POLICY_DENIED', 'POLICY_VIOLATION', 'RATE_LIMITED', 'REFERENCE_NOT_ACCESSIBLE', 'REPEATED_UNSUCCESSFUL_SEARCH', 'SCHEMA_VALIDATION_FAILED', 'SEARCH_PROVIDER_UNAVAILABLE', 'STALE_SOURCE', 'TOOL_RESULT_OVERSIZE', 'UNKNOWN_OPERATION', 'UPSTREAM_ERROR', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'VALIDATION_ERROR', 'VERSION_CONFLICT', 'WRITE_OUTCOME_UNCERTAIN', 'not_offered'],
    timeout_ms: 10_000, concurrency_class: 'mutation' as const, max_result_bytes: 32_768, registry_only: true }
  const inputSchema = compileProviderSafeJsonSchema(argumentsSchema)
  return { name: SARA_INFO_CAPABILITY_ID, description, schema: argumentsSchema, inputSchema, metadata,
    definition: { name: SARA_INFO_CAPABILITY_ID, description, inputSchema, metadata },
    scopes: ['chat', 'task', 'routine'], handlerKind: 'broker_internal_write', aliases: [] }
}

function refusal(error_code: string, message: string, reason?: string) {
  return JSON.stringify({ ...projectModelMetadata({ outcome: 'rejected', what: 'notification', canonical_receipt: false }),
    where: null, id: null, state_after: null, transition: null,
    error_code, message, ...(reason ? { reason } : {}), runtime_retryable: false })
}

/** Canonical readers recheck current source authority; routing and labels never come from the model. */
async function sourceFor(ctx: CanonicalAgentExecutorContext, sourceRef: string): Promise<{
  ref: string; entityType: BResultInput['subjectObjectType']; entityId: string; sourceLabel: string; href: string
} | null> {
  const { tenantId, userId } = ctx.input
  if (!sourcePattern.test(sourceRef)) return null
  const [kind, rawId] = sourceRef.toLowerCase().split(':')
  let id = rawId
  if (kind === 'email_message' || kind === 'email_thread') {
    const { EmailRetrievalGatewayService, parseEmailThreadRef, parseEmailMessageRef } = await import('../../services/retrieval/EmailRetrievalGatewayService')
    if (kind === 'email_thread') {
      const threadId = parseEmailThreadRef(sourceRef)
      const message = await ctx.db.selectFrom('email_message').select('id')
        .where('tenant_id', '=', tenantId).where('thread_id', '=', threadId)
        .where('deleted_at', 'is', null).where('direction', '=', 'inbound')
        .orderBy(sql`COALESCE(received_at, sent_at, ingested_at)`, 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
      if (!message) return null
      id = message.id
    } else id = parseEmailMessageRef(sourceRef)
    const ref = `email_message:${id}`
    const rows = await new EmailRetrievalGatewayService(ctx.db).readSourceTitleMetadata({ tenantId, userId: userId!, recordRefs: [ref] })
    const row = rows.find(row => row.ref === ref)
    return row ? { ref, entityType: 'email_message', entityId: id,
      sourceLabel: [row.subject, row.timestamp].filter(Boolean).join(' · '), href: `/emails?message=${id}&timeframe=all` } : null
  }
  // These readers have no caller-controlled mailbox expansion. A withdrawn source ref still wins.
  const objectType = kind === 'person' ? 'contact' : kind
  const withdrawn = await ctx.db.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', tenantId).where('object_type', 'in', kind === 'person' || kind === 'contact' ? ['person', 'contact'] : [objectType])
    .where('object_id', '=', id).where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null)]))
    .executeTakeFirst()
  if (withdrawn) return null
  if (kind === 'task') {
    const { CanonicalTaskReadGateway } = await import('../../services/read-adapters/CanonicalTaskReadGateway')
    const read = await new CanonicalTaskReadGateway(ctx.db).directLookup({ tenantId, userId: userId!, domain: 'task',
      readMode: 'detail', recordRef: sourceRef, count: 1, answerContract: 'verify', sourceDisclosure: true })
    const row = read.records[0]
    return row ? { ref: `task:${id}`, entityType: 'task', entityId: id, sourceLabel: String(row.title), href: `/tasks?task=${id}` } : null
  }
  if (kind === 'calendar_event') {
    const { CanonicalCalendarReadGateway } = await import('../../services/read-adapters/CanonicalCalendarReadGateway')
    const read = await new CanonicalCalendarReadGateway(ctx.db).detail({ tenantId, userId: userId!, domain: 'calendar',
      readMode: 'detail', recordRef: sourceRef, count: 1, answerContract: 'verify' })
    const row = read.records[0]
    return row ? { ref: `calendar_event:${id}`, entityType: 'calendar_event', entityId: id,
      sourceLabel: String(row.title ?? row.summary ?? ''), href: `/calendar?event=${id}` } : null
  }
  if (kind === 'person' || kind === 'contact') {
    const { ContactReadGatewayService, parseContactRecordRef } = await import('../../services/retrieval/ContactReadGatewayService')
    id = parseContactRecordRef(sourceRef)
    const read = await new ContactReadGatewayService(ctx.db).detail({ tenantId, contactId: id })
    const row = read.contacts[0]
    return row ? { ref: `person:${id}`, entityType: 'person', entityId: id, sourceLabel: row.display_name, href: `/contacts?contact=${id}` } : null
  }
  const { CompanyReadGatewayService, parseCompanyRecordRef } = await import('../../services/retrieval/CompanyReadGatewayService')
  id = parseCompanyRecordRef(sourceRef)
  const read = await new CompanyReadGatewayService(ctx.db).detail({ tenantId, companyId: id })
  const row = read.companies[0]
  return row ? { ref: `company:${id}`, entityType: 'company', entityId: id, sourceLabel: row.name, href: `/companies?company=${id}` } : null
}

async function decisionSource(ctx: CanonicalAgentExecutorContext, sourceRef: string) {
  if (sourcePattern.test(sourceRef)) return sourceFor(ctx, sourceRef)

  const { readBackgroundSourceObject } = await import('../../services/read-adapters/BackgroundWorkReadAdapter')
  const source = await readBackgroundSourceObject(ctx.db, { tenantId: ctx.input.tenantId, userId: ctx.input.userId! }, sourceRef)
  if (!source) return null
  const match = new RegExp(`^([a-z_]+):(${UUID})$`, 'i').exec(source.ref)
  return { ref: source.ref, sourceLabel: source.title, entityType: match?.[1] ?? null,
    entityId: match?.[2] ?? null, href: source.href }
}

async function askUser(ctx: CanonicalAgentExecutorContext, payload: z.infer<typeof argumentsSchema>): Promise<string> {
  const { tenantId, userId, agentId, runtime } = ctx.input
  if (!userId || !runtime?.stepId || !runtime.runLeaseOwner || !Number.isSafeInteger(runtime.runLeaseGeneration))
    return refusal('POLICY_DENIED', 'A current run with an authenticated user is required.')
  const question = payload.decision_question
  if (!question)
    return refusal('SCHEMA_VALIDATION_FAILED', 'Set decision_question when needs_decision is true.')

  const notify = async (db: typeof ctx.db) => {
    const authority = await requireKnowledgeRunAuthority(db, { tenantId, userId, sessionId: runtime.sessionId,
      runId: runtime.runId, stepId: runtime.stepId!, leaseOwner: runtime.runLeaseOwner!,
      leaseGeneration: runtime.runLeaseGeneration!, threadId: runtime.chatThreadId, turnId: runtime.chatTurnId,
      sourceMessageId: runtime.sourceMessageId })
    if (authority.agentId !== agentId)
      return refusal('POLICY_DENIED', 'A current run with an authenticated user is required.')
    const setting = await db.selectFrom('user_settings').select('value')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).executeTakeFirst()
    const preference = (setting?.value as { notify?: Parameters<typeof proactiveNotificationRefusal>[0] } | undefined)?.notify
    const notifyRefusal = proactiveNotificationRefusal(preference, true)
    if (notifyRefusal) return refusal('POLICY_DENIED', 'This info is switched off in the user’s notification settings.', notifyRefusal)

    const source = payload.source_ref ? await decisionSource({ ...ctx, db }, payload.source_ref) : null
    if (payload.source_ref && !source)
      return refusal('PERMISSION_DENIED', 'The source is not currently readable for the requesting user.')
    const origin: SaraDecisionOrigin = {
      session_id: runtime.sessionId, run_id: runtime.runId, step_id: runtime.stepId!,
      thread_id: runtime.chatThreadId ?? null, source_ref: source?.ref ?? null,
    }
    const carrier = authority.origin === 'proactive_wake' && runtime.sourceMessageId
      ? await db.selectFrom('chat_messages').select('message_params')
        .where('id', '=', runtime.sourceMessageId).where('thread_id', '=', runtime.chatThreadId!).executeTakeFirst()
      : null
    const wakeId = (carrier?.message_params as Record<string, unknown> | null)?.proactive_wake_id
    const provenance = { actor: 'sara_background' as const, requested_by_user_id: userId,
      session_id: runtime.sessionId, run_id: runtime.runId, step_id: runtime.stepId!,
      wake_id: typeof wakeId === 'string' ? wakeId : null }
    // Interactive questions share the existing Info inbox and its reply identity on every surface.
    const receipt = await new NotificationService(db).notifySaraInfo({
      tenantId, userId, title: payload.title, message: payload.message, sourceKey: source?.ref ?? null,
      sourceLabel: source?.sourceLabel ?? null, entityType: source?.entityType ?? null,
      entityId: source?.entityId ?? null, href: source?.href ?? '/decide',
      urgency: payload.urgency, needsDecision: true, decisionQuestion: question,
      options: payload.options?.length ? payload.options : null,
      decisionOrigin: origin, provenance,
    })
    if (!receipt.id || !receipt.created_at) return refusal('EXECUTION_ERROR', 'No question delivery is confirmed.')
    return JSON.stringify({ ...projectModelMetadata({ what: 'notification', id: receipt.id, where: `notification:${receipt.id}`,
      outcome: receipt.created ? 'executed' : 'executed_no_effect', canonical_receipt: true }),
      message: receipt.created ? 'I sent the question to the user.' : 'The question was already delivered.' })
  }
  return ctx.db.isTransaction ? notify(ctx.db) : ctx.db.transaction().execute(notify)
}

/** Called inside the canonical executor's existing principal-mail audit and runtime fences. */
export async function executeSaraInfoCapability(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  if (ctx.input.toolName !== SARA_INFO_CAPABILITY_ID) return null
  const { runtime, tenantId, agentId, userId } = ctx.input
  const parsed = argumentsSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) return refusal('SCHEMA_VALIDATION_FAILED', parsed.error.message)
  const payload = parsed.data
  if ([payload.title, payload.message, payload.decision_question ?? ''].some(value => internalIdentifier.test(value)))
    return refusal('SCHEMA_VALIDATION_FAILED', 'Remove internal identifiers from title and message.')
  if (payload.options?.some(option => internalIdentifier.test(option.label)))
    return refusal('SCHEMA_VALIDATION_FAILED', 'Remove internal identifiers from option labels.')
  if (payload.needs_decision) {
    try {
      return await askUser(ctx, payload)
    } catch (error) {
      if (error instanceof KnowledgeRunAuthorityError)
        return refusal('POLICY_DENIED', 'A current run with an authenticated user is required.')
      if ((error as {code?: string})?.code === 'not_found')
        return refusal('PERMISSION_DENIED', 'The source is not currently readable for the requesting user.')
      return refusal('EXECUTION_ERROR', 'The question could not be delivered; no delivery is confirmed.')
    }
  }
  if (!userId || !runtime?.sessionId || !runtime.runId || !runtime.chatThreadId || !runtime.chatTurnId ||
      !runtime.sourceMessageId || !runtime.stepId || !runtime.runLeaseOwner || !Number.isSafeInteger(runtime.runLeaseGeneration))
    return refusal('POLICY_DENIED', 'Offered only to SARA in the background.')
  const identity = { tenantId, agentId, userId, sessionId: runtime.sessionId, runId: runtime.runId,
    threadId: runtime.chatThreadId, turnId: runtime.chatTurnId,
    leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration! }
  if (!await verifiedProactiveOperationPrincipal(ctx.db, tenantId, agentId, identity))
    return refusal('POLICY_DENIED', 'Offered only to SARA in the background.')
  if (!payload.source_ref) return refusal('SCHEMA_VALIDATION_FAILED', 'Include the source_ref for a background finding.')
  try {
    const source = await sourceFor(ctx, payload.source_ref)
    if (!source || !source.sourceLabel) return refusal('PERMISSION_DENIED', 'The source is not currently readable for the requesting user.')
    const carrier = await ctx.db.selectFrom('chat_messages').select('message_params')
      .where('id', '=', runtime.sourceMessageId).where('thread_id', '=', runtime.chatThreadId).executeTakeFirst()
    if (!carrier || !await verifiedProactiveOperationPrincipal(ctx.db, tenantId, agentId, identity))
      return refusal('POLICY_DENIED', 'The background run is no longer current.')
    const current = await readProactiveBinding(ctx.db, tenantId, runtime.chatThreadId, userId)
    if (!current || current.settings.session_id !== runtime.sessionId || current.settings.agent_id !== agentId)
      return refusal('POLICY_DENIED', 'The background binding is no longer current.')
    const { BResultService } = await import('../../services/BResultService')
    const results = new BResultService(ctx.db)
    if (await results.outputViaCEnabled({ tenantId, userId })) {
      const wakeId = (carrier.message_params as Record<string, unknown> | null)?.proactive_wake_id
      const stored = await results.storeAndRoute({ tenantId, userId,
        sourceRef: source.ref, sourceLabel: source.sourceLabel,
        subjectObjectType: source.entityType, subjectObjectId: source.entityId,
        title: payload.title, originalSentence: payload.message, urgency: payload.urgency,
        needsDecision: payload.needs_decision, decisionQuestion: payload.decision_question,
        options: payload.needs_decision && payload.options?.length ? payload.options : null,
        provenance: { actor: 'sara_background', requested_by_user_id: userId, session_id: runtime.sessionId,
          run_id: runtime.runId, step_id: runtime.stepId, wake_id: typeof wakeId === 'string' ? wakeId : null } },
        { href: source.href, notify: current.settings.notify })
      if (!stored.id || !stored.created_at) return refusal('EXECUTION_ERROR', 'The result could not be stored; no storage is confirmed.')
      return JSON.stringify({ ...projectModelMetadata({ what: 'note', id: stored.id, where: `b_result:${stored.id}`,
        outcome: stored.created || stored.notification_created ? 'executed' : 'executed_no_effect', canonical_receipt: true }),
        message: stored.notification === 'suppressed' ? 'I stored the result for editorial processing; notification delivery is suppressed for this run origin.'
          : stored.created ? 'I stored the result for editorial processing.' : 'This exact result is already stored for editorial processing.' })
    }
    const notifyRefusal = proactiveNotificationRefusal(current.settings.notify, payload.needs_decision)
    if (notifyRefusal) return refusal('POLICY_DENIED', 'This info is switched off in the user’s notification settings.', notifyRefusal)
    const wakeId = (carrier.message_params as Record<string, unknown> | null)?.proactive_wake_id
    const receipt = await new NotificationService(ctx.db).notifySaraInfo({ tenantId, userId,
      title: payload.title, message: payload.message, sourceKey: source.ref, sourceLabel: source.sourceLabel,
      entityType: source.entityType, entityId: source.entityId, href: source.href,
      urgency: payload.urgency, needsDecision: payload.needs_decision, decisionQuestion: payload.decision_question,
      options: payload.needs_decision && payload.options?.length ? payload.options : null,
      provenance: { actor: 'sara_background', requested_by_user_id: userId, session_id: runtime.sessionId,
        run_id: runtime.runId, step_id: runtime.stepId, wake_id: typeof wakeId === 'string' ? wakeId : null } })
    if (!receipt.id || !receipt.created_at) return refusal('POLICY_DENIED', 'No info was delivered for this run origin.')
    return JSON.stringify({ ...projectModelMetadata({ what: 'notification', id: receipt.id,
      where: `notification:${receipt.id}`, ...(receipt.created ? { state_after: 'active', transition: 'activate' } : {}),
      outcome: receipt.created ? 'executed' : 'executed_no_effect', canonical_receipt: true }),
      ...(receipt.created ? {} : {state_after: null, transition: null}),
      message: receipt.created ? 'I informed the user.' : `already informed at ${receipt.created_at}` })
  } catch (error) {
    if ((error as {code?: string})?.code === 'not_found')
      return refusal('PERMISSION_DENIED', 'The source is not currently readable for the requesting user.')
    return refusal('EXECUTION_ERROR', 'The info could not be delivered; no delivery is confirmed.')
  }
}
