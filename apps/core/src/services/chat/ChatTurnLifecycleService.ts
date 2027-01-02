import { bindHotQueueJob, isHotChat } from './executionOwnership/runtime'
import { withChatLifecycleCheckout } from '../../config/database-connection-scope'
import { markLogolyticsChatFirstText } from '../../observability/logolytics'
import { excludeExternalAgentSession } from './ExternalSessionPredicate'
import { withChatSender } from './ChatSenderParams'
import { admittedPlannerQuestionTurn, hasPlannerQuestionTurnSource, plannerQuestionCarrierCandidate,
  plannerQuestionTurnSource, verifyPlannerQuestionTurnSource } from './PlannerQuestionCarrier'
import { agentWorkspaceRoute } from '../../ai-employees/canonical/runtime/agentWorkspaceRouting'
import * as lifecycleAgentSessions from '../../db/repositories/agentSession'
import { getChatTurn, getChatTurnByMessage, getChatTurnByRun } from '../../db/repositories/chat'
import type { TenantScope as LifecycleTenantScope } from '../../db/base'
import { proactiveFailureDetails, proactiveTerminalClock, proactiveTurnOutcome } from '../ProactiveWakeReliability'
import { readProactiveBinding } from '../ProactivePolicy'
import { verifiedProactiveWake } from '../ProactivePolicy'
import { auditLogService } from '../logging/AuditLogService'
import type { MutationContext } from '../logging/types'
import { mayEndSilently, OWNER_FEEDBACK_NO_REPLY, readChatOwnerFeedback } from './ChatOwnerFeedbackSource'
import { CHAT_ANSWERED_BY_MESSAGE_PARAM, CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { feedbackDownCorrection, feedbackDownInterjection } from './ChatOwnerFeedbackService'
import { dispatchChatMemoryPassAfterCommit, ensureChatMemoryPassJob, type ChatMemoryPassSource } from './memory-pass/ChatMemoryPassTrigger'
import { metadataMap } from '../../ai-employees/canonical/tools/metadata'
import { documentCriticalValues } from '../document-ocr/imagePageRead'
import { readMailComposeCardReceipt } from '../../ai-employees/canonical/sources/mail-compose/cardReceipt'
import { CHAT_MESSAGE_WAKE_CHANNEL, listenForChatMessageWake } from './ChatMessageWakeListener'
import { providerCompletionTimeoutMs } from '../providerEgress'
import { createWriteStatementsFinalFence, currentStepTimingsSnapshot, markStepTiming, recordStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { loadOrPinSourceTurnOwnerPrompt } from '../../ai-employees/canonical/sharedVoice'
import { detectCurrentMessageLanguage, loadCanonicalPromptPreferences } from '../../ai-employees/canonical/promptContext'
import type { ThinkingProfileFields } from '../../ai-runtime/capabilities/thinkingLevel'
import type { ChatResolvedEvent } from '../../ai-runtime/profiles/chatSettings'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import {
  getDatabase,
  type ChatMessageTable,
  type ChatTurnTable,
  type Database,
} from '../../config/database'
import type { Queue } from 'bullmq'
import type { CanonicalChatRunCommitAuthority } from '../../coreengine/types'
import {
  emitRuntimeEvent,
  emitRuntimeEvents,
  runtimeEventDedupId,
} from '../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { getWorkPlannerQueue, type AiEmployeeRunJobData } from '../../queues'
import { CHAT_TEST_ACTOR_PATTERN } from '../../ai-employees/types'
import { WorkPlannerQueueOutboxService } from '../../workplanner/WorkPlannerQueueOutboxService'
import { TOOL_BROKER_BRIEF_CAPABILITY_ID } from '../../workplanner/ToolBrokerBriefPlanBuilder'
import {
  getCapturedRuntimeEnvironment,
  type RuntimeEnvironment,
} from '../../config/runtimeEnvironment'
import { withIngressRuntimeProvenance } from '../../queues/runtimeQueueNames'
import { getRuntimeBuildMetadata } from '../RuntimeInstanceHeartbeatService'
import { isDemoRequestChatExecutionEnabled } from '../../config/demoRequestChatExecution'
import { chatQueueWaitEventDraft, readChatQueueBacklog } from './ChatQueueBacklog'
import { jsonbArray } from './chatJson'
import { knowledgeSupplementDeadlineAt } from './knowledgeSupplementWindow'
import { runEndNotice } from '../../db/operations/runEndNotice'
import { comparisonTestIngress, comparisonTestPermissions, getChatTurnSnapshotScope, chatKnowledgeReplyParams, readChatTurnStableSnapshot } from './ChatTurnSnapshot'
import {
  CHAT_MESSAGE_KEYS,
  backgroundHandoffSemanticFields,
  persistChatSemanticNotice,
  insertChatSemanticNotice,
  collectStoppedChatReply,
  readStoppedRunChanges,
  writeStoppedRunLine,
  runEndFacts,
  chatServerReplyParams,
  chatSourceOmissionMessageParams,
  chatSourceStatusNoticeMessageParams,
  completedWriteInterruptionNotice,
  loadStoppedChatSteps,
  runFailedSemanticFields,
  runStoppedSemanticFields,
  runFailureCode,
  preparationFailedSemanticFields,
  type ChatPreparationFailureNotice,
  type ChatProviderFailure,
  type ChatRunFailureLimit,
  type ChatSemanticMessageFields,
  providerFailedSemanticFields,
  chatProviderFailureContent,
  supersedeBackgroundHandoff,
  chatFeedbackReceiptSchema,
  type ChatTurnFeedback,
} from './chatSemanticMessages'
import { updateAgentSessionForCurrentRun, updateChatThreadForCurrentRun } from './ChatRunStateFence'
import { terminalChatSessionResetPatch } from './ChatSessionRecoveryService'
import { isAgentRuntimeDurabilityReady } from '../../ai-employees/canonical/runtime/schemaReadiness'
import { processDueSubprocessResultDeliveries } from '../../ai-employees/canonical/subprocess/resultDelivery'
import {
  consumeSubprocessResultPendingInputs,
  consumeTerminalChatSubprocessResultPendingInputInTransaction,
  appendSubprocessResultPendingEventInTransaction,
  chatSubprocessResultDeliveryReceiptSchema,
  subprocessResultPendingPayloadSchema,
  SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
  type SubprocessResultRuntimeInput,
  type ChatSubprocessResultDeliveryReceipt,
} from '../../ai-employees/canonical/subprocess/resultPendingInput'
import { acknowledgeSubprocessDeliveryInTransaction } from '../../ai-employees/canonical/subprocess/resultPersistence'
import {
  loadOldestPendingSessionWakeCause,
  retainPendingSessionWakeCauseInStatePatch,
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  SESSION_WAKE_CAUSE_SCHEMA,
  withSessionWakeCause,
} from '../../ai-employees/canonical/runtime/SessionWakeInbox'
import type {
  ChatAtomicUnitShadowDelivery,
  ChatAtomicUnitShadowHookResult,
} from './ChatAtomicUnitShadowHookService'
import {
  createChatAtomicUnitSourceRegistrationService,
  registerCanonicalChatMessageSource,
  type ChatAtomicUnitSourceRegistrationService,
} from './ChatAtomicUnitSourceRegistrationService'
import type {
  ChatAtomicUnitMaterializationTrigger,
  ChatAtomicUnitMaterializationTriggerInput,
} from './ChatAtomicUnitMaterializationTrigger'
import { createChatAtomicUnitMaterializationTrigger } from './ChatAtomicUnitMaterializationTrigger'
import {
  CHAT_RESPONSE_CHOICES_MESSAGE_PARAM,
  encodeChatResponseChoices,
  isValidTimeZone,
  type ChatResponseChoice,
} from '@sara/contracts'
import { failedJobRetention } from '../../queues/failedRetention'
import { reopenOnboardingGreeting, type OnboardingGreetingRetry } from './OnboardingGreetingRetry'

type DbExecutor = Kysely<Database> | Transaction<Database>

function withLifecycleRepositoryScope<T>(
  db: DbExecutor,
  tenantId: string,
  fn: (scope: LifecycleTenantScope) => Promise<T>,
): Promise<T> {
  if (db.isTransaction) return fn({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => fn({ tenantId, trx }))
}

async function readLifecycleRepositoryPages<Row>(
  read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>,
): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}

async function readLifecycleCompletedToolResults(db: DbExecutor, tenantId: string, sessionId: string, runId: string, toolKey: string) {
  const candidates = await readLifecycleRepositoryPages(after => withLifecycleRepositoryScope(db, tenantId, scope =>
    lifecycleAgentSessions.lifecycleListCompletedToolStepIdsPage(scope, sessionId, runId, toolKey, { after })))
  const results: Array<{ id: string; result_json: unknown }> = []
  for (const candidate of candidates) {
    const detail = await withLifecycleRepositoryScope(db, tenantId, scope =>
      lifecycleAgentSessions.lifecycleReadToolStepResult(scope, candidate.id))
    if (!detail) throw new Error('AGENT_SESSION_STEP_DETAIL_UNAVAILABLE')
    results.push(detail)
  }
  return results
}

type ChatTurnRecord = Selectable<ChatTurnTable>
type ChatMessageRecord = Selectable<ChatMessageTable>

export const CHAT_KNOWLEDGE_PENDING = 'chat.knowledge.pending' as const

export interface ChatAssetReadingRef { asset_id: string; asset_version_id: string }

export function chatAssetReadingRefs(scope: Record<string, any>): ChatAssetReadingRef[] {
  if (scope.asset_reading_refs === undefined) return []
  if (!Array.isArray(scope.asset_reading_refs) || scope.asset_reading_refs.some((ref: any) =>
      !ref || typeof ref.asset_id !== 'string' || !ref.asset_id || typeof ref.asset_version_id !== 'string' || !ref.asset_version_id)) {
    throw new Error('CHAT_ASSET_READING_REFERENCES_INVALID')
  }
  return scope.asset_reading_refs
}

/** Mechanical completeness proof for exact source-reader ranges; never grants source access. */
export function completeChatAssetReadingText(pages: Record<string, any>[], assetId: string, versionId: string) {
  const ranges = pages.filter(page => page.asset_id === assetId && page.asset_version_id === versionId)
  if (!ranges.length) return null
  let offset = 0
  let text = ''
  const hash = ranges[0]?.reading?.access?.content_hash
  const total = ranges[0]?.reading?.access?.full_text_char_count
  if (typeof hash !== 'string' || !Number.isSafeInteger(total) || total <= 0) return null
  for (const [index, page] of ranges.entries()) {
    const reading = page.reading
    const access = reading?.access
    if (reading?.asset?.id !== assetId || reading?.version?.id !== versionId || typeof reading.text_exact !== 'string' ||
        access?.content_hash !== hash || access.full_text_char_count !== total || access.range_start !== offset ||
        !Number.isSafeInteger(access.range_end) || access.range_end <= offset || access.range_end > total ||
        access.returned_char_count !== reading.text_exact.length ||
        !['complete', 'complete_for_request'].includes(access.coverage_status) ||
        access.has_more !== (index < ranges.length - 1)) return null
    text += reading.text_exact
    offset = access.range_end
  }
  return offset === total && text.length === total && createHash('sha256').update(text).digest('hex') === hash
    ? { text, contentHash: hash } : null
}

/** Reuses the governed exact-version reader; this is source data, never execution authority. */
export async function readChatAssetReadings(db: DbExecutor, input: {
  tenantId: string; userId: string; threadId: string; refs: ChatAssetReadingRef[]; reading?: 'pdf_text'
}) {
  const { executeCanonicalAgentSourceDetailTool, executeAssetTextLookupOne, resolveAssetAccess } =
    await import('../../ai-employees/canonical/tools/executor/sourceDetailTools')
  const pages: Record<string, any>[] = []
  const states: Array<ChatAssetReadingRef & { state: 'pending' | 'ready' | 'failed'; reason?: string; job_ids: string[] }> = []
  for (const ref of input.refs) {
    const ctx = { db, input: { tenantId: input.tenantId, userId: input.userId,
      toolName: 'document_lookup_one', runtime: { chatThreadId: input.threadId } },
      parsed: { data: { asset_id: ref.asset_id } } } as any
    const metadata = JSON.parse(await executeCanonicalAgentSourceDetailTool(ctx) ?? 'null')
    if (!metadata?.asset || metadata.asset.id !== ref.asset_id || metadata.asset.no_ai_usage !== false) {
      throw new Error('CHAT_ASSET_READING_SOURCE_ACCESS_DENIED')
    }
    const version = await db.selectFrom('asset_versions').select(['id', 'mime']).where('id', '=', ref.asset_version_id)
      .where('asset_id', '=', ref.asset_id).where('deleted_at', 'is', null).executeTakeFirst()
    if (!version) throw new Error('CHAT_ASSET_READING_VERSION_UNAVAILABLE')
    if (input.reading === 'pdf_text' && version.mime?.split(';', 1)[0]?.toLowerCase() !== 'application/pdf') throw new Error('CHAT_ASSET_READING_PDF_VERSION_REQUIRED')
    const jobs = await db.selectFrom('asset_processing_jobs').select(['id', 'status', 'job_type', 'last_error'])
      .where('tenant_id', '=', input.tenantId).where('asset_id', '=', ref.asset_id)
      .where('asset_version_id', '=', ref.asset_version_id).where('job_type', 'in', input.reading === 'pdf_text' ? ['ocr', 'text_extract'] : ['ocr']).execute()
    if (jobs.some(job => job.last_error?.code === 'ASSET_JOB_CANCELLED_BY_USER')) {
      states.push({ ...ref, state: 'failed', reason: 'ocr_cancelled_by_user', job_ids: jobs.map(job => job.id) })
      continue
    }
    const canonical = await db.selectFrom('asset_text').select(['asset_version_id', 'coverage_status', 'metadata_json', 'text_source'])
      .where('asset_version_id', '=', ref.asset_version_id).executeTakeFirst()
    if (!canonical) {
      states.push({ ...ref, state: jobs.some(job => ['pending', 'running'].includes(job.status)) ? 'pending' : 'failed',
        reason: jobs.length ? 'ocr_text_not_promoted' : 'ocr_job_unavailable', job_ids: jobs.map(job => job.id) })
      continue
    }
    const seen = new Set<string>()
    let cursor: string | undefined
    let contentHash: string | null = null
    const dualPages = new Set<number>()
    for (;;) {
      const page = JSON.parse(await executeAssetTextLookupOne(ctx, { ...ref, max_chars: 12_000, cursor,
        purpose: input.reading === 'pdf_text' ? 'chat_exact_version_pdf_text' : 'chat_exact_version_dual_reading' }, await resolveAssetAccess(ctx)))
      if (!page?.access || page.version?.id !== ref.asset_version_id || page.asset?.id !== ref.asset_id ||
          typeof page.text_exact !== 'string' || typeof page.access.has_more !== 'boolean' || typeof page.access.content_hash !== 'string' ||
          (contentHash !== null && contentHash !== page.access.content_hash)) throw new Error('CHAT_ASSET_READING_INCOMPLETE_OR_CHANGED')
      contentHash = page.access.content_hash
      for (const segment of page.access.source_segments ?? []) {
        if (segment.metadata?.dual_reading === true && typeof segment.metadata.tesseract?.text === 'string' &&
            typeof segment.metadata.image_model?.text === 'string' && Number.isSafeInteger(segment.page_number)) dualPages.add(segment.page_number)
      }
      pages.push({ ...ref, reading: page })
      if (page.access.has_more !== true) break
      if (typeof page.access.next_cursor !== 'string' || seen.has(page.access.next_cursor)) throw new Error('CHAT_ASSET_READING_CONTINUATION_UNAVAILABLE')
      cursor = page.access.next_cursor; seen.add(cursor)
    }
    const total = Number(canonical.metadata_json?.total_pages)
    const dualComplete = ['complete', 'complete_for_request'].includes(canonical.coverage_status) &&
      canonical.metadata_json?.dual_reading === true && Number.isSafeInteger(total) && total > 0 &&
      Number(canonical.metadata_json?.covered_pages) === total && canonical.metadata_json?.output_truncated !== true &&
      dualPages.size === total && [...dualPages].every(page => page >= 1 && page <= total)
    const coveredPages = canonical.metadata_json?.covered_page_numbers
    const pdfComplete = input.reading === 'pdf_text' && ['complete', 'complete_for_request'].includes(canonical.coverage_status) &&
      canonical.metadata_json?.output_truncated !== true &&
      Boolean(completeChatAssetReadingText(pages, ref.asset_id, ref.asset_version_id)) &&
      (canonical.text_source === 'pdf_native' || (canonical.text_source === 'ocr' && Number.isSafeInteger(total) && total > 0 &&
        Number(canonical.metadata_json?.covered_pages) === total && Array.isArray(coveredPages) &&
        new Set(coveredPages).size === total && coveredPages.length === total &&
        coveredPages.every(page => Number.isSafeInteger(page) && page >= 1 && page <= total)))
    const complete = input.reading === 'pdf_text' ? pdfComplete : dualComplete
    const active = jobs.some(job => ['pending', 'running'].includes(job.status))
    // Full canonical promotion is authoritative even before the producer settles its job row.
    // Partial dual-reading segments never make the declared page collection complete.
    states.push({ ...ref, state: complete ? 'ready' : active ? 'pending' : 'failed',
      ...(!complete ? { reason: input.reading === 'pdf_text' ? 'pdf_text_completion_or_coverage_unavailable' : 'dual_reading_completion_or_coverage_unavailable' } : {}), job_ids: jobs.map(job => job.id) })
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({ states: states.map(({ asset_id, asset_version_id, state, reason }) =>
    ({ asset_id, asset_version_id, state, reason })), pages: pages.map(page => ({
    asset_id: page.asset_id, asset_version_id: page.asset_version_id, content_hash: page.reading.access.content_hash,
    coverage: page.reading.access.coverage_status, segments: page.reading.access.source_segments,
  })) })).digest('hex')
  return { states, pages, fingerprint, pending: states.some(ref => ref.state === 'pending') }
}

/** Literal numeric use only: no semantic relevance inference and no full-reading replay. */
export function chatAssetReadingDiscrepancies(assets: Awaited<ReturnType<typeof readChatAssetReadings>>, answer: string) {
  const used = new Set(documentCriticalValues(answer))
  const seenPages = new Set<string>()
  return assets.pages.flatMap(page => (page.reading.access.source_segments ?? []).flatMap((segment: any) => {
    const identity = `${page.asset_id}:${page.asset_version_id}:${segment.page_number}`
    if (seenPages.has(identity)) return []
    const metadata = segment.metadata
    const left = metadata?.critical_disagreements?.tesseract
    const right = metadata?.critical_disagreements?.image_model
    if (!Array.isArray(left) || !Array.isArray(right) ||
        !left.every(value => typeof value === 'string') || !right.every(value => typeof value === 'string')) return []
    const differing = [...new Set([...left.filter(value => !right.includes(value)), ...right.filter(value => !left.includes(value))])]
    const usedValues = differing.filter(value => used.has(value))
    if (!usedValues.length || typeof metadata.tesseract?.text !== 'string' || typeof metadata.image_model?.text !== 'string') return []
    seenPages.add(identity)
    return [{ asset_id: page.asset_id, asset_version_id: page.asset_version_id, page_number: segment.page_number,
      marked_uncertain: true, answer_values_used: usedValues,
      tesseract: metadata.tesseract, image_model: metadata.image_model,
      critical_disagreements: metadata.critical_disagreements }]
  }))
}

/** Server-owned pending source, never a tool argument or a replacement primary turn. */
export async function readChatKnowledgeContinuation(db: DbExecutor, input: {
  tenantId: string; pendingId?: string; sessionId?: string; runId?: string; allowRunning?: boolean
}) {
  let query = db.selectFrom('agent_session_pending_event').selectAll()
    .where('tenant_id', '=', input.tenantId).where('event_type', '=', CHAT_KNOWLEDGE_PENDING)
    .where('processed_at', 'is', null)
  if (input.pendingId) query = query.where('id', '=', input.pendingId)
  else if (input.runId && input.sessionId) query = query.where('session_id', '=', input.sessionId)
    .where(sql<boolean>`event_payload ->> 'continuation_run_id' = ${input.runId}`)
  else return null
  const marker = await query.limit(1).executeTakeFirst()
  if (!marker) return null
  const scope = marker.event_payload as Record<string, any>
  if (!scope || !['thread_id', 'chat_turn_id', 'origin_run_id', 'user_message_id', 'requested_by_user_id']
    .every(key => typeof scope[key] === 'string' && scope[key].length > 0) ||
    !(scope.deadline_at === null || (typeof scope.deadline_at === 'string' && scope.deadline_at.length > 0 && Number.isFinite(Date.parse(scope.deadline_at)))) ||
    !['canary', 'control'].includes(scope.cohort) ||
    (scope.deadline_at !== null && Date.now() >= Date.parse(scope.deadline_at) && chatAssetReadingRefs(scope).length === 0)) return null
  const turn = await db.selectFrom('chat_turn').selectAll().where('tenant_id', '=', input.tenantId)
    .where('id', '=', scope.chat_turn_id).executeTakeFirst()
  if (!turn || turn.cancel_requested_at || turn.thread_id !== scope.thread_id ||
      turn.user_message_id !== scope.user_message_id || turn.agent_session_id !== marker.session_id ||
      turn.requested_by_user_id !== scope.requested_by_user_id ||
      (!(turn.status === 'completed' && turn.final_message_id) &&
        !(input.allowRunning && turn.status === 'running' && turn.active_run_id === scope.origin_run_id))) return null
  const session = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.getAgentSession(scope, marker.session_id))
  if (!session || session.status === 'cancelled' || session.source_entity_type !== 'chat_thread' ||
      session.source_entity_id !== scope.thread_id || session.agent_id !== turn.agent_id) return null
  if (input.runId) {
    const run = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRunInSession(scope, marker.session_id, input.runId!))
    if (scope.continuation_run_id !== input.runId || session.active_run_id !== input.runId ||
        !run || run.chat_turn_id || run.finished_at || !run.lease_owner || !run.lease_expires_at ||
        run.lease_expires_at <= new Date()) return null
  }
  const [{ TenantAccessService }, { ChatService }] = await Promise.all([import('../TenantAccessService'), import('../ChatService')])
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({ userId: scope.requested_by_user_id,
    requestedTenantId: input.tenantId })
  if (access.tenantId !== input.tenantId) return null
  const thread = await new ChatService(db).getThreadById(scope.thread_id, input.tenantId, scope.requested_by_user_id)
  if (!thread || thread.is_archived) return null
  if (![scope.origin_run_id, scope.continuation_run_id].includes(thread.last_agent_run_id)) {
    const sibling = await withLifecycleRepositoryScope(db, input.tenantId, repositoryScope =>
      lifecycleAgentSessions.lifecycleReadSiblingKnowledgeContinuation(repositoryScope, {
        sessionId: marker.session_id, lastRunId: thread.last_agent_run_id!, eventType: CHAT_KNOWLEDGE_PENDING,
        threadId: scope.thread_id, turnId: scope.chat_turn_id, messageId: scope.user_message_id,
        userId: scope.requested_by_user_id, originRunId: scope.origin_run_id,
      }))
    if (!sibling) return null
  }
  const latest = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', scope.thread_id)
    .where('role', '=', 'user').where(sql<boolean>`chat_messages.deleted_at IS NULL`)
    .orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst()
  if (latest?.id !== scope.user_message_id) return null
  const messages = await db.selectFrom('chat_messages').select(['id', 'content', 'role']).where('thread_id', '=', scope.thread_id)
    .where('id', 'in', [scope.user_message_id, turn.final_message_id].filter((id): id is string => Boolean(id)))
    .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
    .where('ai_context_enabled', '=', true).execute()
  const request = messages.find(message => message.id === scope.user_message_id && message.role === 'user')
  // The turn's final message is its answer, or the line of the system where there is none.
  const final = messages.find(message => message.id === turn.final_message_id)
  if (!request?.content || (!input.allowRunning && !final?.content)) return null
  return { marker, scope, turn, session, request: request.content, final: final?.content ?? '', finalMessageId: final?.id ?? null }
}

/** Called with the existing session/run wake locks held. No terminal primary row is reopened. */
export async function claimChatKnowledgeContinuation(db: DbExecutor, input: {
  tenantId: string; sessionId: string; runId: string; pendingId: string
}): Promise<boolean> {
  const current = await readChatKnowledgeContinuation(db, { tenantId: input.tenantId, pendingId: input.pendingId })
  if (!current || current.marker.session_id !== input.sessionId || current.scope.state !== 'ready' ||
      ((!Array.isArray(current.scope.recovery_refs) || !current.scope.recovery_refs.length) && !chatAssetReadingRefs(current.scope).length)) return false
  const previous = current.scope.continuation_run_id
  if (previous && previous !== input.runId) {
    const run = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRunInSession(scope, input.sessionId, previous))
    if (!run?.finished_at || current.scope.output_message_id) return false
  }
  if (current.session.active_run_id !== input.runId) return false
  const updated = await db.updateTable('agent_session_pending_event').set({ event_payload: {
    ...current.scope, continuation_run_id: input.runId,
  } }).where('tenant_id', '=', input.tenantId).where('id', '=', input.pendingId)
    .where('processed_at', 'is', null).returning('id').executeTakeFirst()
  return Boolean(updated)
}

/** Claim only a still-queued, currently readable message for the active run. */
export async function claimChatInterjection(db: DbExecutor, input: {
  tenantId: string; sessionId: string; runId: string; pendingId: string
}): Promise<string | null> {
  const row = await db.selectFrom('agent_session_pending_event as event')
    .innerJoin('chat_turn as turn', join => join.onRef('turn.tenant_id', '=', 'event.tenant_id')
      .onRef('turn.id', '=', 'event.id')
      .on(sql<boolean>`turn.id::text = event.event_payload->>'chat_turn_id'`))
    .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'event.session_id')
      .onRef('session.tenant_id', '=', 'event.tenant_id'))
    .select(['message.content', 'message.message_key', 'message.message_params',
      'message.id as message_id', 'event.created_at', 'event.event_payload'])
    .where('event.tenant_id', '=', input.tenantId).where('event.session_id', '=', input.sessionId)
    .where('event.id', '=', input.pendingId).where('event.event_type', '=', 'chat.user_message.interject')
    .where('event.processed_at', 'is', null).where('session.active_run_id', '=', input.runId)
    .where('turn.status', '=', 'queued').whereRef('turn.thread_id', '=', 'message.thread_id')
    .where(sql<boolean>`event.event_payload->>'thread_id' = turn.thread_id::text AND event.event_payload->>'message_id' = message.id::text`)
    .where(sql<boolean>`(event.event_payload->>'applied_run_id' IS NULL OR event.event_payload->>'applied_run_id' = ${input.runId})`)
    .where('message.role', '=', 'user').where('message.deleted_at', 'is', null)
    .where('message.ai_context_enabled', '=', true)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref ref WHERE ref.tenant_id = ${input.tenantId}::uuid
      AND ref.object_type = 'chat_message' AND ref.object_id = message.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`)
    .executeTakeFirst()
  if (!row || row.content === null) return null
  const payload = row.event_payload as Record<string, unknown>
  const updated = await db.updateTable('agent_session_pending_event')
    .set({ event_payload: { ...payload, applied_run_id: input.runId } })
    .where('tenant_id', '=', input.tenantId).where('id', '=', input.pendingId)
    .where(sql<boolean>`event_payload->>'chat_turn_id' = ${input.pendingId}`)
    .where(sql<boolean>`event_payload->>'message_id' = ${row.message_id}`)
    .where('processed_at', 'is', null).returning('id').executeTakeFirst()
  if (!updated) return null
  if (!payload.applied_run_id) recordStepTiming('turn.interject.read_after_ms', Math.max(0, Date.now() - new Date(row.created_at).getTime()))
  const correction = row.message_key === CHAT_OWNER_FEEDBACK_MESSAGE_KEY
    ? feedbackDownCorrection(row.message_params) : null
  return correction ? feedbackDownInterjection(correction.verdict) : row.content
}

/** ChatService calls this in its EXISTING message transaction, using server commit authority. */
export async function lockChatKnowledgeMessage(db: DbExecutor, input: {
  tenantId: string; threadId: string; authority: CanonicalChatRunCommitAuthority; now: Date
}) {
  const a = input.authority
  if (a.turnId || a.tenantId !== input.tenantId) return null
  const session = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, a.sessionId))
  const run = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.lockAgentSessionRun(scope, a.sessionId, a.runId))
  if (!session || session.active_run_id !== a.runId || !run || run.finished_at || run.lease_owner !== a.leaseOwner ||
      Number(run.lease_generation) !== a.leaseGeneration || !run.lease_expires_at || run.lease_expires_at <= input.now) return null
  // Match the existing null-turn/subprocess pattern: never acquire a turn lock after session.
  // The source turn is already completed/immutable. Stop serializes through this pending row.
  const marker = await db.selectFrom('agent_session_pending_event').selectAll().where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', a.sessionId).where('event_type', '=', CHAT_KNOWLEDGE_PENDING)
    .where(sql<boolean>`event_payload ->> 'continuation_run_id' = ${a.runId}`).forUpdate().executeTakeFirst()
  await db.selectFrom('chat_threads').select('id').where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.threadId).forNoKeyUpdate().executeTakeFirst()
  if (!marker) return null
  const scope = marker.event_payload as Record<string, any>
  if (scope.output_message_id && scope.thread_id === input.threadId) return { marker, scope, existingMessageId: String(scope.output_message_id), details: null as string | null, sourceOrigins: [] as unknown[] }
  if (marker.processed_at || scope.consumed_in_run_id !== a.runId || scope.thread_id !== input.threadId) return null
  const current = await readChatKnowledgeContinuation(db, { tenantId: input.tenantId, pendingId: marker.id, runId: a.runId })
  if (!current) return null
  // Recovery input was checked at egress; write checks the same current source rights again.
  const { getAtomicUnitProductionRuntime } = await import('../atomic-units/AtomicUnitProductionRuntime')
  const { containsChatKnowledgeDisclosure, readChatKnowledgeDisclosure } = await import('../atomic-units/AtomicUnitCanonicalAgentContextHost')
  const host = getAtomicUnitProductionRuntime(undefined, undefined, { ignoreHistoryWindow: true }).canonicalAgentContextHost
  if (!host && scope.recovery_refs?.length) return null
  const sourceDetails: string[] = []
  const sourceOrigins: unknown[] = []
  for (const recovery_ref of scope.recovery_refs ?? []) {
    const recovered = await host!.recoverClaimCollection({ tenant_id: input.tenantId, user_id: scope.requested_by_user_id,
      chat_thread_id: input.threadId, recovery_ref, cohort: scope.cohort })
    if (!recovered) return null
    let origins = recovered.injection.chat_origins
    if (scope.knowledge_disclosure === undefined) {
      // In-flight continuations from before per-claim disclosure still used the whole collection.
      if (!await recovered.injection.revalidateDisclosure?.()) return null
    } else {
      const current = await readChatKnowledgeDisclosure(recovered.chatInjection)
      const proof: unknown = scope.knowledge_disclosure?.[recovery_ref]
      if (!current.allowed || !containsChatKnowledgeDisclosure(current.proof, proof)) return null
      origins = proof.origins.map(hash => current.originsByHash.get(hash)!)
    }
    if (!Array.isArray(origins)) return null
    for (const origin of origins) {
      if ((origin.chat_title !== null && typeof origin.chat_title !== 'string') ||
          (origin.origin_at !== null && typeof origin.origin_at !== 'string')) return null
      sourceOrigins.push(origin)
      sourceDetails.push([origin.chat_title, origin.origin_at].filter(value => typeof value === 'string' && value.length > 0).join(' · '))
    }

  }
  const assetRefs = chatAssetReadingRefs(scope)
  if (assetRefs.length) {
    const assets = await readChatAssetReadings(db, { tenantId: input.tenantId, userId: scope.requested_by_user_id,
      threadId: input.threadId, refs: assetRefs })
    if (assets.pending || scope.asset_reading_fingerprint !== assets.fingerprint ||
        scope.asset_reading_delivery !== 'vision_discrepancy') return null
    if (!chatAssetReadingDiscrepancies(assets, current.final).length) return null
    for (const page of assets.pages) {
      sourceOrigins.push({ asset_id: page.asset_id, asset_version_id: page.asset_version_id,
        source_page: page.reading.access.source_segments?.map((segment: any) => segment.page_number),
        source_format: page.reading.version.mime, origin_at: page.reading.version.created_at })
      sourceDetails.push([page.reading.asset.original_filename, page.reading.version.created_at].filter(Boolean).join(' · '))
    }
  }
  return { marker, scope, existingMessageId: null as string | null, details: [...new Set(sourceDetails.filter(Boolean))].join('\n'), sourceOrigins }
}

export async function commitChatKnowledgeMessage(db: DbExecutor, input: {
  tenantId: string; runId: string; messageId: string; fence: NonNullable<Awaited<ReturnType<typeof lockChatKnowledgeMessage>>>; now: Date
}) {
  const updated = await db.updateTable('agent_session_pending_event').set({ event_payload: {
    ...input.fence.scope, state: 'delivered', output_message_id: input.messageId,
  } }).where('tenant_id', '=', input.tenantId).where('id', '=', input.fence.marker.id)
    .where('processed_at', 'is', null).where(sql<boolean>`event_payload ->> 'continuation_run_id' = ${input.runId}`)
    .returning('id').executeTakeFirst()
  if (!updated) throw new Error('KNOWLEDGE_CONTINUATION_OUTPUT_CAS_LOST')
}

export type ChatTurnStatus = ChatTurnTable['status']

export type ChatTurnRecoveryReason =
  | 'runtime_timeout'
  | 'stale_progress_timeout'
  | 'runtime_stalled'
  | 'queue_wait_timeout'
  | 'worker_failed'
  | 'run_interrupted'
  | 'silent_stop_guard'
  | 'max_iterations'
  | 'closing_delivery_failed'
  | 'research_not_started'
  | 'research_start_unconfirmed'
  | 'chat_reply_persistence_failed'
  /** A rejected chat_message_create that stored nothing, reported with its real cause. */
  | 'schema_validation_failed'
  | 'capability_not_loaded'

export interface ChatTurnDispatchResult {
  turn: ChatTurnRecord
  queueJobId: string
  executionMode: 'queue' | 'request'
  jobData: AiEmployeeRunJobData
}

export interface CompletedWriteRefusal {
  schema: 'sara.chat.completed-write-refusal.v1'
  runId: string
  turnId: string
  sessionId: string
  replacementRunId: string
  leaseOwner: string
  leaseGeneration: number
  refusedAt: string
}

/** Only a server-stamped, exact-run refusal can authorize the narrow recovery exception. */
export function readCompletedWriteRefusal(error: unknown): CompletedWriteRefusal | null {
  if (!error || typeof error !== 'object') return null
  const marker = (error as Record<string, unknown>).completed_write_refusal
  if (!marker || typeof marker !== 'object') return null
  const p = marker as Record<string, unknown>
  if (p.schema !== 'sara.chat.completed-write-refusal.v1' ||
      !['runId', 'turnId', 'sessionId', 'replacementRunId', 'leaseOwner', 'refusedAt']
        .every(key => typeof p[key] === 'string' && (p[key] as string).length > 0) ||
      !Number.isSafeInteger(p.leaseGeneration) || Number(p.leaseGeneration) < 1 ||
      !Number.isFinite(Date.parse(p.refusedAt as string))) return null
  return p as unknown as CompletedWriteRefusal
}

export type ChatTurnClaimResult =
  | {
      kind: 'claimed'
      turn: ChatTurnRecord
      /** Exact session version committed by the same transaction that claimed the turn. */
      sessionVersion: number
      /**
       * Present only when the claimed run's canonical pending-input consumer completed its exact
       * owner-bound reconstruction. Missing means the best-effort path was gated, fenced, or failed;
       * it must not be treated as an authoritative empty result set.
       */
      subprocessResultInputs?: SubprocessResultRuntimeInput[]
    }
  | {
      kind: 'terminal' | 'busy' | 'missing'
      completedWriteRefusal?: CompletedWriteRefusal
      turn: ChatTurnRecord | null
    }

export interface ChatTurnFinalizationResult {
  kind: 'created' | 'already_finalized' | 'cancelled' | 'stale' | 'missing'
  message: ChatMessageRecord | null
  turn: ChatTurnRecord | null
  metadataDropped?: boolean
  runtimeAuthority?: { step_id: string; step_settled: true }
}

export interface ChatTurnAssistantReplyInput {
  tenantId: string
  turnId: string
  sessionId: string
  runId: string
  content: string
  reasoningContent?: string | null
  usedSnippets?: unknown[] | null
  sources?: unknown[] | null
  focus?: import('zod').infer<typeof import('./ChatTurnFocus').chatFocusSchema>
  responseChoices?: ChatResponseChoice[]
  details?: string
  atomicUnitShadowPayload?: unknown
  /** Present only on the canonical executor path; never supplied by a model payload. */
  commitAuthority?: CanonicalChatRunCommitAuthority
  actionLogId?: string
  idempotencyKey?: string
}

function assistantReplyMessageParams(
  responseChoices?: ChatResponseChoice[],
  details?: string
): Record<string, string> {
  return {
    ...(responseChoices === undefined ? {} : {
      [CHAT_RESPONSE_CHOICES_MESSAGE_PARAM]: encodeChatResponseChoices(responseChoices),
    }),
    ...(details?.trim() ? { details } : {}),
  }
}

export interface ChatTurnAtomicUnitShadowHook {
  dispatch(input: {
    readonly delivery: ChatAtomicUnitShadowDelivery
    readonly payload: unknown
  }): Promise<ChatAtomicUnitShadowHookResult>
}

let registeredAtomicUnitShadowHook: ChatTurnAtomicUnitShadowHook | null = null
let registeredAtomicUnitMaterializationTrigger: ChatAtomicUnitMaterializationTrigger | null = null

export function registerChatTurnAtomicUnitShadowHook(
  hook: ChatTurnAtomicUnitShadowHook
): () => void {
  registeredAtomicUnitShadowHook = hook
  return () => {
    if (registeredAtomicUnitShadowHook === hook) registeredAtomicUnitShadowHook = null
  }
}

export function registerChatTurnAtomicUnitMaterializationTrigger(
  trigger: ChatAtomicUnitMaterializationTrigger
): () => void {
  registeredAtomicUnitMaterializationTrigger = trigger
  return () => {
    if (registeredAtomicUnitMaterializationTrigger === trigger) {
      registeredAtomicUnitMaterializationTrigger = null
    }
  }
}

export interface ChatBackgroundDependencyInput {
  tenantId: string
  turnId: string
  sessionId: string
  originRunId: string
  dependencyType: 'workplanner'
  dependencyRunId: string
  brokerRunId: string | null
}

export interface ChatBackgroundDependencyResultInput extends ChatBackgroundDependencyInput {
  dependencyStatus: string
  safeResult: Record<string, unknown>
}

export interface ChatBackgroundResearchReport {
  runId: string
  kind: 'interim' | 'closing' | 'addendum'
  revision: number
}

export function researchChatReportMessageId(input: {
  tenantId: string
  turnId: string
  researchRunId: string
  kind: ChatBackgroundResearchReport['kind']
  revision: number
}): string {
  return runtimeEventDedupId('chat-research-report', input.tenantId, input.turnId,
    input.researchRunId, input.kind, String(input.revision))
}

export interface ChatBackgroundDependencyFinalInput extends ChatBackgroundDependencyInput {
  content: string
  sources?: unknown[] | null
  evidenceResearchRunId?: string | null
  researchReport?: ChatBackgroundResearchReport
  /** Internal recovery CAS, never a model/client field or authority by itself. */
  expectedFailedMessageId?: string
  revalidateDisclosure?: () => Promise<boolean>
  messageParams?: Record<string, import('@sara/contracts').ApiErrorParam>
}

function backgroundDependencyModelPayload(input: ChatBackgroundDependencyResultInput) {
  return {
    schema: 'sara.chat.background-result.v1',
    dependency_type: input.dependencyType,
    status: input.dependencyStatus,
    result: input.safeResult,
  }
}

export interface ChatBackgroundResumeResult {
  kind: 'dispatched' | 'queued' | 'already_resumed' | 'cancelled' | 'terminal' | 'stale' | 'missing'
  turn: ChatTurnRecord | null
  queueJobId: string | null
}

export interface TerminalChatSubprocessDeliveryInput {
  tenantId: string
  threadId: string
  requesterUserId: string
  sessionId: string
  parentRunId: string
  parentSessionVersion: number
  expectedParentActiveRunId: string | null
  decisionStateBefore: string | null
  dispatchId: string
  subprocessId: string
  resultId: string
  resultKind: string
  reviewRevisionHash: string
  terminalStatus: 'completed' | 'deadline_exceeded'
  businessDeliveryIdentity: string
  deliveryLeaseOwner: string
  deliveryLeaseGeneration: number
  childSessionId: string
  childRunId: string
  brokerRunId: string
  evidenceResearchRunId: string
  workPlannerRunId: string
  content: string
  sources: unknown[]
  now: Date
  /** Existing delivery crash checkpoint; all writes still belong to the caller's transaction. */
  beforeAck?: () => Promise<void>
}

export type TerminalChatSubprocessDeliveryResult =
  | { kind: 'busy'; activeTurnId: string }
  | {
      kind: 'assistant_message'
      message: ChatMessageRecord
      receipt: ChatSubprocessResultDeliveryReceipt
      receiptRunId: string
      pendingEventId: string
    }
  | {
      kind: 'owner_inbox_only'
      receipt: ChatSubprocessResultDeliveryReceipt
      receiptRunId: string
      pendingEventId: string
    }

/** Stable identity owned by the existing Chat finalizer, not another continuation registry. */
export function terminalChatSubprocessReceiptRunId(input: {
  tenantId: string
  dispatchId: string
  resultId: string
}): string {
  return runtimeEventDedupId(
    'chat-subprocess-result-continuation',
    input.tenantId,
    input.dispatchId,
    input.resultId
  )
}

const TERMINAL_STATUSES = new Set<ChatTurnStatus>(['completed', 'failed', 'cancelled'])

export function isTerminal(status: ChatTurnStatus) {
  return TERMINAL_STATUSES.has(status)
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isTurnQueueable(status: ChatTurnStatus) {
  return status === 'queued' || status === 'dispatching'
}

function hasConflictingActiveOwner(
  turn: Pick<ChatTurnRecord, 'active_run_id' | 'agent_session_id'>,
  input: { runId?: string | null; sessionId?: string | null }
) {
  return Boolean(
    (input.runId && turn.active_run_id && turn.active_run_id !== input.runId) ||
    (input.sessionId && turn.agent_session_id && turn.agent_session_id !== input.sessionId)
  )
}

export function terminalChatTurnRecoveryCandidates(db: DbExecutor, tenantId: string, finishedBefore: Date) {
  return db.selectFrom('chat_turn as turn')
    .innerJoin('agent_session as session', join => join
      .onRef('session.tenant_id', '=', 'turn.tenant_id')
      .onRef('session.id', '=', 'turn.agent_session_id')
      .onRef('session.source_entity_id', '=', 'turn.thread_id'))
    .innerJoin('agent_session_run as run', join => join
      .onRef('run.tenant_id', '=', 'turn.tenant_id')
      .onRef('run.session_id', '=', 'session.id')
      .onRef('run.id', '=', 'turn.active_run_id'))
    .where('turn.tenant_id', '=', tenantId)
    .where('turn.status', '=', 'running')
    .where('turn.final_message_id', 'is', null)
    .where('turn.cancel_requested_at', 'is', null)
    .where('session.session_type', '=', 'chat')
    .where('session.source_entity_type', '=', 'chat_thread')
    .where('run.finished_at', '<=', finishedBefore)
    .where(eb => eb.or([
      eb('run.chat_turn_id', 'is', null),
      eb('run.chat_turn_id', '=', eb.ref('turn.id')),
    ]))
    .where(eb => eb.or([
      eb('session.active_run_id', 'is', null),
      eb('session.active_run_id', '=', eb.ref('run.id')),
    ]))
    .where(eb => eb.not(eb.exists(eb.selectFrom('agent_session_run as successor')
      .select('successor.id')
      .whereRef('successor.tenant_id', '=', 'turn.tenant_id')
      .whereRef('successor.session_id', '=', 'session.id')
      .whereRef('successor.chat_turn_id', '=', 'turn.id')
      .whereRef('successor.id', '!=', 'run.id')
      .where(next => next.or([
        next('successor.finished_at', 'is', null),
        next('successor.started_at', '>', finishedBefore),
      ])))))
}

function isInvalidJsonInputError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { code?: unknown; message?: unknown }
  return (
    record.code === '22P02' ||
    (typeof record.message === 'string' &&
      record.message.toLowerCase().includes('invalid input syntax for type json'))
  )
}

interface TerminalRunCounters {
  executedActionCount: number
  promptTokens?: number
  completionTokens?: number
}

function databaseNonNegativeInteger(value: unknown): number | null {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function completeProviderTokenTotal(input: {
  attemptCount: number
  outcomeCount: number
  tokenCount: number
  total: unknown
}): number | undefined {
  if (input.attemptCount !== input.outcomeCount || input.attemptCount !== input.tokenCount) {
    return undefined
  }
  if (input.attemptCount === 0) return 0
  return databaseNonNegativeInteger(input.total) ?? undefined
}

async function readTerminalRunCounters(
  trx: DbExecutor,
  input: { tenantId: string; runId: string; requireProviderAttempts?: boolean }
): Promise<TerminalRunCounters | null> {
  /* Serialize the terminalization against durable step writers. `beginStepRecord` and
     `settleStepRecord` lock this same run row; the terminal aggregate therefore observes every
     settled action that preceded the terminal write, while an unresolved write-ahead row remains
     explicitly unknown rather than being counted as executed. */
  const run = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockUnfinishedRun(scope, input.runId))
  if (!run) return null

  const stepAggregate = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleCountExecutedSteps(scope, input.runId))
  const executedActionCount = databaseNonNegativeInteger(stepAggregate.executed_action_count)
  if (executedActionCount === null) {
    throw new Error(`Invalid durable action count for agent run ${input.runId}`)
  }

  /* Step token columns are intentionally null in the current durable-step contract. Provider
     attempts are the write-ahead authority for model usage: persist a cumulative dimension only
     when every run-bound attempt has an outcome and a value for that dimension. A partial sum must
     never overwrite an existing counter as though it were complete. */
  const providerAggregate = await trx
    .selectFrom('ai_provider_attempt as attempt')
    .leftJoin('ai_provider_attempt_outcome as outcome', (join) =>
      join
        .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
        .onRef('outcome.attempt_id', '=', 'attempt.id')
    )
    .select([
      sql<number>`count(attempt.id)::integer`.as('attempt_count'),
      sql<number>`count(outcome.attempt_id)::integer`.as('outcome_count'),
      sql<number>`count(outcome.input_tokens)::integer`.as('input_token_count'),
      sql<number>`count(outcome.output_tokens)::integer`.as('output_token_count'),
      sql<string | null>`sum(outcome.input_tokens)::text`.as('prompt_tokens'),
      sql<string | null>`sum(outcome.output_tokens)::text`.as('completion_tokens'),
    ])
    .where('attempt.tenant_id', '=', input.tenantId)
    .where('attempt.run_id', '=', input.runId)
    .executeTakeFirstOrThrow()
  const attemptCount = databaseNonNegativeInteger(providerAggregate.attempt_count)
  const outcomeCount = databaseNonNegativeInteger(providerAggregate.outcome_count)
  const inputTokenCount = databaseNonNegativeInteger(providerAggregate.input_token_count)
  const outputTokenCount = databaseNonNegativeInteger(providerAggregate.output_token_count)
  // A successful model run with no persisted attempts has unknown ledger coverage. Absence
  // cannot prove zero usage; failure finalization retains its existing providerless-zero policy.
  if (input.requireProviderAttempts && attemptCount === 0) return { executedActionCount }
  const promptTokens =
    attemptCount !== null && outcomeCount !== null && inputTokenCount !== null
      ? completeProviderTokenTotal({
          attemptCount,
          outcomeCount,
          tokenCount: inputTokenCount,
          total: providerAggregate.prompt_tokens,
        })
      : undefined
  const completionTokens =
    attemptCount !== null && outcomeCount !== null && outputTokenCount !== null
      ? completeProviderTokenTotal({
          attemptCount,
          outcomeCount,
          tokenCount: outputTokenCount,
          total: providerAggregate.completion_tokens,
        })
      : undefined

  return {
    executedActionCount,
    ...(typeof promptTokens === 'number' ? { promptTokens } : {}),
    ...(typeof completionTokens === 'number' ? { completionTokens } : {}),
  }
}

function isUuid(value: string | null | undefined): value is string {
  return Boolean(
    value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
}

function readPendingEventBrowserTimeZone(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const timeZone = (value as Record<string, unknown>).browser_time_zone
  return isValidTimeZone(timeZone) ? timeZone : null
}

/** The exact durable message event owns its choice, including after a worker restart. */
export async function readChatTurnModel(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string,
  messageId?: string | null
): Promise<string | null> {
  if (!messageId) return null
  // The message event and its model choice are written once at ingress; every later round of the
  // same turn asks for the same row, so the identity read is held for the turn.
  const event = await readChatTurnStableSnapshot(
    `chat:turn_model:${tenantId}:${threadId}:${messageId}`,
    () => db
      .selectFrom('agent_session_pending_event')
      .select('event_payload')
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'chat.message.created')
      .where('dedupe_key', '=', `chat:user_message:${threadId}:${messageId}`)
      .executeTakeFirst())
  const payload = event?.event_payload as Record<string, unknown> | undefined
  return typeof payload?.chat_model === 'string' ? payload.chat_model : null
}

export const EXTERNAL_WAKE_MESSAGE_KEY = 'chat.runtime.externalWake'

export class ChatTurnLifecycleService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly atomicUnitShadowHook: ChatTurnAtomicUnitShadowHook | null = null,
    private readonly atomicUnitSourceRegistration: Pick<
      ChatAtomicUnitSourceRegistrationService,
      'register'
    > = createChatAtomicUnitSourceRegistrationService(db),
    private readonly atomicUnitMaterializationTrigger: ChatAtomicUnitMaterializationTrigger | null = null,
    private readonly requestExecutionEnabled: boolean = isDemoRequestChatExecutionEnabled()
  ) {}

  async createOrGet(
    input: {
      tenantId: string
      threadId: string
      userMessageId: string
      requestedByUserId: string | null
      agentId: string
      agentLoopVersion: string
      agentSessionId: string | null
      model?: string | null
      /** Validated ingress provenance, staged only for durable worker delivery. */
      testActor?: string
      runOrigin?: 'acceptance' | 'lane_test'
      chatToolSurface?: 'classic' | 'two_rail'
      /**
       * The conversation's thinking choice as sent with this message ('default' = the profile's
       * own setting). Stored beside `chat_model` on the turn's durable event; see
       * ai-runtime/profiles/chatThreadThinking.ts for why it lives there.
       */
      thinking?: string | null
      enginePreset?: 'auto' | 'fast' | 'deep'
      presetThinking?: ThinkingProfileFields
      chatSettings?: ChatResolvedEvent
    },
    executor: DbExecutor = this.db
  ): Promise<ChatTurnRecord> {
    if (input.model && !input.agentSessionId) {
      throw new Error('A chosen chat model requires a durable agent session.')
    }
    if (executor === this.db && !this.db.isTransaction) {
      // Retry only an aborted root transaction. The original committed user message and
      // (tenant_id,user_message_id) conflict key survive; neither message nor answer is replayed.
      // A caller-owned transaction must be retried by its owner, never from its aborted executor.
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await this.db.transaction().execute((transaction) => this.createOrGet(input, transaction))
        } catch (error) {
          if (attempt >= 2 || !error || typeof error !== 'object' ||
              !('code' in error) || error.code !== '40P01') throw error
        }
      }
    }
    // Arrival and privacy updates lock the source message before its thread. The INSERT's
    // implicit FK checks otherwise lock thread first, creating the inverse order. Lock ONLY
    // the joined message here; locking the thread as well would reintroduce that cycle.
    const source = await executor.selectFrom('chat_messages')
      .innerJoin('chat_threads', 'chat_threads.id', 'chat_messages.thread_id')
      .select(['chat_messages.role', 'chat_messages.message_key', 'chat_messages.semantic_type',
        'chat_messages.agent_session_id', 'chat_threads.owner_user_id'])
      .where('chat_threads.tenant_id', '=', input.tenantId)
      .where('chat_messages.thread_id', '=', input.threadId)
      .where('chat_messages.id', '=', input.userMessageId)
      .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
      .forKeyShare('chat_messages')
      .executeTakeFirst()
    if (!source) throw new Error('CHAT_TURN_SOURCE_MESSAGE_UNAVAILABLE')
    if (plannerQuestionCarrierCandidate(source)) {
      const planner = input.agentSessionId && await verifyPlannerQuestionTurnSource(executor, {
        tenantId: input.tenantId, threadId: input.threadId, ownerUserId: input.requestedByUserId,
        messageId: input.userMessageId, sessionId: input.agentSessionId, agentId: input.agentId,
      })
      if (!planner) throw new Error('PLANNER_QUESTION_SOURCE_UNVERIFIED')
    } else if (source.role === 'system') {
      // External machine inputs are valid carriers only in their own persisted external session.
      const externalWake = source.message_key === EXTERNAL_WAKE_MESSAGE_KEY &&
        source.semantic_type === 'system_notice' && source.owner_user_id === input.requestedByUserId &&
        input.agentSessionId && source.agent_session_id === input.agentSessionId &&
        await executor.selectFrom('agent_session as session')
          .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'session.source_entity_id')
            .onRef('thread.tenant_id', '=', 'session.tenant_id'))
          .select('session.id').where('session.tenant_id', '=', input.tenantId)
          .where('session.id', '=', input.agentSessionId).where('session.session_type', '=', 'external')
          .where('session.source_entity_type', '=', 'chat_thread').where('thread.id', '=', input.threadId)
          .where('session.agent_id', '=', input.agentId)
          .where('thread.category', 'is not', null).where('thread.external_key', 'is not', null)
          .executeTakeFirst()
      if (!externalWake && !await verifiedProactiveWake(executor, input.tenantId, input.threadId, input.userMessageId, input.requestedByUserId)) {
        throw new Error('PROACTIVE_WAKE_SOURCE_UNVERIFIED')
      }
    }
    const test = comparisonTestIngress.getStore()
    if (test) {
      const { CHAT_QUESTION_PACKAGE_VERSION } = await import('./ChatQuestionContextPackage')
      if (test.tenantId !== input.tenantId || test.threadId !== input.threadId ||
          test.userId !== input.requestedByUserId || !input.agentSessionId ||
          input.testActor !== 'lane:comparison-s12' || input.runOrigin !== 'acceptance' ||
          test.version !== CHAT_QUESTION_PACKAGE_VERSION ||
          test.permissions !== await comparisonTestPermissions(executor, test))
        throw new Error('COMPARE_TEST_BINDING_CHANGED')
      const message = await executor.selectFrom('chat_messages').select('id')
        .where('id', '=', input.userMessageId).where('thread_id', '=', test.threadId)
        .where('role', '=', 'user').where('ai_context_enabled', '=', true)
        .where(sql<boolean>`message_params #>> '{sender,class}' = 'owner_delegate' and md5(content) = ${test.digest}`)
        .executeTakeFirst()
      if (!message) throw new Error('COMPARE_TEST_SOURCE_CHANGED')
    }
    const now = new Date()
    const inserted = await executor
      .insertInto('chat_turn')
      .values({
        id: test?.turnId ?? randomUUID(),
        tenant_id: input.tenantId,
        thread_id: input.threadId,
        user_message_id: input.userMessageId,
        requested_by_user_id: input.requestedByUserId,
        agent_id: input.agentId,
        agent_loop_version: input.agentLoopVersion,
        agent_session_id: input.agentSessionId,
        active_run_id: null,
        queue_job_id: null,
        final_message_id: null,
        status: 'queued',
        terminal_reason: null,
        cancel_requested_at: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'user_message_id']).doNothing())
      .returningAll()
      .executeTakeFirst()

    if (inserted) {
      if ((input.model || input.thinking || input.enginePreset || input.testActor || input.runOrigin) && input.agentSessionId) {
        await executor
          .insertInto('agent_session_pending_event')
          .values({
            id: randomUUID(),
            session_id: input.agentSessionId,
            tenant_id: input.tenantId,
            event_type: 'chat.message.created',
            dedupe_key: `chat:user_message:${input.threadId}:${input.userMessageId}`,
            merge_key: 'chat.message.created',
            event_payload: {
              thread_id: input.threadId,
              message_id: input.userMessageId,
              chat_turn_id: inserted.id,
              ...(test ? { comparison_test: test } : {}),
              requested_by_user_id: input.requestedByUserId,
              ...(input.testActor ? { test_actor: input.testActor } : {}),
              ...(input.runOrigin ? { run_origin: input.runOrigin } : {}),
              ...(input.chatToolSurface ? { chat_tool_surface: input.chatToolSurface } : {}),
              ...(input.model ? { chat_model: input.model } : {}),
              ...(input.thinking ? { chat_thinking: input.thinking } : {}),
              ...(input.enginePreset ? { chat_engine_preset: input.enginePreset } : {}),
              ...(input.presetThinking ? { chat_preset_thinking: input.presetThinking } : {}),
              ...(input.chatSettings ? { chat_settings: input.chatSettings } : {}),
            },
            created_at: now,
            processed_at: null,
          })
          .execute()
      }
      return inserted
    }

    if (test) throw new Error('COMPARE_TEST_BINDING_USED')
    const existing = await getChatTurnByMessage(lifecycleAgentSessions.agentSessionScope(input.tenantId, executor),
      { threadId: input.threadId, messageId: input.userMessageId })
    if (!existing) {
      throw new Error(`Chat turn was not created for user message ${input.userMessageId}`)
    }
    return existing
  }

  async get(tenantId: string, turnId: string): Promise<ChatTurnRecord | null> {
    const row = await getChatTurn(lifecycleAgentSessions.agentSessionScope(tenantId, this.db), turnId)
    return row ?? null
  }

  async getByUserMessage(
    tenantId: string,
    threadId: string,
    userMessageId: string
  ): Promise<ChatTurnRecord | null> {
    const row = await getChatTurnByMessage(lifecycleAgentSessions.agentSessionScope(tenantId, this.db),
      { threadId, messageId: userMessageId })
    return row ?? null
  }

  async getByRun(tenantId: string, runId: string): Promise<ChatTurnRecord | null> {
    const row = await getChatTurnByRun(lifecycleAgentSessions.agentSessionScope(tenantId, this.db), runId)
    return row ?? null
  }

  private waitingHumanTurns(db: DbExecutor, tenantId: string, threadId: string) {
    return db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as source', join => join
        .onRef('source.id', '=', 'turn.user_message_id')
        .onRef('source.thread_id', '=', 'turn.thread_id'))
      .where('turn.tenant_id', '=', tenantId)
      .where('turn.thread_id', '=', threadId)
      .where('source.role', '=', 'user')
      .where('turn.status', 'in', ['queued', 'dispatching'])
      .where('turn.active_run_id', 'is', null)
      .where('turn.cancel_requested_at', 'is', null)
      .where('turn.final_message_id', 'is', null)
  }

  listWaitingHumanTurns(tenantId: string, threadId: string) {
    return this.waitingHumanTurns(this.db, tenantId, threadId)
      .select(['turn.id', 'turn.user_message_id', 'turn.created_at'])
      .orderBy('turn.created_at').orderBy('turn.id').execute()
  }

  async withdrawWaitingHumanTurn(input: {
    tenantId: string
    threadId: string
    turnId: string
    reason: 'cancelled_by_user' | 'cancelled_by_tenant_admin'
    adminAuditContext?: MutationContext
    /** The reader pressed Stop, so the chat says it. A message taken back from the queue says nothing. */
    stopped?: boolean
  }): Promise<boolean> {
    return this.db.transaction().execute(async trx => {
      // The worker claims under the same row lock. Once it owns the run, the ordinary Stop
      // action owns cancellation and this request cannot touch a different turn.
      const turn = await this.waitingHumanTurns(trx, input.tenantId, input.threadId)
        .selectAll('turn').where('turn.id', '=', input.turnId)
        .forNoKeyUpdate('turn').executeTakeFirst()
      if (!turn) return false

      await this.withdrawLockedTurn(trx, turn, input.reason, input.adminAuditContext)
      if (input.stopped) await this.sayStoppedBeforeRun(trx, turn)
      return true
    })
  }

  /**
   * The line of a turn that was stopped before a run began. The turn keeps no final message, so what waited for its
   * answer still reaches the next turn (preparedReceiptCandidate).
   */
  private async sayStoppedBeforeRun(trx: DbExecutor, turn: ChatTurnRecord) {
    const notice = await insertChatSemanticNotice(trx, {
      threadId: turn.thread_id, turnId: turn.id, sessionId: turn.agent_session_id, runId: null, content: null,
      fields: runStoppedSemanticFields(null),
    })
    if (!notice) throw new Error('CHAT_STOPPED_NOTICE_MISSING')
  }

  /** The click and its withdrawal share the source transaction. Never stop a different turn or synthesize a reply. */
  async withdrawOwnerFeedback(trx: DbExecutor, input: { tenantId: string; threadId: string; userId: string; messageId: string }) {
    const turn = await trx.selectFrom('chat_turn').selectAll()
      .where('tenant_id', '=', input.tenantId).where('thread_id', '=', input.threadId)
      .where('requested_by_user_id', '=', input.userId).where('user_message_id', '=', input.messageId)
      .forNoKeyUpdate().executeTakeFirst()
    const pending = turn && !turn.final_message_id && ['queued', 'dispatching', 'running'].includes(turn.status)
    if (pending) await this.withdrawLockedTurn(trx, turn, 'owner_feedback_withdrawn')
    return { turnId: turn?.id ?? null, dispatch: pending ? turn.agent_session_id : null }
  }

  private async withdrawLockedTurn(trx: DbExecutor, turn: ChatTurnRecord, reason: string, adminAuditContext?: MutationContext) {
    const now = new Date()
    if (turn.active_run_id) await this.completeTerminalState(trx, {
      tenantId: turn.tenant_id, turn, sessionId: turn.agent_session_id, runId: turn.active_run_id,
      decisionState: 'cancelled_by_user', runDecisionState: 'cancelled', sessionStatus: 'cancelled',
      stopReason: reason, errorJson: null, processedUserMessageId: turn.user_message_id, threadStatus: 'idle', completedAt: now,
    })
    const withdrawal = { status: 'cancelled' as const, terminal_reason: reason,
      active_run_id: null, cancel_requested_at: now, completed_at: now, updated_at: now }
    await trx.updateTable('chat_turn').set(withdrawal)
      .where('tenant_id', '=', turn.tenant_id).where('id', '=', turn.id).execute()

    if (turn.agent_session_id) {
      await trx.updateTable('agent_session_pending_event')
        .set({ processed_at: now, disposition: 'session_ended' })
        .where('tenant_id', '=', turn.tenant_id).where('session_id', '=', turn.agent_session_id)
        .where('event_type', '=', 'chat.message.created').where('processed_at', 'is', null)
        .where('event_payload', '@>', JSON.stringify({ chat_turn_id: turn.id })).execute()
    }

    await trx.updateTable('chat_threads')
      .set({ agent_status: 'idle', agent_status_updated_at: now, updated_at: now })
      .where('tenant_id', '=', turn.tenant_id).where('id', '=', turn.thread_id)
      .where('agent_status', '=', 'processing').where('last_agent_run_id', 'is', null)
      .where(eb => eb.not(eb.exists(eb.selectFrom('chat_turn').select('id')
        .where('tenant_id', '=', turn.tenant_id).where('thread_id', '=', turn.thread_id)
        .where('status', 'in', ['queued', 'dispatching', 'running', 'background']))))
      .execute()
    if (adminAuditContext) {
      await auditLogService.logMutation(trx, adminAuditContext, {
        action: 'update', entityType: 'chat_turn', entityId: turn.id,
        parentEntityType: 'chat_thread', parentEntityId: turn.thread_id,
        revisions: [{ tableName: 'chat_turn', recordPk: turn.id, op: 'U',
          before: { ...turn }, after: { ...turn, ...withdrawal } }],
      })
    }
  }

  async recordRuntimeProvenance(input: {
    tenantId: string
    turnId: string
    ingressEnvironment: RuntimeEnvironment | null
    ingressReleaseSha: string | null
    workerEnvironment: RuntimeEnvironment
    workerReleaseSha: string
  }): Promise<ChatTurnRecord | null> {
    const validReleaseSha = (value: string | null): value is string =>
      typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value)
    if (!validReleaseSha(input.workerReleaseSha)) {
      throw new Error('Chat turn worker release SHA is missing or invalid.')
    }
    if (
      (input.ingressEnvironment === null && input.ingressReleaseSha !== null) ||
      (input.ingressEnvironment !== null && !validReleaseSha(input.ingressReleaseSha))
    ) {
      throw new Error('Chat turn ingress provenance is incomplete or invalid.')
    }

    const updated = await this.db
      .updateTable('chat_turn')
      .set({
        // Ingress is immutable after the first trusted producer observation.
        // Worker identity is refreshed for every accepted execution attempt.
        ingress_environment: sql<
          ChatTurnTable['ingress_environment']
        >`COALESCE(ingress_environment, ${input.ingressEnvironment})`,
        ingress_release_sha: sql<
          string | null
        >`COALESCE(ingress_release_sha, ${input.ingressReleaseSha})`,
        last_worker_environment: input.workerEnvironment,
        last_worker_release_sha: input.workerReleaseSha,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.turnId)
      .where('status', 'in', ['queued', 'dispatching', 'running', 'background'])
      .returningAll()
      .executeTakeFirst()
    return updated ?? null
  }

  async retryDispatchFailure(input: {
    tenantId: string
    turnId: string
  }): Promise<ChatTurnRecord | null> {
    const retried = await this.db
      .updateTable('chat_turn')
      .set({
        status: 'queued',
        terminal_reason: null,
        queue_job_id: null,
        completed_at: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.turnId)
      .where(excludeExternalAgentSession('chat_turn'))
      .where('status', '=', 'failed')
      .where('terminal_reason', '=', 'worker_failed')
      .returningAll()
      .executeTakeFirst()
    return retried ?? null
  }

  retryOnboardingGreeting(input: OnboardingGreetingRetry) {
    return reopenOnboardingGreeting(this.db, input)
  }

  /** Requeue one expired preparation, before any model/tool execution, on the existing turn. */
  async retryExpiredPreparationOnce(input: {
    tenantId: string; threadId: string; sessionId: string; turnId: string; runId: string
    runtimeFailure: Record<string, unknown>
  }): Promise<boolean> {
    const original = input.runtimeFailure.original_error
    if (input.runtimeFailure.preparation_phase !== 'turn.bindings.capture' ||
        !isObjectRecord(original) || original.code !== 'RUN_LEASE_LOST') return false

    return this.db.transaction().execute(async trx => {
      // Same canonical claim order: turn -> session -> run. No external call is made in this scope.
      const turn = await trx.selectFrom('chat_turn').selectAll()
        .where('tenant_id', '=', input.tenantId).where('thread_id', '=', input.threadId)
        .where('id', '=', input.turnId).where('agent_session_id', '=', input.sessionId)
        .where(excludeExternalAgentSession('chat_turn'))
        .forNoKeyUpdate().executeTakeFirst()
      if (!turn) return false
      const retryKey = `chat:preparation-retry:${turn.id}`
      const marker = await trx.selectFrom('agent_session_pending_event').select('event_payload')
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('dedupe_key', '=', retryKey).executeTakeFirst()
      if (marker) {
        // A duplicate failed-job listener must not terminalize the queued/new successor turn.
        // A failure of that successor is a different run and receives no second automatic retry.
        return isObjectRecord(marker.event_payload) && marker.event_payload.origin_run_id === input.runId
      }
      if (isTerminal(turn.status) || turn.cancel_requested_at || turn.final_message_id ||
          turn.active_run_id !== input.runId || turn.status !== 'running') return false
      const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockChatSession(scope, input.sessionId, input.threadId))
      if (!session || session.status === 'cancelled' || session.active_run_id !== input.runId) return false
      const run = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockExpiredPreparationRun(scope, input, turn.id))
      if (!run?.lease_owner) return false
      const attempt = await trx.selectFrom('ai_provider_attempt').select('id')
        .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId).executeTakeFirst()
      const step = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleFindAnySessionRunStep(scope, input.sessionId, input.runId))
      if (attempt || step) return false
      // Reuse the exact durable ingress payload, including attachments and test attribution.
      const source = await trx.selectFrom('agent_session_pending_event').select(['id', 'event_payload'])
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.message.created')
        .where('dedupe_key', '=', `chat:user_message:${turn.thread_id}:${turn.user_message_id}`)
        .where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${turn.id}`)
        .where(sql<boolean>`event_payload ->> 'message_id' = ${turn.user_message_id}`)
        .orderBy('created_at', 'desc').limit(1).executeTakeFirst()
      if (!source || !isObjectRecord(source.event_payload)) return false
      const now = new Date()
      const snapshot = run.tool_scope_snapshot_json as Record<string, unknown> | null
      const attribution: Record<string, string> = {}
      if (snapshot?.origin === 'acceptance' || snapshot?.origin === 'lane_test') attribution.run_origin = snapshot.origin
      if (typeof snapshot?.test_actor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(snapshot.test_actor)) {
        attribution.test_actor = snapshot.test_actor
      }
      // This processed marker is not a semantic wake. Keeping it in the existing durable inbox
      // makes the once decision survive worker death and subsequent queue recovery.
      await trx.insertInto('agent_session_pending_event').values({
        id: randomUUID(), tenant_id: input.tenantId, session_id: input.sessionId,
        event_type: 'chat.preparation.retry', dedupe_key: retryKey, merge_key: null,
        event_payload: { schema: 'sara.chat-preparation-retry.v1', origin_run_id: input.runId,
          chat_turn_id: turn.id, message_id: turn.user_message_id, thread_id: turn.thread_id,
          original_error_code: 'RUN_LEASE_LOST', preparation_phase: 'turn.bindings.capture' },
        created_at: now, processed_at: now, disposition: 'record_only',
      }).execute()
      const retired = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleRetirePreparationRun(scope, input, turn.id, { owner: run.lease_owner!, generation: run.lease_generation }, now))
      if (!retired) throw new Error('CHAT_PREPARATION_RETRY_RUN_FENCED')
      const pendingWake = await loadOldestPendingSessionWakeCause({ db: trx,
        tenantId: input.tenantId, sessionId: input.sessionId })
      const sessionPatch = retainPendingSessionWakeCauseInStatePatch(terminalChatSessionResetPatch(now), {
        targetStatus: 'active', currentNextRecheckAt: session.next_recheck_at,
        requestedNextRecheckAt: null, pendingWakeAt: pendingWake?.availableAt ?? null,
      })
      const released = await updateAgentSessionForCurrentRun({ db: trx, tenantId: input.tenantId,
        sessionId: input.sessionId, runId: input.runId, patch: sessionPatch })
      if (!released) throw new Error('CHAT_PREPARATION_RETRY_SESSION_FENCED')
      await trx.updateTable('agent_session_pending_event').set({
        processed_at: null, disposition: null, event_payload: { ...attribution, ...source.event_payload },
      }).where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('id', '=', source.id).execute()
      const queued = await trx.updateTable('chat_turn').set({ status: 'queued', active_run_id: null,
        queue_job_id: `ai_employee_chat_turn_${turn.id}_preparation_retry`, terminal_reason: null,
        completed_at: null, updated_at: now,
      }).where('tenant_id', '=', input.tenantId).where('id', '=', turn.id)
        .where('active_run_id', '=', input.runId).where('status', '=', 'running')
        .where('final_message_id', 'is', null).where('cancel_requested_at', 'is', null)
        .returning('id').executeTakeFirst()
      if (!queued) throw new Error('CHAT_PREPARATION_RETRY_TURN_FENCED')
      await updateChatThreadForCurrentRun({ db: trx, tenantId: input.tenantId,
        threadId: input.threadId, runId: input.runId, patch: { agent_status: 'processing',
          agent_status_updated_at: now, updated_at: now } })
      await trx.insertInto('agent_session_progress_event').values({
        id: randomUUID(), tenant_id: input.tenantId, session_id: input.sessionId,
        event_type: 'chat.progress', dedupe_key: retryKey, merge_key: 'chat.progress',
        event_payload: { thread_id: input.threadId, session_id: input.sessionId, run_id: input.runId,
          chat_turn_id: turn.id, source_message_id: turn.user_message_id,
          step_index: 9998, tool_name: 'chat_preparation_retry',
          label: 'Die Vorbereitung wurde unterbrochen. Ich starte sie einmal neu; deine Frage und ihre Anhänge bleiben erhalten.',
          phase: 'started', status: 'running', progress_key: 'chat_preparation_retry',
          detail: 'RUN_LEASE_LOST · turn.bindings.capture', presentation_scope: 'primary',
          error_code: 'RUN_LEASE_LOST', preparation_phase: 'turn.bindings.capture', error: null }, created_at: now, processed_at: null,
      }).onConflict(conflict => conflict.columns(['tenant_id', 'session_id', 'dedupe_key']).doNothing()).execute()
      return true
    })
  }

  /** Hand back only an unclaimed turn whose latest exact run ended before any tool execution. */
  async requeueBusyDispatch(input: {
    tenantId: string; threadId: string; sessionId: string; turnId?: string; runId?: string
  }): Promise<boolean> {
    return this.db.transaction().execute(async trx => {
      let query = trx.selectFrom('chat_turn').selectAll()
        .where('tenant_id', '=', input.tenantId).where('thread_id', '=', input.threadId)
        .where('agent_session_id', '=', input.sessionId).where('status', '=', 'dispatching')
        .where(excludeExternalAgentSession('chat_turn'))
        .where('active_run_id', 'is', null).where('final_message_id', 'is', null)
        .where('cancel_requested_at', 'is', null)
      if (input.turnId) query = query.where('id', '=', input.turnId)
      const turn = await query.orderBy('created_at', 'asc').orderBy('id', 'asc')
        // FOR UPDATE with SKIP LOCKED: a turn whose run is being inserted still has an owner.
        .limit(1).forUpdate().skipLocked().executeTakeFirst()
      if (!turn) return false
      const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockChatSession(scope, input.sessionId, input.threadId))
      if (!session || session.status === 'cancelled') return false
      const latest = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLatestTurnRun(scope, input.sessionId, turn.id))
      if (!latest || !latest.finished_at || latest.stop_reason !== 'chat_turn_busy' ||
          latest.executed_action_count !== 0 || (input.runId && latest.id !== input.runId)) return false
      const unfinished = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleFindUnfinishedTurnRun(scope, input.sessionId, turn.id))
      if (unfinished) return false
      // A live caller may hand back its own finished busy run. Recovery must not recycle a live job.
      if (!input.runId && turn.queue_job_id && !this.requestExecutionEnabled) {
        const { resolveAiEmployeeRunQueueForJob } = await import('../../queues')
        const wake = await verifiedProactiveWake(trx, input.tenantId, turn.thread_id, turn.user_message_id, turn.requested_by_user_id)
        const queue = await resolveAiEmployeeRunQueueForJob('chat', turn.queue_job_id, wake ? 'proactive' : undefined)
        const job = await queue.getJob(turn.queue_job_id)
        if (job && !['completed', 'failed'].includes(await job.getState())) return false
      }
      const snapshot = latest.tool_scope_snapshot_json as Record<string, unknown> | null
      const attribution: Record<string, string> = {}
      if (snapshot?.origin === 'acceptance' || snapshot?.origin === 'lane_test') attribution.run_origin = snapshot.origin
      if (typeof snapshot?.test_actor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(snapshot.test_actor)) {
        attribution.test_actor = snapshot.test_actor
      }
      if (Object.keys(attribution).length) await trx.updateTable('agent_session_pending_event')
        .set({ event_payload: sql`${JSON.stringify(attribution)}::jsonb || event_payload` })
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.message.created').where('processed_at', 'is', null)
        .where('dedupe_key', '=', `chat:user_message:${turn.thread_id}:${turn.user_message_id}`)
        .where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${turn.id}`)
        .where(sql<boolean>`event_payload ->> 'message_id' = ${turn.user_message_id}`).execute()
      // A different dispatch identity can be queued even while the old zero-step job is completing.
      const restored = await trx.updateTable('chat_turn').set({ status: 'queued',
        queue_job_id: `ai_employee_chat_turn_${turn.id}_after_${latest.id}`, updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId).where('id', '=', turn.id)
        .where('status', '=', 'dispatching').where('active_run_id', 'is', null)
        .where('final_message_id', 'is', null).where('cancel_requested_at', 'is', null)
        .returning('id').executeTakeFirst()
      if (!restored) throw new Error('CHAT_BUSY_DISPATCH_REQUEUE_FENCED')
      return true
    })
  }

  private async recordInterjections(params: { tenantId: string; threadId: string; sessionId: string }): Promise<void> {
    await this.db.transaction().execute(async trx => {
      const session = await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
        lifecycleAgentSessions.lifecycleLockChatSession(scope, params.sessionId, params.threadId))
      if (!session?.active_run_id) return
      const run = await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
        lifecycleAgentSessions.getAgentSessionRunInSession(scope, params.sessionId, session.active_run_id!))
      if (!run || run.finished_at) return
      const owner = await trx.selectFrom('chat_turn').select('id')
        .where('tenant_id', '=', params.tenantId).where('thread_id', '=', params.threadId)
        .where('agent_session_id', '=', params.sessionId).where('active_run_id', '=', session.active_run_id)
        .where('status', '=', 'running').where(sql<boolean>`NOT ${plannerQuestionTurnSource('chat_turn')}`).executeTakeFirst()
      if (!owner) return
      // Human interjections can finish inside the current answer. A Planner question owns its own turn and reply.
      const queued = await trx.selectFrom('chat_turn as turn')
        .innerJoin('chat_messages as incoming', join => join.onRef('incoming.id', '=', 'turn.user_message_id')
          .onRef('incoming.thread_id', '=', 'turn.thread_id'))
        .select(['turn.id', 'turn.user_message_id', 'turn.requested_by_user_id', 'turn.created_at'])
        .where('turn.tenant_id', '=', params.tenantId).where('turn.thread_id', '=', params.threadId)
        .where('turn.agent_session_id', '=', params.sessionId).where('turn.status', '=', 'queued')
        .where(sql<boolean>`NOT ${plannerQuestionTurnSource('turn')}`)
        // Fresh feedback keeps its queued turn. A down correction may join
        // only its own running down turn, as bound by the recorded feedback id.
        .where(sql<boolean>`(incoming.message_key IS DISTINCT FROM ${CHAT_OWNER_FEEDBACK_MESSAGE_KEY}
          OR EXISTS (SELECT 1 FROM chat_turn previous
            WHERE previous.tenant_id=turn.tenant_id AND previous.id=${owner.id}::uuid
              AND previous.thread_id=turn.thread_id AND previous.requested_by_user_id=turn.requested_by_user_id
              AND previous.user_message_id::text=incoming.message_params #>> '{owner_feedback,previous_message_id}'))`)
        .orderBy('turn.created_at', 'asc').orderBy('turn.id', 'asc').execute()
      for (const turn of queued) {
        const dedupeKey = `chat:interject:${params.threadId}:${turn.user_message_id}`
        const existing = await trx.selectFrom('agent_session_pending_event').select('id')
          .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
          .where('dedupe_key', '=', dedupeKey).executeTakeFirst()
        if (existing) continue
        const id = turn.id
        await trx.insertInto('agent_session_pending_event').values({ id, tenant_id: params.tenantId,
          session_id: params.sessionId, event_type: 'chat.user_message.interject', dedupe_key: dedupeKey,
          merge_key: 'chat.user_message.interject',
          created_at: sql<Date>`(SELECT created_at FROM chat_turn WHERE tenant_id = ${params.tenantId}::uuid AND id = ${turn.id}::uuid)`, processed_at: null,
          event_payload: withSessionWakeCause({ thread_id: params.threadId, message_id: turn.user_message_id,
            chat_turn_id: turn.id, requested_by_user_id: turn.requested_by_user_id, state: 'open' },
          { causeId: id, tenantId: params.tenantId, sessionId: params.sessionId,
            sourceRunId: session.active_run_id, reason: 'chat.user_message.interject', availableAt: turn.created_at }),
        }).execute()
      }
    })
  }

  async dispatchNext(params: {
    tenantId: string
    threadId: string
    sessionId: string
    browserTimeZone?: string | null
    startRequestExecution?: boolean
  }): Promise<ChatTurnDispatchResult | null> {
    let reserved = await this.reserveNextDispatch(params)
    if (!reserved && await this.requeueBusyDispatch(params)) reserved = await this.reserveNextDispatch(params)
    if (!reserved) {
      await this.recordInterjections(params)
      return null
    }

    // The worker owns the single understanding/social utility call before heavy context.
    // Queue admission remains immediate; no provider call gates this HTTP dispatch.
    const queueJobId = reserved.queue_job_id || `ai_employee_chat_turn_${reserved.id}`
    const eventId = randomUUID()

    try {
      const existingPending = await this.db
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_payload'])
        .where('tenant_id', '=', params.tenantId)
        .where('session_id', '=', params.sessionId)
        .where(
          'dedupe_key',
          '=',
          `chat:user_message:${reserved.thread_id}:${reserved.user_message_id}`
        )
        .where('processed_at', 'is', null)
        .limit(1)
        .executeTakeFirst()

      if (!existingPending) {
        const insertedPending = await this.db.transaction().execute(async trx => {
          // Serialize this first pending-event write with a withdrawal of the reserved turn.
          const current = await trx.selectFrom('chat_turn').select('id')
            .where('tenant_id', '=', params.tenantId).where('id', '=', reserved.id)
            .where('status', '=', 'dispatching').where('cancel_requested_at', 'is', null)
            .forNoKeyUpdate().executeTakeFirst()
          if (!current) return false
          await trx
            .insertInto('agent_session_pending_event')
            .values({
              id: eventId,
              session_id: params.sessionId,
              tenant_id: params.tenantId,
              event_type: 'chat.message.created',
              dedupe_key: `chat:user_message:${reserved.thread_id}:${reserved.user_message_id}`,
              merge_key: 'chat.message.created',
              event_payload: {
                thread_id: reserved.thread_id,
                message_id: reserved.user_message_id,
                chat_turn_id: reserved.id,
                requested_by_user_id: reserved.requested_by_user_id,
                browser_time_zone: isValidTimeZone(params.browserTimeZone)
                  ? params.browserTimeZone
                  : null,
              },
              created_at: new Date(),
              processed_at: null,
            })
            .execute()
          return true
        })
        if (!insertedPending) return null
      }

      const proactiveWake = await verifiedProactiveWake(this.db, params.tenantId, reserved.thread_id, reserved.user_message_id, reserved.requested_by_user_id)
      const baseJobData: AiEmployeeRunJobData = {
        tenant_id: params.tenantId,
        session_type: 'chat',
        source_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: reserved.thread_id,
        chat_thread_id: reserved.thread_id,
        chat_turn_id: reserved.id,
        chat_source_message_id: reserved.user_message_id,
        browser_time_zone:
          readPendingEventBrowserTimeZone(existingPending?.event_payload) ??
          (isValidTimeZone(params.browserTimeZone) ? params.browserTimeZone : null),
        agent_session_id: params.sessionId,
        agent_id: reserved.agent_id,
        version_id: reserved.agent_loop_version,
        source: proactiveWake ? proactiveWake.event.event_payload.session_wake_cause.reason === 'proactive.interval' ? 'heartbeat' : 'system' : 'manual',
        requested_by_user_id: reserved.requested_by_user_id,
        trigger_id: proactiveWake?.event.id ?? existingPending?.id ?? eventId,
        reason: proactiveWake ? 'proactive_wakeup' : 'chat_message_created',
        override_version_id: reserved.agent_loop_version,
        queue_job_id: queueJobId,
      }

      if (this.requestExecutionEnabled) {
        const jobData = withIngressRuntimeProvenance(baseJobData, {
          runtimeEnvironment: getCapturedRuntimeEnvironment(),
          ingressReleaseSha: getRuntimeBuildMetadata().build_commit,
        })
        await this.markQueueJob(params.tenantId, reserved.id, queueJobId)
        await this.markThreadProcessing({ ...params, turnId: reserved.id })
        const dispatch: ChatTurnDispatchResult = { turn: reserved, queueJobId, executionMode: 'request', jobData }
        // A service question can be queued behind a human turn without a browser stream to attach it.
        if (params.startRequestExecution || await hasPlannerQuestionTurnSource(this.db, {
          tenantId: params.tenantId, runtime: { chatThreadId: params.threadId, chatTurnId: reserved.id },
        })) {
          const { demoRequestChatExecutor } = await import('./DemoRequestChatExecutor')
          const context = { trigger: 'recovery' as const, traceId: null, messagePersistedAt: reserved.created_at }
          const started = demoRequestChatExecutor.start(dispatch, context)
          // The refused request may still own its local promise until this loop returns.
          // Re-read its exact dispatch after that promise settles; never replay a completed turn.
          if (started.kind === 'attached' && started.promise) void started.promise.then(async () => {
            const fresh = await this.getRequestDispatchForTurn({ tenantId: params.tenantId,
              threadId: params.threadId, turnId: dispatch.turn.id })
            if (fresh?.queueJobId === queueJobId) demoRequestChatExecutor.start(fresh, context)
          }).catch(() => console.error('[Chat recovery] Request dispatch handback failed', {
            event: 'chat_busy_request_handback_failed',
          }))
        }
        return dispatch
      }

      const { getAiEmployeeRunQueue, resolveAiEmployeeRunQueueForJob } = await import('../../queues')
      const queue = isHotChat && !proactiveWake ? getAiEmployeeRunQueue('chat')
        : await resolveAiEmployeeRunQueueForJob('chat', queueJobId, proactiveWake ? 'proactive' : undefined)
      const hotJob = isHotChat && !proactiveWake ? await bindHotQueueJob(this.db, baseJobData, queue.name) : null
      const existingJob = await queue.getJob(queueJobId)
      if (existingJob) {
        const state = await existingJob.getState()
        if (hotJob && (existingJob.data as { chat_dispatch_id?: string }).chat_dispatch_id !== hotJob.chat_dispatch_id) {
          throw new Error('HOT_CHAT_REDIS_ATTEMPT_CONFLICT')
        }
        if (hotJob && (state === 'failed' || state === 'completed')) {
          // A terminal queue receipt requires reconciliation. Never replay a possible provider effect.
          throw new Error('HOT_CHAT_TERMINAL_JOB_REQUIRES_RECONCILIATION')
        }
        if (state === 'failed' || state === 'completed') {
          await existingJob.remove()
        } else {
          await this.markQueueJob(params.tenantId, reserved.id, queueJobId)
          return {
            turn: reserved,
            queueJobId: existingJob.id || queueJobId,
            executionMode: 'queue',
            jobData: existingJob.data,
          }
        }
      }

      // A Hot turn already owns its durable job ID and nonce before the Redis handoff.
      const job = await queue.add('process-run', hotJob ?? baseJobData, {
        jobId: queueJobId,
        attempts: 1,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: true,
        removeOnFail: failedJobRetention(),
      })

      // Two turn/thread marks and one backlog observation, none of which reads another's result,
      // all of them between the enqueue and the 201 the user is waiting on. The backlog record
      // swallows its own failures, so the only way this group rejects is the way the sequence
      // rejected before it: one of the two marks failing, into the same reservation rollback.
      await Promise.all([
        hotJob ? undefined : this.markQueueJob(params.tenantId, reserved.id, job.id || queueJobId),
        this.markThreadProcessing({ ...params, turnId: reserved.id }),
        this.recordQueueBacklogWait({
          tenantId: params.tenantId,
          sessionId: params.sessionId,
          turnId: reserved.id,
          queue,
        }),
      ])

      return {
        turn: reserved,
        queueJobId: job.id || queueJobId,
        executionMode: 'queue',
        jobData: job.data,
      }
    } catch (error) {
      // On an uncertain add, retain the exact attempt for owner-scoped reconciliation.
      if (!isHotChat) await this.failDispatchReservation(params.tenantId, reserved)
      throw error
    }
  }

  /** Fresh source admission shared by the ingress owner and the worker receipt consumer. */
  private feedbackSourceQuery(turn: ChatTurnRecord, allowCompleted = false) {
    return lifecycleAgentSessions.lifecycleFeedbackSourceQuery(this.db, turn, allowCompleted)
  }

  /** Completed-turn read for a best-effort AFTER-answer check; same source/role/NoAI gate. */
  async readCompletedReplyForCoverage(input: {
    tenantId: string; threadId: string; turnId: string; userMessageId: string;
    userId: string; agentId: string; sessionId: string; runId: string
  }): Promise<{ question: string; reply: string; messageId: string } | null> {
    const turn = await this.db.selectFrom('chat_turn').selectAll()
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.turnId)
      .where('thread_id', '=', input.threadId).where('user_message_id', '=', input.userMessageId)
      .where('requested_by_user_id', '=', input.userId).where('agent_id', '=', input.agentId)
      .where('agent_session_id', '=', input.sessionId).where('status', '=', 'completed').executeTakeFirst()
    if (!turn?.final_message_id) return null
    const source = (await this.feedbackSourceQuery(turn as ChatTurnRecord, true).execute(this.db)).rows[0]
    if (!source?.content?.trim()) return null
    const reply = await this.db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'message.thread_id')
        .on('thread.tenant_id', '=', input.tenantId))
      .select(['message.id', 'message.content'])
      .where('message.id', '=', turn.final_message_id).where('message.thread_id', '=', input.threadId)
      .where('message.agent_session_id', '=', input.sessionId).where('message.agent_session_run_id', '=', input.runId)
      .where('message.chat_turn_id', '=', input.turnId).where('message.role', '=', 'assistant')
      .where(sql<boolean>`message.deleted_at IS NULL`)
      .where('message.ai_context_enabled', '=', true).where('message.superseded_by_message_id', 'is', null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref ref
        WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type = 'chat_message'
          AND ref.object_id = message.id AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL))`).executeTakeFirst()
    return reply?.content?.trim() ? { question: source.content, reply: reply.content, messageId: reply.id } : null
  }

  /** Read-only receipt validation: historical by default, or active-only before Lean egress. */
  private async readSourceBoundTurnFeedback(turn: ChatTurnRecord, ownerSystemPromptPrefix: string,
    options: { allowCompleted?: boolean; requireComplete?: boolean } = {}) {
    if (!turn.agent_session_id || !turn.requested_by_user_id) return null
    const row = await this.db.selectFrom('agent_session_pending_event').select('event_payload')
      .where('tenant_id', '=', turn.tenant_id).where('session_id', '=', turn.agent_session_id)
      .where('event_type', '=', 'chat.message.created')
      .where('dedupe_key', '=', `chat:user_message:${turn.thread_id}:${turn.user_message_id}`).executeTakeFirst()
    const receipt = row?.event_payload?.chat_feedback as any
    const scope = { tenant_id: turn.tenant_id, thread_id: turn.thread_id, turn_id: turn.id,
      message_id: turn.user_message_id, actor_id: turn.requested_by_user_id,
      session_id: turn.agent_session_id, agent_id: turn.agent_id }
    const hash = (value: string | null) => createHash('sha256').update(value ?? '').digest('hex')
    const authority = options.requireComplete === false ? receipt?.decision : receipt
    if (receipt?.schema !== 'sara.chat-feedback.v1' ||
        (options.requireComplete !== false && receipt.state !== 'complete') ||
        !isDeepStrictEqual(receipt.scope, scope) || !isDeepStrictEqual(authority?.scope, scope) ||
        authority.owner_prefix_hash !== hash(ownerSystemPromptPrefix)) return null
    const source = (await this.feedbackSourceQuery(turn, options.allowCompleted ?? true).execute(this.db)).rows[0]
    if (!source || hash(source.content) !== authority.source_hash) return null
    return { receipt, scope, authority }
  }

  async readCommittedTurnFeedback(turn: ChatTurnRecord, ownerSystemPromptPrefix: string,
    options: { allowCompleted?: boolean } = {}): Promise<ChatTurnFeedback> {
    const bound = await this.readSourceBoundTurnFeedback(turn, ownerSystemPromptPrefix, options)
    const parsed = chatFeedbackReceiptSchema.safeParse(bound?.receipt.feedback)
    return parsed.success ? parsed.data : { kind: 'unavailable' }
  }

  async getRequestDispatchForTurn(params: {
    tenantId: string
    threadId: string
    turnId: string
  }): Promise<ChatTurnDispatchResult | null> {
    if (!this.requestExecutionEnabled) return null
    const turn = await this.db
      .selectFrom('chat_turn')
      .selectAll()
      .where('tenant_id', '=', params.tenantId)
      .where('thread_id', '=', params.threadId)
      .where('id', '=', params.turnId)
      .executeTakeFirst()
    if (!turn || turn.status !== 'dispatching' || !turn.agent_session_id) return null

    const pending = await this.db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'event_payload'])
      .where('tenant_id', '=', params.tenantId)
      .where('session_id', '=', turn.agent_session_id)
      .where('dedupe_key', '=', `chat:user_message:${turn.thread_id}:${turn.user_message_id}`)
      .where('processed_at', 'is', null)
      .limit(1)
      .executeTakeFirst()
    if (!pending) return null

    const queueJobId = turn.queue_job_id || `ai_employee_chat_turn_${turn.id}`
    const jobData = withIngressRuntimeProvenance<AiEmployeeRunJobData>(
      {
        tenant_id: params.tenantId,
        session_type: 'chat',
        source_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: turn.thread_id,
        chat_thread_id: turn.thread_id,
        chat_turn_id: turn.id,
        chat_source_message_id: turn.user_message_id,
        browser_time_zone: readPendingEventBrowserTimeZone(pending.event_payload),
        agent_session_id: turn.agent_session_id,
        agent_id: turn.agent_id,
        version_id: turn.agent_loop_version,
        source: 'manual',
        requested_by_user_id: turn.requested_by_user_id,
        trigger_id: pending.id,
        reason: 'chat_message_created',
        override_version_id: turn.agent_loop_version,
        queue_job_id: queueJobId,
      },
      {
        runtimeEnvironment: getCapturedRuntimeEnvironment(),
        ingressReleaseSha: getRuntimeBuildMetadata().build_commit,
      }
    )
    return { turn, queueJobId, executionMode: 'request', jobData }
  }

  /**
   * The one order for the rows of a chat, listed in scripts/architecture/lock-order.json:
   *   user message -> chat_turn -> agent_session -> agent_session_run -> chat_threads.
   * The thread comes last because every written chat_messages row updates it (transcript trigger),
   * so a transaction that needs the session takes it here, before its first message write.
   * These rows are locked FOR NO KEY UPDATE: an insert that only refers to one of them by foreign
   * key then never waits, which is what let the next message and a starting run deadlock.
   */
  private lockSessionBeforeMessage(trx: DbExecutor, tenantId: string, sessionId: string) {
    return withLifecycleRepositoryScope(trx, tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, sessionId))
  }

  private async markThreadProcessing(params: {
    tenantId: string
    threadId: string
    sessionId: string
    turnId: string
  }): Promise<void> {
    const now = new Date()
    await this.db
      .updateTable('chat_threads')
      .set({
        agent_status: 'processing',
        agent_status_updated_at: now,
        last_agent_session_id: params.sessionId,
        last_agent_run_id: null,
        updated_at: now,
      })
      .where('tenant_id', '=', params.tenantId)
      .where('id', '=', params.threadId)
      .where(eb => eb.exists(eb.selectFrom('chat_turn as turn').select('turn.id')
        .whereRef('turn.tenant_id', '=', 'chat_threads.tenant_id')
        .whereRef('turn.thread_id', '=', 'chat_threads.id')
        .where('turn.id', '=', params.turnId)
        .where('turn.status', '=', 'dispatching').where('turn.cancel_requested_at', 'is', null)))
      .execute()
  }

  /**
   * Record durably that a turn was enqueued with no free worker slot.
   *
   * Until this existed, a turn blocked behind other turns wrote nothing that said so. The ingress
   * writes (`chat_turn` → `dispatching`, the pending event, `chat_threads.agent_status`) are
   * identical whether the worker picks the job up in 15 ms or in 35 s, and `chat_turn.updated_at` —
   * the one timestamp that would have shown it — is overwritten by every later update. So after the
   * fact, a turn that spent half its life waiting was indistinguishable from a slow one.
   *
   * `session.waiting` is the existing closed-vocabulary event for "this session is parked", and its
   * `reason` is a catalogue key with params rather than a sentence, so the runtime states the fact
   * and the client owns the wording (CHAT-011: deterministic infrastructure writes no prose).
   *
   * Best-effort and never fatal: the turn is already enqueued and will run. Failing a dispatch
   * because we could not describe it would be strictly worse than not describing it.
   */
  private async recordQueueBacklogWait(input: {
    tenantId: string
    sessionId: string
    turnId: string
    queue: Pick<Queue, 'getJobCounts'>
  }): Promise<void> {
    try {
      const draft = chatQueueWaitEventDraft({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        backlog: await readChatQueueBacklog(input.queue),
        // Derived from the turn rather than random, so the id is stable if the row ever gains a
        // unique index. It does not dedup today: the applied `agent_session_event` is the legacy
        // seven columns and `persistRuntimeEventInTransaction` does not write `event_id` at all,
        // so there is nothing to conflict on. A redispatch of the same turn therefore records a
        // second wait — which is the truth, since it waited twice.
        eventId: runtimeEventDedupId('session', input.sessionId, 'waiting', input.turnId),
      })
      if (!draft) return

      await emitRuntimeEvent(draft)
    } catch {
      /* observability must never fail a dispatch that already succeeded */
    }
  }

  async claimRun(params: {
    tenantId: string
    turnId: string
    sessionId: string
    runId: string
  }): Promise<ChatTurnClaimResult> {
    const claimed = await this.claimRunTransaction(params)
    if (claimed.kind === 'busy' && claimed.completedWriteRefusal) {
      // Same-call delivery is the normal path. The durable marker survives a crash/DB failure.
      await this.finalizeCompletedWriteRefusal({
        tenantId: params.tenantId, threadId: claimed.turn!.thread_id,
        turnId: params.turnId, sessionId: params.sessionId,
        runId: claimed.completedWriteRefusal.runId,
      }).catch(() => console.warn('[chat] Completed-write notice retained for recovery', {
        event: 'chat_completed_write_notice_retained', turn_id: params.turnId,
      }))
    }
    if (claimed.kind !== 'claimed') return claimed

    const subprocessResultInputs = await this.deliverDueSubprocessResultsForClaimedRun(params)
    return subprocessResultInputs === undefined ? claimed : { ...claimed, subprocessResultInputs }
  }

  private async claimRunTransaction(params: {
    tenantId: string
    turnId: string
    sessionId: string
    runId: string
  }): Promise<ChatTurnClaimResult> {
    let lockedTurn: ChatTurnRecord | null = null
    const takeoverFenceLost = Symbol('CHAT_TURN_CLAIM_TAKEOVER_FENCE_LOST')
    try {
      return await this.db.transaction().execute(async (trx) => {
        const turn = await trx
          .selectFrom('chat_turn')
          .selectAll()
          .where('tenant_id', '=', params.tenantId)
          .where('id', '=', params.turnId)
          .where(excludeExternalAgentSession('chat_turn'))
          .forNoKeyUpdate()
          .executeTakeFirst()

        if (!turn) return { kind: 'missing', turn: null }
        lockedTurn = turn
        const carrier = await trx.selectFrom('chat_messages').select(['role', 'semantic_type', 'message_key'])
          .where('id', '=', turn.user_message_id).executeTakeFirst()
        if (carrier && plannerQuestionCarrierCandidate(carrier)) {
          const planner = turn.agent_session_id === params.sessionId && await trx.selectFrom('chat_turn').select('id')
            .where('id', '=', turn.id).where('tenant_id', '=', params.tenantId)
            .where(admittedPlannerQuestionTurn(trx, 'chat_turn')).executeTakeFirst()
          if (!planner) throw new Error('PLANNER_QUESTION_SOURCE_UNVERIFIED')
        } else if (carrier?.role === 'system') {
          const wake = await verifiedProactiveWake(trx, params.tenantId, turn.thread_id, turn.user_message_id, turn.requested_by_user_id)
          if (!wake) throw new Error('PROACTIVE_WAKE_SOURCE_UNVERIFIED')
          if (!wake.binding.settings.enabled && !turn.active_run_id) {
            const now = new Date()
            await this.completeTerminalState(trx, { tenantId: params.tenantId, turn,
              sessionId: params.sessionId, runId: params.runId, decisionState: 'cancelled_by_user',
              runDecisionState: 'cancelled', sessionStatus: 'cancelled', stopReason: 'proactive_paused',
              errorJson: null, processedUserMessageId: turn.user_message_id, threadStatus: 'idle', completedAt: now })
            const cancelled = await trx.updateTable('chat_turn').set({ status: 'cancelled', terminal_reason: 'proactive_paused',
              cancel_requested_at: now, completed_at: now, active_run_id: null, updated_at: now })
              .where('tenant_id', '=', params.tenantId).where('id', '=', turn.id).returningAll().executeTakeFirstOrThrow()
            return { kind: 'terminal' as const, turn: cancelled }
          }
        }
        if (isTerminal(turn.status)) return { kind: 'terminal', turn }

        const session = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, params.sessionId))
        if (!session) return { kind: 'missing', turn }

        const takeoverRunId =
          session.active_run_id && session.active_run_id !== params.runId
            ? session.active_run_id
            : null
        if (takeoverRunId) {
          if (
            turn.status !== 'running' ||
            turn.final_message_id !== null ||
            turn.active_run_id !== takeoverRunId ||
            turn.agent_session_id !== params.sessionId ||
            session.status !== 'active' ||
            session.lock_status !== 'processing' ||
            session.session_type !== 'chat' ||
            session.source_entity_type !== 'chat_thread' ||
            session.source_entity_id !== turn.thread_id
          ) {
            return { kind: 'busy', turn }
          }

          // Lock both generations only after the existing turn -> session order, and lock them
          // consistently so a stale owner cannot renew the old lease between validation and the
          // pointer swap. The replacement run was inserted before this claim and must already be
          // bound to this exact tenant/session/turn with its own live lease.
          const runIds = [takeoverRunId, params.runId].sort()
          const lockedRuns = []
          for (const runId of runIds) {
            const lockedRun = await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
              lifecycleAgentSessions.lifecycleLockTakeoverRun(scope, runId))
            if (lockedRun) lockedRuns.push(lockedRun)
          }
          const previousRun = lockedRuns.find((run) => run.id === takeoverRunId)
          const replacementRun = lockedRuns.find((run) => run.id === params.runId)
          if (
            lockedRuns.length !== 2 ||
            !previousRun ||
            !replacementRun ||
            previousRun.tenant_id !== params.tenantId ||
            previousRun.session_id !== params.sessionId ||
            previousRun.chat_turn_id !== turn.id ||
            previousRun.finished_at !== null ||
            previousRun.lease_owner === null ||
            previousRun.lease_generation === null ||
            Number(previousRun.lease_generation) <= 0 ||
            previousRun.lease_expired !== true ||
            replacementRun.tenant_id !== params.tenantId ||
            replacementRun.session_id !== params.sessionId ||
            replacementRun.chat_turn_id !== turn.id ||
            replacementRun.finished_at !== null ||
            replacementRun.lease_owner === null ||
            replacementRun.lease_generation === null ||
            Number(replacementRun.lease_generation) <= 0 ||
            replacementRun.lease_live !== true
          ) {
            return { kind: 'busy', turn }
          }

          // Inspect every step while the old run lock fences concurrent step writers. Only
          // successful, completed reads can be repeated; unknown tools/effects remain busy.
          const previousSteps = await readLifecycleRepositoryPages(after => withLifecycleRepositoryScope(trx, params.tenantId, scope =>
              lifecycleAgentSessions.lifecycleListReplayStepStatesPage(scope, params.sessionId, takeoverRunId, { after })))
          const effects = (tool: string) => (metadataMap as Record<string, { side_effects: boolean }>)[tool]?.side_effects
          const readReplay = previousSteps.every(step => step.status === 'completed' &&
            step.result_status === 'success' && effects(step.tool_key) === false)
          const confirmedWrite = previousSteps.some(step => step.status === 'completed' &&
            step.result_status === 'success' && effects(step.tool_key) === true)
          const settledSteps = previousSteps.every(step => effects(step.tool_key) !== undefined &&
            ((step.status === 'completed' && step.result_status === 'success') ||
              (effects(step.tool_key) === false && step.status === 'failed')))
          if (!readReplay && !(confirmedWrite && settledSteps)) return { kind: 'busy', turn }

          // A final pointer can be missing after a legacy/partial write. Refuse replay if either
          // canonical attribution already ties an assistant row to the old run or this turn.
          const previousRunReply = await trx
            .selectFrom('chat_messages')
            .select('id')
            .where('thread_id', '=', turn.thread_id)
            .where(eb => eb.or([eb('role', '=', 'assistant'), runEndNotice('chat_messages')]))
            .where('agent_session_run_id', '=', takeoverRunId)
            .where('semantic_type', '!=', 'understanding')
            .executeTakeFirst()
          if (previousRunReply) return { kind: 'busy', turn }
          const turnReply = await trx
            .selectFrom('chat_messages')
            .select('id')
            .where('thread_id', '=', turn.thread_id)
            .where(eb => eb.or([eb('role', '=', 'assistant'), runEndNotice('chat_messages')]))
            .where('chat_turn_id', '=', turn.id)
            .where('semantic_type', '!=', 'understanding')
            .executeTakeFirst()
          if (turnReply) return { kind: 'busy', turn }

          if (!readReplay) {
            const retained = readCompletedWriteRefusal(previousRun.error_json)
            const proof: CompletedWriteRefusal = retained && retained.runId === takeoverRunId &&
              retained.turnId === turn.id && retained.sessionId === params.sessionId &&
              retained.leaseOwner === previousRun.lease_owner &&
              retained.leaseGeneration === Number(previousRun.lease_generation) ? retained : {
                schema: 'sara.chat.completed-write-refusal.v1', runId: takeoverRunId,
                turnId: turn.id, sessionId: params.sessionId, replacementRunId: params.runId,
                leaseOwner: previousRun.lease_owner, leaseGeneration: Number(previousRun.lease_generation),
                refusedAt: new Date().toISOString(),
              }
            const stamped = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleStampCompletedWriteRefusal(scope, params.sessionId, takeoverRunId, proof))
            return { kind: 'busy', turn, ...(stamped ? { completedWriteRefusal: proof } : {}) }
          }

          const now = new Date()
          const fencedPreviousRun = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleFencePreviousRunForReplay(scope, params.sessionId, takeoverRunId, turn.id))
          if (!fencedPreviousRun) throw takeoverFenceLost

          const replacementLease = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleRenewReplacementRunBinding(scope, params, turn.id, now))
          if (!replacementLease) throw takeoverFenceLost
        } else if (
          (session.active_run_id && session.active_run_id !== params.runId) ||
          (!isTurnQueueable(turn.status) && turn.active_run_id !== params.runId)
        ) {
          return { kind: 'busy', turn }
        }

        const now = new Date()
        let updatedTurnQuery = trx
          .updateTable('chat_turn')
          .set({
            agent_session_id: params.sessionId,
            active_run_id: params.runId,
            status: 'running',
            terminal_reason: null,
            updated_at: now,
          })
          .where('tenant_id', '=', params.tenantId)
          .where('id', '=', params.turnId)
          .where('status', 'in', ['queued', 'dispatching', 'running'])
        if (takeoverRunId) {
          updatedTurnQuery = updatedTurnQuery.where('active_run_id', '=', takeoverRunId)
        }
        const updatedTurn = await updatedTurnQuery.returningAll().executeTakeFirst()
        if (!updatedTurn) {
          if (takeoverRunId) throw takeoverFenceLost
          return { kind: 'busy', turn }
        }

        await trx.updateTable('agent_session_pending_event')
          .set({ processed_at: now, disposition: 'superseded' })
          .where('tenant_id', '=', params.tenantId).where('session_id', '=', params.sessionId)
          .where('event_type', '=', 'chat.user_message.interject').where('processed_at', 'is', null)
          .where(sql<boolean>`event_payload->>'chat_turn_id' = ${turn.id}`).execute()

        const claimedSession = await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
          lifecycleAgentSessions.lifecycleClaimSession(scope, params, session.session_version, takeoverRunId, now))
        if (!claimedSession) {
          if (takeoverRunId) throw takeoverFenceLost
          throw new Error('CHAT_TURN_CLAIM_SESSION_UPDATE_MISSING')
        }
        const sessionVersion = Number(claimedSession.session_version)
        if (!Number.isSafeInteger(sessionVersion) || sessionVersion < 0) {
          throw new Error('CHAT_TURN_CLAIM_SESSION_VERSION_INVALID')
        }

        if (!takeoverRunId) {
          await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleBindClaimedRunToTurn(scope, params, now))
        }

        await trx
          .updateTable('chat_threads')
          .set({
            agent_status: 'processing',
            agent_status_updated_at: now,
            last_agent_session_id: params.sessionId,
            last_agent_run_id: params.runId,
            updated_at: now,
          })
          .where('tenant_id', '=', params.tenantId)
          .where('id', '=', updatedTurn.thread_id)
          .execute()

        return { kind: 'claimed', turn: updatedTurn, sessionVersion }
      })
    } catch (error) {
      if (error === takeoverFenceLost) return { kind: 'busy', turn: lockedTurn }
      throw error
    }
  }

  /**
   * Best-effort chat-path delivery and canonical reconstruction for a newly claimed run. The
   * pending-input consumer remains the authority for tenant, parent-session, owner-agent, delivered
   * outbox, terminal-status, result-schema, and run-lease bindings. Its reconstructed values are
   * returned to the loop only after that complete check succeeds; stored ref-only context blocks
   * are never admitted directly to the transcript.
   *
   * `undefined` means the gate was closed, the current run was fenced, or best-effort processing
   * failed. An empty array is returned only when the consumer successfully established that there
   * are no currently authorized result inputs.
   */
  private async deliverDueSubprocessResultsForClaimedRun(params: {
    tenantId: string
    sessionId: string
    runId: string
  }): Promise<SubprocessResultRuntimeInput[] | undefined> {
    try {
      const ready = await isAgentRuntimeDurabilityReady({ db: this.db })
      if (!ready) return undefined

      await processDueSubprocessResultDeliveries(this.db, { tenantId: params.tenantId })

      // Both observations belong to the same claim. The consumer still locks and fences
      // both rows in its own transaction before it can materialize anything.
      const [session, run] = await withLifecycleRepositoryScope(this.db, params.tenantId, async scope => [
        await lifecycleAgentSessions.getAgentSession(scope, params.sessionId),
        await lifecycleAgentSessions.getAgentSessionRun(scope, params.runId),
      ] as const)
      if (
        !session ||
        !run ||
        session.lock_status !== 'processing' ||
        session.active_run_id !== params.runId ||
        run.lease_owner === null
      ) {
        return undefined
      }

      const consumed = await consumeSubprocessResultPendingInputs({
        db: this.db,
        tenantId: params.tenantId,
        sessionId: params.sessionId,
        runId: params.runId,
        runLeaseOwner: run.lease_owner,
        runLeaseGeneration: run.lease_generation,
        expectedSessionVersion: session.session_version,
      })
      return consumed.outcome === 'fenced' ? undefined : consumed.inputs
    } catch {
      // Best-effort, deliberately: a subprocess-result materialization failure must never fail
      // chat-turn claiming. The periodic Heartbeat sweep and (for task sessions today) the loop's
      // own iteration-boundary fencing remain the durable authority for eventually delivering and
      // consuming a result even if this opportunistic attempt fails.
      return undefined
    }
  }

  async markBackgroundDependency(input: ChatBackgroundDependencyInput): Promise<ChatTurnRecord> {
    const updated = await this.db.transaction().execute(async (trx) => {
      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!turn) throw new Error(`Chat turn ${input.turnId} was not found.`)
      if (turn.final_message_id || isTerminal(turn.status)) return turn
      if (turn.active_run_id !== input.originRunId || turn.agent_session_id !== input.sessionId) {
        throw new Error(
          `Chat turn ${input.turnId} is no longer owned by the background origin run.`
        )
      }

      const now = new Date()
      const updated = await trx
        .updateTable('chat_turn')
        .set({
          status: 'background',
          terminal_reason: 'waiting_for_background_dependency',
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .where('active_run_id', '=', input.originRunId)
        .returningAll()
        .executeTakeFirstOrThrow()

      await updateChatThreadForCurrentRun({
        db: trx,
        tenantId: input.tenantId,
        threadId: updated.thread_id,
        runId: input.originRunId,
        patch: {
          agent_status: 'yielding',
          agent_status_updated_at: now,
          updated_at: now,
        },
      })
      return updated
    })
    if (updated.status === 'background' && updated.active_run_id === input.originRunId) {
      // Reuse the existing keyed notice now. The stream producer reuses the same row later;
      // its real persisted ID is a checkpoint boundary, never an assistant/final answer.
      try {
        const notice = await persistChatSemanticNotice({ db: this.db, tenantId: input.tenantId,
          threadId: updated.thread_id, turnId: updated.id, sessionId: input.sessionId,
          runId: input.originRunId, fields: backgroundHandoffSemanticFields(input.originRunId) })
        if (notice) {
          const { backgroundMemoryPassSource } = await import('./memory-pass/ChatMemoryPassBackground')
          const source = await backgroundMemoryPassSource(this.db, input)
          if (source) void dispatchChatMemoryPassAfterCommit(this.db, source)
        }
      } catch {
        console.warn('[chat-memory-pass]', { reason: 'background_checkpoint_enqueue_failed', turn_id: updated.id })
      }
    }
    return updated
  }

  /** Current owner/message policy for an exact generic failed delivery; no business replay. */
  async readFailedBackgroundDelivery(input: ChatBackgroundDependencyInput & { expectedFailedMessageId?: string }) {
    const turn = await this.get(input.tenantId, input.turnId)
    if (!turn || turn.status !== 'failed' || turn.cancel_requested_at || !turn.final_message_id ||
        !turn.requested_by_user_id || turn.agent_session_id !== input.sessionId ||
        (input.expectedFailedMessageId && turn.final_message_id !== input.expectedFailedMessageId) || !input.brokerRunId) return null
    const broker = await this.db.selectFrom('tool_broker_run').select(['id', 'execution_snapshot_json'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.brokerRunId)
      .where('agent_session_id', '=', input.sessionId).where('agent_session_run_id', '=', input.originRunId)
      .where('requested_by', '=', turn.requested_by_user_id)
      .where('capability_id', '=', TOOL_BROKER_BRIEF_CAPABILITY_ID)
      .where('status', 'in', ['completed', 'partial']).executeTakeFirst()
    if (!broker || (broker.execution_snapshot_json && typeof broker.execution_snapshot_json === 'object' &&
        Object.hasOwn(broker.execution_snapshot_json, 'child_binding'))) return null
    const planner = await this.db.selectFrom('workplanner_run').select('id')
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.dependencyRunId)
      .where('parent_broker_run_id', '=', broker.id).where('status', 'in', ['completed', 'partial']).executeTakeFirst()
    const origin = await withLifecycleRepositoryScope(this.db, input.tenantId, scope => lifecycleAgentSessions.lifecycleReadRunInTurn(scope, input.sessionId, input.originRunId, turn.id))
    const pending = await this.db.selectFrom('agent_session_pending_event').select(['id', 'event_payload'])
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
      .where('event_type', '=', 'toolbroker.background.ready')
      .where('event_payload', '@>', JSON.stringify({ schema: 'sara.chat.background-result.v1',
        chat_turn_id: turn.id, dependency_type: 'workplanner', dependency_run_id: input.dependencyRunId,
        broker_run_id: input.brokerRunId })).limit(1).executeTakeFirst()
    if (!planner || !origin || !pending || !pending.event_payload ||
        typeof pending.event_payload !== 'object' || Array.isArray(pending.event_payload) ||
        !pending.event_payload.result || typeof pending.event_payload.result !== 'object' ||
        Array.isArray(pending.event_payload.result)) return null
    const retainedResult = pending.event_payload.result as Record<string, unknown>
    if (retainedResult.schema !== 'sara.workplanner.background-result.v1' ||
        retainedResult.workplanner_run_id !== input.dependencyRunId ||
        retainedResult.broker_run_id !== input.brokerRunId) return null
    // Preserve canonical turn -> session -> thread lock order and fence concurrent cancellation.
    const session = await withLifecycleRepositoryScope(this.db, input.tenantId, scope =>
      lifecycleAgentSessions.lifecycleReadSessionStatus(scope, input.sessionId, this.db.isTransaction))
    const messages = await this.db.selectFrom('chat_messages').select(['id', 'role', 'agent_session_id', 'agent_session_run_id', 'chat_turn_id', 'semantic_type', 'message_key'])
      .where('thread_id', '=', turn.thread_id).where('id', 'in', [turn.user_message_id, turn.final_message_id])
      .where('ai_context_enabled', '=', true).execute()
    const request = messages.find(message => message.id === turn.user_message_id && message.role === 'user')
    const failed = messages.find(message => message.id === turn.final_message_id)
    // The failure is the turn's final message, or the line above the beginning of an answer.
    const notice = failed?.semantic_type === 'error_notice' ? failed : await this.db.selectFrom('chat_messages').select('message_key')
      .where('thread_id', '=', turn.thread_id).where('chat_turn_id', '=', turn.id).where(runEndNotice('chat_messages')).executeTakeFirst()
    if (!session || session.status === 'cancelled' || !request || !failed?.agent_session_run_id ||
        failed.agent_session_id !== input.sessionId || failed.chat_turn_id !== turn.id ||
        (notice?.message_key !== CHAT_MESSAGE_KEYS.runFailed &&
         notice?.message_key !== CHAT_MESSAGE_KEYS.providerFailed)) return null
    const failedRun = await withLifecycleRepositoryScope(this.db, input.tenantId, scope => lifecycleAgentSessions.lifecycleReadFinishedBackgroundDeliveryRun(scope, input.sessionId, failed.agent_session_run_id!, turn.id))
    if (!failedRun) return null
    const application = pending.event_payload.session_wake_cause_application
    if (application && (typeof application !== 'object' || Array.isArray(application) ||
        (application.run_id !== undefined && application.run_id !== failedRun.id))) return null
    const [{ TenantAccessService, TenantAccessError }, { ChatService }] = await Promise.all([
      import('../TenantAccessService'), import('../ChatService'),
    ])
    try {
      const access = await new TenantAccessService({ db: this.db }).resolveTenantContextFresh({
        userId: turn.requested_by_user_id, requestedTenantId: input.tenantId,
      })
      if (access.tenantId !== input.tenantId) return null
      const thread = await new ChatService(this.db).getThreadById(turn.thread_id, input.tenantId,
        turn.requested_by_user_id, this.db.isTransaction ? { lock: 'no_key_update' } : undefined)
      if (!thread || thread.is_archived) return null
    } catch (error) {
      if (error instanceof TenantAccessError) return null
      // Do not acknowledge a cause without its durable retry when a policy probe failed.
      throw new Error('BACKGROUND_DELIVERY_POLICY_PROBE_FAILED')
    }
    return { turn, pendingId: pending.id, requesterUserId: turn.requested_by_user_id,
      failedRunId: failedRun.id, failedMessageId: failed.id,
      retainedResult }
  }

  async resumeBackgroundDependency(
    input: ChatBackgroundDependencyResultInput
  ): Promise<ChatBackgroundResumeResult> {
    const prepared = await this.db.transaction().execute(async (trx) => {
      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .where(excludeExternalAgentSession('chat_turn'))
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!turn) return { kind: 'missing' as const, turn: null, shouldDispatch: false }
      if (turn.final_message_id || isTerminal(turn.status)) {
        return { kind: 'terminal' as const, turn, shouldDispatch: false }
      }

      const dedupeKey = `background:${input.dependencyType}:${input.dependencyRunId}:ready`
      const existingEvent = await trx
        .selectFrom('agent_session_pending_event')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', input.sessionId)
        .where('dedupe_key', '=', dedupeKey)
        .where('processed_at', 'is', null)
        .executeTakeFirst()

      if (turn.status === 'queued' && existingEvent) {
        return { kind: 'queued' as const, turn, shouldDispatch: true }
      }
      if (turn.status === 'dispatching' || turn.active_run_id !== input.originRunId) {
        return { kind: 'already_resumed' as const, turn, shouldDispatch: false }
      }
      if (turn.status !== 'background' || turn.agent_session_id !== input.sessionId) {
        return { kind: 'stale' as const, turn, shouldDispatch: false }
      }

      const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, input.sessionId))
      if (!session) return { kind: 'missing' as const, turn, shouldDispatch: false }
      const reservedSuccessor = !session.active_run_id
        ? await trx.selectFrom('chat_turn').select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('thread_id', '=', turn.thread_id)
            .where('agent_session_id', '=', input.sessionId)
            .where('id', '!=', input.turnId)
            .where('status', 'in', ['dispatching', 'running'])
            .executeTakeFirst()
        : null
      const successorOwnsSession = Boolean(reservedSuccessor || (
        session.active_run_id && session.active_run_id !== input.originRunId
      ))

      const now = new Date()
      const safePayload = {
        schema: 'sara.chat.background-result.v1',
        dependency_type: input.dependencyType,
        dependency_run_id: input.dependencyRunId,
        broker_run_id: input.brokerRunId,
        chat_turn_id: input.turnId,
        status: input.dependencyStatus,
        result: input.safeResult,
      }
      const existingBlock = await trx
        .selectFrom('agent_session_context_block')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', input.sessionId)
        .where('block_type', '=', 'background_dependency_result')
        .where('metadata', '@>', JSON.stringify({ dependency_run_id: input.dependencyRunId }))
        .executeTakeFirst()
      if (!existingBlock) {
        const modelPayload = backgroundDependencyModelPayload(input)
        await trx
          .insertInto('agent_session_context_block')
          .values({
            id: randomUUID(),
            session_id: input.sessionId,
            tenant_id: input.tenantId,
            block_type: 'background_dependency_result',
            generation: 0,
            // This is the retained result, not an excerpt. Keep it whole through the
            // existing transcript/context-budget path instead of silently cutting JSON.
            content: `[BACKGROUND DEPENDENCY RESULT]\n${JSON.stringify(modelPayload)}`,
            metadata: {
              dependency_type: input.dependencyType,
              dependency_run_id: input.dependencyRunId,
              broker_run_id: input.brokerRunId,
              chat_turn_id: input.turnId,
              status: input.dependencyStatus,
            },
            created_at: now,
          })
          .execute()
      }
      if (!existingEvent) {
        await trx
          .insertInto('agent_session_pending_event')
          .values({
            id: randomUUID(),
            session_id: input.sessionId,
            tenant_id: input.tenantId,
            event_type: 'toolbroker.background.ready',
            dedupe_key: dedupeKey,
            merge_key: 'toolbroker.background.ready',
            event_payload: safePayload,
            created_at: now,
            processed_at: null,
          })
          .execute()
      }

      const queuedTurn = await trx
        .updateTable('chat_turn')
        .set({
          status: 'queued',
          active_run_id: null,
          queue_job_id: null,
          terminal_reason: 'background_dependency_ready',
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .where('status', '=', 'background')
        .where('active_run_id', '=', input.originRunId)
        .returningAll()
        .executeTakeFirst()
      if (!queuedTurn) return { kind: 'stale' as const, turn, shouldDispatch: false }

      // A successor may run while this dependency finishes. Retain the original turn's
      // durable continuation now; its foreground session state changes only when it can dispatch.
      if (!successorOwnsSession) {
        await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleReleaseSessionForBackgroundResult(scope, input, session.session_version, now))

        await updateChatThreadForCurrentRun({
          db: trx,
          tenantId: input.tenantId,
          threadId: queuedTurn.thread_id,
          runId: input.originRunId,
          patch: {
            agent_status: 'processing',
            agent_status_updated_at: now,
            last_agent_run_id: null,
            updated_at: now,
          },
        })
      }
      return { kind: 'queued' as const, turn: queuedTurn, shouldDispatch: true }
    })

    if (!prepared.shouldDispatch || !prepared.turn) {
      return { kind: prepared.kind, turn: prepared.turn, queueJobId: null }
    }
    const dispatched = await this.dispatchNext({
      tenantId: input.tenantId,
      threadId: prepared.turn.thread_id,
      sessionId: input.sessionId,
    })
    return {
      kind: dispatched ? 'dispatched' : 'queued',
      turn: dispatched?.turn ?? prepared.turn,
      queueJobId: dispatched?.queueJobId ?? null,
    }
  }

  /**
   * Deliver an already-reviewed child result after its original Chat turn completed. The caller
   * has verified the immutable dispatch/broker/WorkPlanner binding and holds its outbox lease.
   * This runs on that same transaction: no new provider call, nested transaction, parent reopen,
   * or mutation of the old turn/run. The receipt run has its own durable lease and empty tool scope.
   */
  async deliverTerminalSubprocessResultInTransaction(
    input: TerminalChatSubprocessDeliveryInput
  ): Promise<TerminalChatSubprocessDeliveryResult> {
    if (!this.db.isTransaction) {
      throw new Error('CHAT_SUBPROCESS_DELIVERY_REQUIRES_TRANSACTION')
    }
    const trx = this.db as Transaction<Database>
    const [
      { TenantAccessService, TenantAccessError },
      { ChatService },
      { createZeroProviderChatReceiptRunRecord, assertChatRunCommitLease },
      { writeRunTerminalState },
    ] = await Promise.all([
      import('../TenantAccessService'),
      import('../ChatService'),
      import('../../ai-employees/canonical/runtime/loopLifecycle'),
      import('../../ai-employees/canonical/runtime/runTerminalGuards'),
    ])

    // Current canonical membership is read BEFORE looking up/replaying a delivery. Infrastructure
    // failures are not revocations: only the canonical access error takes the inbox-only branch.
    let reason: ChatSubprocessResultDeliveryReceipt['reason'] = null
    try {
      const access = await new TenantAccessService({ db: trx }).resolveTenantContextFresh({
        userId: input.requesterUserId,
        requestedTenantId: input.tenantId,
      })
      if (access.tenantId !== input.tenantId) {
        throw new TenantAccessError('Requester cannot access the result tenant')
      }
    } catch (error) {
      if (!(error instanceof TenantAccessError)) throw error
      reason = 'requester_access_unavailable'
    }
    const thread = reason
      ? null
      : await new ChatService(trx).getThreadById(
          input.threadId,
          input.tenantId,
          input.requesterUserId,
          { lock: 'no_key_update' }
        )
    if (!reason && !thread) reason = 'thread_unavailable'

    const receiptRunId = terminalChatSubprocessReceiptRunId(input)
    const messageId = runtimeEventDedupId(
      'chat-subprocess-result-message',
      input.tenantId,
      input.dispatchId,
      input.resultId
    )
    const expectedIdentity = {
      tenant_id: input.tenantId,
      thread_id: input.threadId,
      requester_user_id: input.requesterUserId,
      dispatch_id: input.dispatchId,
      result_id: input.resultId,
      result_kind: input.resultKind,
      review_revision_hash: input.reviewRevisionHash,
      parent_session_id: input.sessionId,
      parent_run_id: input.parentRunId,
      child_session_id: input.childSessionId,
      child_run_id: input.childRunId,
      evidence_research_run_id: input.evidenceResearchRunId,
      workplanner_run_id: input.workPlannerRunId,
    }
    const existingRun = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, receiptRunId))
    if (existingRun) {
      const scope = existingRun.tool_scope_snapshot_json as Record<string, unknown> | null
      const parsed = chatSubprocessResultDeliveryReceiptSchema.safeParse(scope?.delivery_receipt)
      if (
        existingRun.session_id !== input.sessionId ||
        !existingRun.finished_at ||
        existingRun.stop_reason !== 'final' ||
        scope?.source_type !== 'chat' ||
        !Array.isArray(scope.tools) ||
        scope.tools.length !== 0 ||
        !parsed.success ||
        Object.entries(expectedIdentity).some(
          ([key, value]) => parsed.data[key as keyof typeof parsed.data] !== value
        )
      ) {
        throw new Error('CHAT_SUBPROCESS_DELIVERY_RECEIPT_CONFLICT')
      }
      const receipt = parsed.data
      const pending = await trx
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_type', 'event_payload', 'processed_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', input.sessionId)
        .where('dedupe_key', '=', `subprocess.result:${input.resultId}`)
        .limit(1)
        .executeTakeFirst()
      const payload = subprocessResultPendingPayloadSchema.safeParse(pending?.event_payload)
      if (
        !pending?.processed_at ||
        pending.event_type !== SUBPROCESS_RESULT_PENDING_EVENT_TYPE ||
        !payload.success ||
        payload.data.result_ref.ref_id !== input.resultId ||
        payload.data.subprocess_ref.ref_id !== input.subprocessId ||
        payload.data.terminal_status !== input.terminalStatus
      ) {
        throw new Error('CHAT_SUBPROCESS_DELIVERY_INBOX_CONFLICT')
      }
      if (receipt.outcome === 'owner_inbox_only') {
        return { kind: 'owner_inbox_only', receipt, receiptRunId, pendingEventId: pending.id }
      }
      if (reason || !thread) {
        throw new TenantAccessError('Requester cannot currently read the delivered Chat result')
      }
      const message = await trx
        .selectFrom('chat_messages')
        .selectAll()
        .where('id', '=', messageId)
        .where('thread_id', '=', input.threadId)
        .where('agent_session_id', '=', input.sessionId)
        .where('agent_session_run_id', '=', receiptRunId)
        .where('role', 'in', ['assistant', 'system'])
        .executeTakeFirst()
      if (
        receipt.message_id !== messageId ||
        !message ||
        message.content !== input.content ||
        !isDeepStrictEqual(message.sources, input.sources)
      ) {
        throw new Error('CHAT_SUBPROCESS_DELIVERY_MESSAGE_CONFLICT')
      }
      return {
        kind: 'assistant_message',
        message,
        receipt,
        receiptRunId,
        pendingEventId: pending.id,
      }
    }

    // Only posting into an accessible Chat waits for that thread to become free. Current access
    // loss/deletion must still commit the inbox-only receipt, even while a newer turn is active.
    // Do not lock a Chat turn after the parent session: claimRun locks turn -> session. A plain
    // read plus the already-held session and thread locks avoids the inverse lock order.
    if (!reason) {
      const activeTurn = await trx
        .selectFrom('chat_turn')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('thread_id', '=', input.threadId)
        .where('status', 'in', ['queued', 'dispatching', 'running', 'background'])
        .orderBy('created_at', 'asc')
        .executeTakeFirst()
      if (activeTurn) return { kind: 'busy', activeTurnId: activeTurn.id }
    }

    const parent = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockSessionNoKeyUpdate(scope, input.sessionId))
    if (
      !parent ||
      parent.session_type !== 'chat' ||
      parent.source_entity_type !== 'chat_thread' ||
      parent.source_entity_id !== input.threadId ||
      (!reason && (parent.status !== 'completed' || parent.lock_status !== 'idle')) ||
      Number(parent.session_version) !== input.parentSessionVersion ||
      parent.active_run_id !== input.expectedParentActiveRunId
    ) {
      throw new Error('CHAT_SUBPROCESS_DELIVERY_PARENT_CHANGED')
    }
    const receipt = chatSubprocessResultDeliveryReceiptSchema.parse({
      schema: 'sara.chat-subprocess-result-delivery-receipt.v1',
      ...expectedIdentity,
      parent_session_version: input.parentSessionVersion,
      parent_active_run_id: input.expectedParentActiveRunId,
      outcome: reason ? 'owner_inbox_only' : 'assistant_message',
      reason,
      message_id: reason ? null : messageId,
    })
    const environment = getCapturedRuntimeEnvironment()
    const releaseSha = getRuntimeBuildMetadata().build_commit
    const run = await createZeroProviderChatReceiptRunRecord(trx, {
      runId: receiptRunId,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      decisionStateBefore: input.decisionStateBefore,
      now: input.now,
      deliveryReceipt: receipt,
      ingressEnvironment: environment,
      ingressReleaseSha: releaseSha,
      workerEnvironment: environment,
      workerReleaseSha: releaseSha,
    })
    const fence = {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      runId: receiptRunId,
      leaseOwner: run.lease_owner,
      leaseGeneration: run.lease_generation,
    }
    await assertChatRunCommitLease(trx, fence)
    const pendingEventId = await appendSubprocessResultPendingEventInTransaction(trx, {
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      subprocessId: input.subprocessId,
      resultId: input.resultId,
      terminalStatus: input.terminalStatus,
      now: input.now,
    })
    let message: ChatMessageRecord | null = null
    if (!reason) {
      // A research that ran out of time has no answer of the model. The sentence about it is the server's.
      const said = input.terminalStatus === 'deadline_exceeded' ? runFailedSemanticFields('runtime_timeout') : null
      message = await trx
        .insertInto('chat_messages')
        .values({
          id: messageId,
          thread_id: input.threadId,
          role: said ? 'system' : 'assistant',
          content: input.content,
          reasoning_content: null,
          used_snippets: jsonbArray([]),
          sources: jsonbArray(input.sources),
          semantic_type: 'plain',
          message_key: null,
          ...said,
          message_params: withChatSender(said?.message_params, { class: said ? 'machine' : 'self' }),
          agent_session_id: input.sessionId,
          agent_session_run_id: receiptRunId,
          chat_turn_id: null,
          created_at: input.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      const projection = await trx
        .selectFrom('evidence_research_run')
        .select(['id', 'handoff_message_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.evidenceResearchRunId)
        .executeTakeFirstOrThrow()
      if (!projection.handoff_message_id) {
        await trx
          .insertInto('chat_message_attachments')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            message_id: messageId,
            type: 'evidence_research',
            ref_id: input.evidenceResearchRunId,
            created_at: input.now,
          })
          .execute()
      }
      const winner = await trx
        .updateTable('evidence_research_run')
        .set({ final_message_id: messageId, updated_at: input.now })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.evidenceResearchRunId)
        .where((eb) =>
          eb.or([eb('final_message_id', 'is', null), eb('final_message_id', '=', messageId)])
        )
        .returning('id')
        .executeTakeFirst()
      if (!winner) throw new Error('CHAT_SUBPROCESS_DELIVERY_FINAL_MESSAGE_CONFLICT')
    }
    await input.beforeAck?.()
    await assertChatRunCommitLease(trx, fence)
    await acknowledgeSubprocessDeliveryInTransaction(trx, {
      tenantId: input.tenantId,
      resultId: input.resultId,
      leaseOwner: input.deliveryLeaseOwner,
      leaseGeneration: input.deliveryLeaseGeneration,
      businessDeliveryIdentity: input.businessDeliveryIdentity,
      deliveredAt: input.now,
    })
    await consumeTerminalChatSubprocessResultPendingInputInTransaction({
      db: trx,
      tenantId: input.tenantId,
      sessionId: input.sessionId,
      parentRunId: input.parentRunId,
      expectedParentSessionVersion: input.parentSessionVersion,
      expectedParentActiveRunId: input.expectedParentActiveRunId,
      runId: receiptRunId,
      runLeaseOwner: run.lease_owner,
      runLeaseGeneration: run.lease_generation,
      resultId: input.resultId,
      expectedReceipt: receipt,
      now: input.now,
    })
    await assertChatRunCommitLease(trx, fence)
    await writeRunTerminalState({ tenantId: input.tenantId,
      db: trx,
      runId: receiptRunId,
      patch: {
        finished_at: input.now,
        stop_reason: 'final',
        decision_state_after: 'done_candidate',
        error_json: null,
        updated_at: input.now,
      },
      leaseFence: { owner: run.lease_owner!, generation: run.lease_generation },
    })
    if (message) {
      await this.notifyDeliveredChatResult(trx, {
        tenantId: input.tenantId, userId: input.requesterUserId, threadId: input.threadId,
        message, evidenceResearchRunId: input.evidenceResearchRunId,
        workPlannerRunId: input.workPlannerRunId, partial: input.terminalStatus !== 'completed',
      })
      return { kind: 'assistant_message', message, receipt, receiptRunId, pendingEventId }
    }
    return { kind: 'owner_inbox_only', receipt, receiptRunId, pendingEventId }
  }

  /** Adapt committed Chat/result identity to the one recipient-scoped notification writer. */
  private async notifyDeliveredChatResult(db: DbExecutor, input: {
    tenantId: string; userId: string | null; threadId: string; message: ChatMessageRecord;
    workPlannerRunId?: string; evidenceResearchRunId?: string | null;
    backgroundRunId?: string; partial?: boolean;
  }): Promise<void> {
    // A delivered result, also the sentence that a research ran out of time.
    if (!input.userId || !input.message.content || !(input.message.role === 'assistant' && input.message.semantic_type === 'plain' ||
        input.message.role === 'system' && input.message.message_key === CHAT_MESSAGE_KEYS.runFailed)) return
    const { BResultService } = await import('../BResultService')
    if (await new BResultService(db).quietBackgroundChatResult({
      tenantId: input.tenantId,userId: input.userId,threadId: input.threadId,
      runId: input.message.agent_session_run_id ?? input.backgroundRunId ?? null,turnId: input.message.chat_turn_id,
    })) return
    let workPlannerRunId = input.workPlannerRunId
    if (input.backgroundRunId) {
      const run = await withLifecycleRepositoryScope(db, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, input.backgroundRunId!))
      if (run?.decision_state_before !== 'background_result_ready' || !run.chat_turn_id) return
      const causes = await db.selectFrom('agent_session_pending_event').select('event_payload')
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', run.session_id)
        .where('event_type', '=', 'toolbroker.background.ready')
        .where('event_payload', '@>', JSON.stringify({ schema: 'sara.chat.background-result.v1',
          chat_turn_id: run.chat_turn_id, dependency_type: 'workplanner' })).execute()
      const exact = causes.filter(cause => {
        const payload = cause.event_payload as Record<string, any>
        return payload.session_wake_cause_application?.run_id === input.backgroundRunId
      })
      // Do not label a research result as a generic Chat result when its exact origin is unknown.
      const sole = causes.length === 1 ? causes[0] : null
      const solePayload = sole?.event_payload as Record<string, any> | undefined
      const cause = exact.length === 1 ? exact[0]
        : sole && !solePayload?.session_wake_cause_application ? sole : null
      const payload = cause?.event_payload as Record<string, any> | undefined
      if (typeof payload?.dependency_run_id !== 'string') return
      workPlannerRunId = payload.dependency_run_id
    }
    let researchQuery = db.selectFrom('evidence_research_run')
      .select(['id', 'question', 'status', 'report_note_id'])
      .where('tenant_id', '=', input.tenantId)
    const research = input.evidenceResearchRunId
      ? await researchQuery.where('id', '=', input.evidenceResearchRunId).executeTakeFirst()
      : workPlannerRunId
        ? await researchQuery.where('workplanner_run_id', '=', workPlannerRunId).executeTakeFirst()
        : null
    if (input.evidenceResearchRunId && !research) return
    if (research && ['queued', 'running', 'waiting_for_user', 'cancelled'].includes(research.status)) return
    // Only exact canonical revision metadata proves an artifact wrapper. A chart elsewhere in
    // this turn does not make an independent knowledge supplement the same result.
    if (!research && input.message.message_params &&
        typeof input.message.message_params.artifact_revision_ref === 'string') return
    const planner = workPlannerRunId ? await db.selectFrom('workplanner_run').select('status')
      .where('tenant_id', '=', input.tenantId).where('id', '=', workPlannerRunId).executeTakeFirst() : null
    const partial = input.partial || (research ? research.status !== 'completed' : false) ||
      (planner ? planner.status !== 'completed' : false)
    const source = input.message.chat_turn_id
      ? await db.selectFrom('chat_turn as turn')
        .innerJoin('chat_messages as source', 'source.id', 'turn.user_message_id')
        .select('source.message_params')
        .where('turn.tenant_id', '=', input.tenantId)
        .where('turn.id', '=', input.message.chat_turn_id)
        .where('turn.thread_id', '=', input.threadId)
        .where('source.thread_id', '=', input.threadId)
        .where('source.role', '=', 'user')
        .executeTakeFirst()
      : undefined
    const sourceOrigin = source?.message_params?.origin
    const origin = sourceOrigin === 'acceptance' || sourceOrigin === 'lane_test' ? sourceOrigin : undefined
    const { NotificationService } = await import('../NotificationService')
    await new NotificationService(db).notifyResultReady({
      tenantId: input.tenantId, userId: input.userId, origin,
      entityType: research ? 'evidence_research_run' : 'chat_message',
      entityId: research?.id ?? input.message.id,
      title: research?.question ?? input.message.content.split('\n').find(line => line.trim()) ?? input.message.content,
      body: input.message.content,
      href: research?.report_note_id ? `/notes?note=${encodeURIComponent(research.report_note_id)}`
        : `/chat?conversation=${encodeURIComponent(input.threadId)}`,
      metadata: { source: 'chat', outcome: partial ? 'partial' : 'ready',
        thread_id: input.threadId, message_id: input.message.id },
    })
  }

  async finalizeBackgroundDependencyResult(
    input: ChatBackgroundDependencyFinalInput
  ): Promise<ChatTurnFinalizationResult> {
    const result = await this.db.transaction().execute(async (trx) => {
      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!turn) return { kind: 'missing' as const, message: null, turn: null }
      const researchReport = input.researchReport
      if (turn.status === 'cancelled' || (researchReport && turn.cancel_requested_at) ||
          (input.expectedFailedMessageId && turn.cancel_requested_at)) {
        return { kind: 'cancelled' as const, message: null, turn }
      }
      const reportClosingFailureRepair = researchReport?.kind === 'closing' &&
        Boolean(input.expectedFailedMessageId) && turn.status === 'failed' &&
        turn.final_message_id === input.expectedFailedMessageId
      const reportClosingRepairAlreadyFinalized = researchReport?.kind === 'closing' &&
        Boolean(input.expectedFailedMessageId) && turn.status === 'completed' &&
        turn.final_message_id === input.expectedFailedMessageId
      if (researchReport?.kind === 'closing' && turn.status === 'failed' && !reportClosingFailureRepair) {
        return { kind: 'stale' as const, message: null, turn }
      }
      const insertAssistantMessage = async (messageInput: {
        id: string
        runId: string | null
        chatTurnId: string | null
        createdAt: Date
        messageParams?: Record<string, import('@sara/contracts').ApiErrorParam>
      }) => {
        await this.lockSessionBeforeMessage(trx, input.tenantId, input.sessionId)
        return trx.insertInto('chat_messages').values({
          id: messageInput.id,
          thread_id: turn.thread_id,
          role: 'assistant',
          content: input.content,
          reasoning_content: null,
          used_snippets: jsonbArray([]),
          sources: jsonbArray(input.sources),
          agent_session_id: input.sessionId,
          agent_session_run_id: messageInput.runId,
          chat_turn_id: messageInput.chatTurnId,
          ...(messageInput.messageParams ? {
            semantic_type: 'plain' as const,
            message_key: null,
          } : {}),
          message_params: withChatSender(messageInput.messageParams, { class: 'self' }),
          created_at: messageInput.createdAt,
        }).returningAll().executeTakeFirstOrThrow()
      }
      let reportMessageId: string | null = null
      let reportMessageParams: Record<string, import('@sara/contracts').ApiErrorParam> | null = null
      if (researchReport) {
        if (!['interim', 'closing', 'addendum'].includes(researchReport.kind) ||
            (input.expectedFailedMessageId && !reportClosingFailureRepair && !reportClosingRepairAlreadyFinalized) ||
            (researchReport.kind === 'closing' && turn.status === 'failed' && !reportClosingFailureRepair) ||
            !Number.isSafeInteger(researchReport.revision) ||
            researchReport.revision <= 0 || !researchReport.runId || !input.revalidateDisclosure ||
            turn.agent_session_id !== input.sessionId || !turn.requested_by_user_id ||
            (input.evidenceResearchRunId && input.evidenceResearchRunId !== researchReport.runId)) {
          return { kind: 'stale' as const, message: null, turn }
        }
        const [research, originRun] = await Promise.all([
          trx.selectFrom('evidence_research_run')
            .select(['id', 'tenant_id', 'thread_id', 'source_message_id', 'chat_turn_id', 'user_id',
              'workplanner_run_id', 'tool_broker_run_id'])
            .where('tenant_id', '=', input.tenantId).where('id', '=', researchReport.runId)
            .executeTakeFirst(),
          withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, input.originRunId)),
        ])
        if (!research || research.tenant_id !== input.tenantId || research.thread_id !== turn.thread_id ||
            research.source_message_id !== turn.user_message_id || research.chat_turn_id !== turn.id ||
            research.user_id !== turn.requested_by_user_id ||
            research.workplanner_run_id !== input.dependencyRunId ||
            research.tool_broker_run_id !== input.brokerRunId ||
            !originRun || originRun.session_id !== input.sessionId || originRun.chat_turn_id !== turn.id) {
          return { kind: 'stale' as const, message: null, turn }
        }

        reportMessageId = researchChatReportMessageId({
          tenantId: input.tenantId, turnId: turn.id, researchRunId: researchReport.runId,
          kind: researchReport.kind, revision: researchReport.revision,
        })
        reportMessageParams = {
          ...(input.messageParams ?? {}),
          research_report_kind: researchReport.kind,
          research_report_run_id: researchReport.runId,
          research_report_revision: researchReport.revision,
          ...(researchReport.kind === 'interim' || input.messageParams?.incomplete === true
            ? { incomplete: true } : {}),
        }
        const existingReport = await trx.selectFrom('chat_messages').selectAll()
          .where('id', '=', reportMessageId).executeTakeFirst()
        const repairedReport = !existingReport && researchReport.kind === 'closing' &&
          turn.status === 'completed' && turn.final_message_id
          ? await trx.selectFrom('chat_messages').selectAll()
            .where('id', '=', turn.final_message_id!).executeTakeFirst()
          : null
        const persistedReport = existingReport ?? repairedReport
        if (persistedReport) {
          const params = persistedReport.message_params as Record<string, unknown> | null
          const expectedTurnId = researchReport.kind === 'closing' ? turn.id : null
          if (persistedReport.thread_id !== turn.thread_id || persistedReport.role !== 'assistant' ||
              persistedReport.agent_session_id !== input.sessionId ||
              persistedReport.chat_turn_id !== expectedTurnId ||
              params?.research_report_kind !== researchReport.kind ||
              params?.research_report_run_id !== researchReport.runId ||
              params?.research_report_revision !== researchReport.revision) {
            return { kind: 'stale' as const, message: null, turn }
          }
          return { kind: 'already_finalized' as const, message: persistedReport, turn }
        }

        if (researchReport.kind === 'interim' || researchReport.kind === 'addendum') {
          if (researchReport.kind === 'interim' &&
              (turn.status !== 'background' || turn.active_run_id !== input.originRunId || turn.final_message_id)) {
            return { kind: 'stale' as const, message: null, turn }
          }
          if (researchReport.kind === 'addendum') {
            if (turn.status !== 'completed' || !turn.final_message_id) {
              return { kind: 'stale' as const, message: null, turn }
            }
            const finalMessage = await trx.selectFrom('chat_messages').select(['id', 'thread_id', 'role', 'chat_turn_id'])
              .where('id', '=', turn.final_message_id).executeTakeFirst()
            if (finalMessage?.thread_id !== turn.thread_id || finalMessage.role !== 'assistant' ||
                finalMessage.chat_turn_id !== turn.id) {
              return { kind: 'stale' as const, message: null, turn }
            }
          }
          if (!await input.revalidateDisclosure().catch(() => false)) {
            return { kind: 'stale' as const, message: null, turn }
          }
          const now = new Date()
          const message = await insertAssistantMessage({
            id: reportMessageId, runId: input.originRunId, chatTurnId: null, createdAt: now,
            messageParams: reportMessageParams!,
          })
          await trx.insertInto('chat_message_attachments').values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            message_id: message.id,
            type: 'evidence_research',
            ref_id: researchReport.runId,
            created_at: now,
          }).onConflict(conflict => conflict.columns(['message_id', 'type', 'ref_id']).doNothing()).execute()
          await this.notifyDeliveredChatResult(trx, {
            tenantId: input.tenantId, userId: turn.requested_by_user_id,
            threadId: turn.thread_id, message,
            workPlannerRunId: input.dependencyRunId, evidenceResearchRunId: researchReport.runId,
            partial: researchReport.kind === 'interim' || Boolean(input.messageParams?.incomplete),
          })
          return { kind: 'created' as const, message, turn }
        }
      }
      if (input.expectedFailedMessageId) {
        const deliveryProof = reportClosingFailureRepair ||
          await new ChatTurnLifecycleService(trx).readFailedBackgroundDelivery(input)
        if (!deliveryProof || !input.revalidateDisclosure || !(await input.revalidateDisclosure())) {
          return { kind: 'stale' as const, message: null, turn }
        }
      }
      if (turn.final_message_id) {
        const existing = await trx
          .selectFrom('chat_messages')
          .selectAll()
          .where('id', '=', turn.final_message_id)
          .executeTakeFirst()
        if (
          turn.status === 'failed' &&
          existing?.agent_session_run_id &&
          existing.agent_session_id === input.sessionId &&
          (!reportClosingFailureRepair || (existing.thread_id === turn.thread_id &&
            existing.chat_turn_id === turn.id && (existing.role === 'assistant' || existing.semantic_type === 'error_notice')))
        ) {
          const failedDeliveryRun = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, existing.agent_session_run_id!))
          const isBackgroundDeliveryFailure =
            failedDeliveryRun?.session_id === input.sessionId &&
            failedDeliveryRun.chat_turn_id === input.turnId &&
            (failedDeliveryRun.id === input.originRunId ||
              failedDeliveryRun.decision_state_before === 'background_result_ready')
          if (isBackgroundDeliveryFailure) {
            const now = new Date()
            await this.lockSessionBeforeMessage(trx, input.tenantId, input.sessionId)
            await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lockAgentSessionRun(scope, input.sessionId, failedDeliveryRun.id))
            const repairedMessage = await trx
              .updateTable('chat_messages')
              .set({
                content: input.content,
                reasoning_content: null,
                used_snippets: jsonbArray([]),
                sources: jsonbArray(input.sources),
                /* The row being repaired was stamped `error_notice` when the delivery failed. It is
                   now the reply, so the stamp is cleared: a reply rendered through the failure key
                   would tell the reader the opposite of what happened. */
                semantic_type: 'plain',
                message_key: null,
                role: 'assistant',
                message_params: withChatSender(reportMessageParams ?? input.messageParams, { class: 'self' }),
              })
              .where('id', '=', existing.id)
              .returningAll()
              .executeTakeFirstOrThrow()
            // The line of the failure above it is over with it.
            await trx.updateTable('chat_messages').set({ superseded_by_message_id: existing.id })
              .where('thread_id', '=', turn.thread_id).where('chat_turn_id', '=', turn.id).where('id', '!=', existing.id)
              .where(runEndNotice('chat_messages')).execute()
            const evidenceResearchRunId = researchReport?.runId ?? input.evidenceResearchRunId
            if (evidenceResearchRunId) {
              await trx
                .insertInto('chat_message_attachments')
                .values({
                  id: randomUUID(),
                  tenant_id: input.tenantId,
                  message_id: existing.id,
                  type: 'evidence_research',
                  ref_id: evidenceResearchRunId,
                  created_at: now,
                })
                .onConflict((conflict) =>
                  conflict.columns(['message_id', 'type', 'ref_id']).doNothing()
                )
                .execute()
            }
            const repairedTurn = await trx
              .updateTable('chat_turn')
              .set({
                status: 'completed',
                terminal_reason: 'assistant_reply_persisted',
                completed_at: now,
                active_run_id: null,
                queue_job_id: null,
                updated_at: now,
              })
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', turn.id)
              .where('status', '=', 'failed')
              .where('final_message_id', '=', existing.id)
              .returningAll()
              .executeTakeFirst()
            if (!repairedTurn) {
              return { kind: 'stale' as const, message: null, turn }
            }
            // Old-row repair may succeed after the user continues. Only the original idle
            // session/thread status may be changed; a successor's state must remain untouched.
            const latestRequest = input.expectedFailedMessageId ? await trx.selectFrom('chat_messages').select('id')
              .where('thread_id', '=', turn.thread_id).where('role', '=', 'user')
              .orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst() : null
            const currentThread = input.expectedFailedMessageId ? await trx.selectFrom('chat_threads')
              .select('last_agent_run_id').where('tenant_id', '=', input.tenantId)
              .where('id', '=', turn.thread_id).executeTakeFirst() : null
            const canRepairSession = !input.expectedFailedMessageId ||
              (latestRequest?.id === turn.user_message_id && currentThread?.last_agent_run_id === failedDeliveryRun.id)
            const repairSession = canRepairSession ? await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
              lifecycleAgentSessions.lifecycleLockRepairableSession(scope, input.sessionId, Boolean(input.expectedFailedMessageId))) : null
            const repairPendingWake = repairSession
              ? await loadOldestPendingSessionWakeCause({
                  db: trx,
                  tenantId: input.tenantId,
                  sessionId: repairSession.id,
                })
              : null
            await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleMarkBackgroundRunDelivered(scope, failedDeliveryRun.id, now))
            // Never reset a successor queued/running session while repairing an old message.
            if (repairSession) await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleResetIdleSession(scope, input.sessionId,
                retainPendingSessionWakeCauseInStatePatch(
                  {
                    status: 'completed',
                    decision_state: 'done_candidate',
                    awaiting_input: false,
                    lock_status: 'idle',
                    active_run_id: null,
                    lock_acquired_at: null,
                    lock_expires_at: null,
                    next_recheck_at: null,
                    last_forced_yield_reason: null,
                    updated_at: now,
                  },
                  {
                    targetStatus: 'completed',
                    currentNextRecheckAt: repairSession?.next_recheck_at ?? null,
                    requestedNextRecheckAt: null,
                    pendingWakeAt: repairPendingWake?.availableAt ?? null,
                  }
                )))
            if (!input.expectedFailedMessageId || repairSession) await trx
              .updateTable('chat_threads')
              .set({
                agent_status: 'idle',
                agent_status_updated_at: now,
                last_agent_session_id: input.sessionId,
                last_agent_run_id: failedDeliveryRun.id,
                last_processed_user_message_id: turn.user_message_id,
                updated_at: now,
              })
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', turn.thread_id)
              .where('last_agent_run_id', '=', failedDeliveryRun.id)
              .execute()
            await this.notifyDeliveredChatResult(trx, {
              tenantId: input.tenantId, userId: repairedTurn.requested_by_user_id,
              threadId: repairedTurn.thread_id, message: repairedMessage,
              workPlannerRunId: input.dependencyRunId,
              evidenceResearchRunId: researchReport?.runId ?? input.evidenceResearchRunId,
              partial: Boolean(input.expectedFailedMessageId || input.messageParams?.incomplete),
            })
            return {
              kind: 'created' as const,
              message: repairedMessage,
              turn: repairedTurn,
            }
          }
        }
        return {
          kind: 'already_finalized' as const,
          message: existing ?? null,
          turn,
        }
      }
      if (isTerminal(turn.status) || turn.agent_session_id !== input.sessionId) {
        return { kind: 'stale' as const, message: null, turn }
      }

      let deliveryRunId: string | null = null
      if (turn.status === 'background' && turn.active_run_id === input.originRunId) {
        deliveryRunId = input.originRunId
      } else if (turn.status === 'running' && turn.active_run_id) {
        const resumedRun = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, turn.active_run_id!))
        if (
          resumedRun?.session_id !== input.sessionId ||
          resumedRun.chat_turn_id !== input.turnId ||
          resumedRun.decision_state_before !== 'background_result_ready'
        ) {
          return { kind: 'stale' as const, message: null, turn }
        }
        deliveryRunId = resumedRun.id
      } else {
        return { kind: 'stale' as const, message: null, turn }
      }
      if (researchReport && !await input.revalidateDisclosure!().catch(() => false)) {
        return { kind: 'stale' as const, message: null, turn }
      }

      const now = new Date()
      const params = researchReport ? reportMessageParams! : input.messageParams
      const message = await insertAssistantMessage({
        id: reportMessageId ?? randomUUID(),
        runId: deliveryRunId,
        chatTurnId: turn.id,
        createdAt: now,
        ...(params ? { messageParams: params } : {}),
      })

      /* This is the reply the reader waited for while the run continued without them. The handoff
         placeholder stops being live state in the same transaction that produces its replacement. */
      await supersedeBackgroundHandoff({
        db: trx,
        threadId: turn.thread_id,
        turnId: turn.id,
        runId: deliveryRunId,
        supersedingMessageId: message.id,
      })

      const evidenceResearchRunId = researchReport?.runId ?? input.evidenceResearchRunId
      if (evidenceResearchRunId) {
        await trx
          .insertInto('chat_message_attachments')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            message_id: message.id,
            type: 'evidence_research',
            ref_id: evidenceResearchRunId,
            created_at: now,
          })
          .onConflict((conflict) => conflict.columns(['message_id', 'type', 'ref_id']).doNothing())
          .execute()
      }

      const completedTurn = await trx
        .updateTable('chat_turn')
        .set({
          final_message_id: message.id,
          status: 'completed',
          terminal_reason: 'assistant_reply_persisted',
          completed_at: now,
          active_run_id: null,
          queue_job_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', turn.id)
        .where('active_run_id', '=', deliveryRunId)
        .returningAll()
        .executeTakeFirst()
      if (!completedTurn) {
        throw new Error(`Chat turn ${input.turnId} changed while delivering its background result`)
      }

      await this.completeTerminalState(trx, {
        tenantId: input.tenantId,
        turn: completedTurn,
        sessionId: input.sessionId,
        runId: deliveryRunId,
        decisionState: 'done_candidate',
        stopReason: 'background_result_delivered',
        errorJson: null,
        processedUserMessageId: turn.user_message_id,
        threadStatus: 'idle',
        completedAt: now,
      })
      await this.notifyDeliveredChatResult(trx, {
        tenantId: input.tenantId, userId: completedTurn.requested_by_user_id,
        threadId: completedTurn.thread_id, message, workPlannerRunId: input.dependencyRunId,
        evidenceResearchRunId: researchReport?.runId ?? input.evidenceResearchRunId,
        partial: Boolean(input.messageParams?.incomplete),
      })
      return { kind: 'created' as const, message, turn: completedTurn }
    })

    // A direct WorkPlanner handoff can finish after the originating loop has exited.
    if ((result.kind === 'created' || result.kind === 'already_finalized') &&
        result.turn?.status === 'completed' && result.turn.agent_session_id === input.sessionId &&
        result.message?.agent_session_run_id && result.message.id === result.turn.final_message_id &&
        (!input.researchReport || input.researchReport.kind === 'closing')) {
      const { thread_id: threadId } = result.turn
      const runId = result.message.agent_session_run_id
      await import('../../ai-employees/canonical/runtime/loopLifecycle')
        .then(({ finishChatProgress }) => finishChatProgress({ db: this.db, tenantId: input.tenantId,
          sessionId: input.sessionId, runId, threadId, stepIndex: 0 }))
        .catch(() => console.warn('chat_background_terminal_progress_failed', { run_id: runId }))
    }
    if (result.kind === 'created' && result.message && result.turn) markLogolyticsChatFirstText(result.turn.id)
    if (result.kind === 'created' && result.message && result.turn &&
        (!input.researchReport || input.researchReport.kind === 'closing')) {
      const memoryPassEnqueued = this.dispatchMemoryPassAfterCommit({ tenantId: input.tenantId, sessionId: input.sessionId,
        runId: result.message.agent_session_run_id ?? input.originRunId }, result)
      await this.dispatchAtomicUnitMaterializationAfterCommit(
        {
          tenantId: input.tenantId,
          turnId: input.turnId,
          sessionId: input.sessionId,
          runId: result.message.agent_session_run_id ?? input.originRunId,
          content: input.content,
          sources: input.sources,
        },
        result
      )
      await memoryPassEnqueued
    }
    return result
  }

  async cancelBackgroundDependency(
    input: ChatBackgroundDependencyInput
  ): Promise<ChatBackgroundResumeResult> {
    return this.db.transaction().execute(async (trx) => {
      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!turn) return { kind: 'missing', turn: null, queueJobId: null }
      if (turn.status === 'cancelled') {
        return { kind: 'cancelled', turn, queueJobId: null }
      }
      if (turn.final_message_id || isTerminal(turn.status)) {
        return { kind: 'terminal', turn, queueJobId: null }
      }
      if (
        turn.status !== 'background' ||
        turn.agent_session_id !== input.sessionId ||
        turn.active_run_id !== input.originRunId
      ) {
        return { kind: 'stale', turn, queueJobId: null }
      }

      const now = new Date()
      const cancelledTurn = await trx
        .updateTable('chat_turn')
        .set({
          status: 'cancelled',
          terminal_reason: 'background_dependency_cancelled',
          cancel_requested_at: now,
          completed_at: now,
          active_run_id: null,
          queue_job_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .where('status', '=', 'background')
        .where('active_run_id', '=', input.originRunId)
        .returningAll()
        .executeTakeFirst()
      if (!cancelledTurn) return { kind: 'stale', turn, queueJobId: null }

      await this.completeTerminalState(trx, {
        tenantId: input.tenantId,
        turn: cancelledTurn,
        sessionId: input.sessionId,
        runId: input.originRunId,
        decisionState: 'cancelled_by_user',
        runDecisionState: 'cancelled',
        sessionStatus: 'cancelled',
        stopReason: 'cancelled_by_user',
        errorJson: { message: 'Background dependency cancelled.' },
        processedUserMessageId: turn.user_message_id,
        threadStatus: 'idle',
        completedAt: now,
      })
      return { kind: 'cancelled', turn: cancelledTurn, queueJobId: null }
    })
  }

  async finalizeAssistantReply(
    input: ChatTurnAssistantReplyInput
  ): Promise<ChatTurnFinalizationResult> {
    let result: ChatTurnFinalizationResult
    let metadataDropped = false
    try {
      result = await this.finalizeAssistantReplyAttempt(input, false)
    } catch (error) {
      const hasOptionalMetadata =
        (Array.isArray(input.usedSnippets) && input.usedSnippets.length > 0) ||
        (Array.isArray(input.sources) && input.sources.length > 0)
      if (!hasOptionalMetadata || !isInvalidJsonInputError(error)) throw error

      result = await this.finalizeAssistantReplyAttempt(input, true)
      metadataDropped = true
      if (result.message && result.kind !== 'cancelled' && result.kind !== 'stale') {
        await this.recordReplyMetadataDropped(input).catch(() => undefined)
      }
    }

    await this.dispatchAtomicUnitShadowAfterCommit(input, result)
    await this.dispatchAtomicUnitMaterializationAfterCommit(input, result)
    if (
      result.runtimeAuthority?.step_settled &&
      result.turn?.status === 'completed' &&
      (result.kind === 'created' || result.kind === 'already_finalized')
    ) {
      // The reply, step, run and session release are committed together. Drain at that boundary:
      // post-tool bookkeeping or an in-flight renewal must not orphan the next user turn.
      await this.dispatchNext({
        tenantId: input.tenantId, threadId: result.turn.thread_id, sessionId: input.sessionId,
      }).catch((error) => {
        console.error(`Chat reply committed but next-turn dispatch failed for ${result.turn!.id}:`,
          error instanceof Error ? error.message : String(error))
      })
    }
    return metadataDropped ? { ...result, metadataDropped: true } : result
  }

  async finalizeOwnerFeedbackWithoutReply(input: {
    tenantId: string; threadId: string; turnId: string; sessionId: string; runId: string;
    leaseOwner: string; leaseGeneration: number
  }): Promise<'completed' | 'interjected' | 'cancelled' | 'stale'> {
    const settled = await this.db.transaction().execute(async trx => {
      const turn = await trx.selectFrom('chat_turn').selectAll()
        .where('tenant_id', '=', input.tenantId).where('thread_id', '=', input.threadId)
        .where('id', '=', input.turnId).where('agent_session_id', '=', input.sessionId)
        .forNoKeyUpdate().executeTakeFirst()
      if (turn?.cancel_requested_at || turn?.status === 'cancelled') return { status: 'cancelled' } as const
      if (!turn?.requested_by_user_id || turn.status !== 'running' ||
          turn.active_run_id !== input.runId || turn.final_message_id) return { status: 'stale' } as const
      const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
        lifecycleAgentSessions.lockAgentSession(scope, input.sessionId))
      if (session?.active_run_id !== input.runId) return { status: 'stale' } as const
      const { assertChatRunCommitLease } = await import('../../ai-employees/canonical/runtime/loopLifecycle')
      await assertChatRunCommitLease(trx, input)
      const laterInput = await trx.selectFrom('agent_session_pending_event').select('id')
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.user_message.interject').where('processed_at', 'is', null)
        .where(sql<boolean>`event_payload->>'applied_run_id' = ${input.runId}`).executeTakeFirst()
      if (laterInput) return { status: 'interjected' } as const

      const message = await trx.selectFrom('chat_messages')
        .select(['id', 'role', 'message_key', 'message_params', 'ai_context_enabled'])
        .where('thread_id', '=', turn.thread_id).where('id', '=', turn.user_message_id)
        .where('deleted_at', 'is', null).where('superseded_by_message_id', 'is', null)
        .where(sql<boolean>`message_params #>> '{sender,user_id}' = ${turn.requested_by_user_id}`)
        .where(sql<boolean>`not exists (select 1 from public.object_ref ref
          where ref.tenant_id = ${turn.tenant_id} and (ref.no_ai_usage or ref.deleted_at is not null)
          and ((ref.object_type = 'chat_message' and ref.object_id = chat_messages.id)
            or (ref.object_type = 'chat_turn' and ref.object_id = ${turn.id})
            or (ref.object_type = 'chat_thread' and ref.object_id = ${turn.thread_id})))`)
        .executeTakeFirst()
      const feedback = readChatOwnerFeedback(message)
      if (!message || !mayEndSilently(feedback)) return { status: 'stale' } as const
      const now = new Date()
      const completed = await trx.updateTable('chat_turn').set({ status: 'completed',
        terminal_reason: OWNER_FEEDBACK_NO_REPLY, final_message_id: null, active_run_id: null,
        completed_at: now, updated_at: now,
      }).where('tenant_id', '=', input.tenantId).where('id', '=', turn.id).returningAll().executeTakeFirstOrThrow()
      const runCounters = await readTerminalRunCounters(trx, { tenantId: input.tenantId, runId: input.runId, requireProviderAttempts: true })
      await this.completeTerminalState(trx, {
        tenantId: input.tenantId, turn: completed, sessionId: input.sessionId, runId: input.runId,
        decisionState: 'done_candidate', stopReason: OWNER_FEEDBACK_NO_REPLY, errorJson: null,
        processedUserMessageId: turn.user_message_id, threadStatus: 'idle', completedAt: now,
        runCounters, syncSessionRunCounters: true,
      })
      const source: ChatMemoryPassSource = {
        tenantId: input.tenantId, turnId: turn.id, sessionId: input.sessionId, sourceRunId: input.runId,
        threadId: turn.thread_id, requestedByUserId: turn.requested_by_user_id,
        userMessageId: message.id, replyMessageId: message.id, ownerFeedbackNoReply: true,
      }
      const memoryJobId = await ensureChatMemoryPassJob(trx, source)
      return { status: 'completed', source, memoryJobId } as const
    })
    if (settled.status === 'completed') {
      if (settled.memoryJobId) void dispatchChatMemoryPassAfterCommit(this.db, settled.source, settled.memoryJobId)
      await this.dispatchNext(input).catch(error => {
        console.error('[chat-owner-feedback] next-turn dispatch failed', { turn_id: input.turnId, error })
      })
    }
    return settled.status
  }

  private memoryPassSource(
    input: { tenantId: string; sessionId: string; runId: string },
    result: ChatTurnFinalizationResult
  ): ChatMemoryPassSource | undefined {
    const { turn, message } = result
    if (result.kind !== 'created' || !turn || !message || turn.status !== 'completed' ||
        turn.final_message_id !== message.id || turn.terminal_reason !== 'assistant_reply_persisted' ||
        !turn.requested_by_user_id || turn.agent_session_id !== input.sessionId) return
    return {
      tenantId: input.tenantId, turnId: turn.id, sessionId: input.sessionId,
      sourceRunId: message.agent_session_run_id ?? input.runId, threadId: turn.thread_id,
      requestedByUserId: turn.requested_by_user_id, userMessageId: turn.user_message_id,
      replyMessageId: message.id,
    }
  }

  private dispatchMemoryPassAfterCommit(
    input: { tenantId: string; sessionId: string; runId: string },
    result: ChatTurnFinalizationResult
  ): Promise<void> | undefined {
    const source = this.memoryPassSource(input, result)
    if (source) return dispatchChatMemoryPassAfterCommit(this.db, source)
  }

  private async dispatchChatRetrievalArrival(
    turn: ChatTurnRecord,
    replyId?: string,
    recoverReply?: true
  ): Promise<void> {
    const userId = turn.requested_by_user_id
    if (!userId) return
    // Accept can be interrupted after commit. Its question has the same source policy on
    // every terminal path. Only a recovered assistant reply uses the topic search policy.
    const messageIds: string[] = []
    if (!await this.hasQuestionSource(turn)) messageIds.push(turn.user_message_id)
    if (replyId) messageIds.push(replyId)
    const arrivals = await Promise.allSettled(messageIds.map(async messageId => {
      const { ensurePreparedRetrievalArrival } = await import('../prepared-work/PreparedRetrievalPipelineService')
      return ensurePreparedRetrievalArrival({
        tenantId: turn.tenant_id, userId, objectType: 'chat_message', objectId: messageId,
        ...(recoverReply && messageId === replyId ? { recoverTopicSearchSource: true } : {}),
      })
    }))
    for (const [index, arrival] of arrivals.entries()) {
      const context = { tenantId: turn.tenant_id, turnId: turn.id, messageId: messageIds[index] }
      if (arrival.status === 'rejected') {
        console.warn('[chat-turn] Retrieval arrival failed after committed terminal reply', {
          ...context, error: arrival.reason instanceof Error ? arrival.reason.message : String(arrival.reason),
        })
      } else if (arrival.value.outcome !== 'queued' && arrival.value.outcome !== 'unchanged') {
        console.warn('[chat-turn] Retrieval arrival did not queue after committed terminal reply', {
          ...context, outcome: arrival.value.outcome, reason: arrival.value.reason,
        })
      }
    }
  }

  private async hasQuestionSource(turn: ChatTurnRecord): Promise<boolean> {
    try {
      // Categorized threads keep their reference but are excluded from ordinary chunking.
      // Otherwise a reference alone may mean Core stopped before it queued the job.
      return Boolean(await this.db.selectFrom('object_ref as ref')
        .innerJoin('chat_threads as thread', join => join
          .onRef('thread.tenant_id', '=', 'ref.tenant_id').on('thread.id', '=', turn.thread_id))
        .select('ref.id')
        .where('ref.tenant_id', '=', turn.tenant_id).where('ref.object_type', '=', 'chat_message')
        .where('ref.object_id', '=', turn.user_message_id)
        .where(eb => eb.or([
          eb('thread.category', 'is not', null),
          eb.exists(eb.selectFrom('prepared_object_requirement as requirement')
            .innerJoin('prepared_job as job', join => join
              .onRef('job.tenant_id', '=', 'requirement.tenant_id').onRef('job.requirement_id', '=', 'requirement.id'))
            .select('job.id')
            .whereRef('requirement.tenant_id', '=', 'ref.tenant_id').whereRef('requirement.object_ref_id', '=', 'ref.id')
            .whereRef('requirement.source_hash', '=', 'ref.source_hash').where('requirement.is_current', '=', true)
            .where('job.lane', '=', 'prepared.chunk')),
        ])).executeTakeFirst())
    } catch {
      return false
    }
  }

  private async dispatchAtomicUnitMaterializationAfterCommit(
    input: ChatTurnAssistantReplyInput,
    result: ChatTurnFinalizationResult
  ): Promise<void> {
    if (
      result.kind !== 'created' ||
      !result.message ||
      !result.turn ||
      result.turn.status !== 'completed' ||
      result.turn.final_message_id !== result.message.id ||
      result.turn.terminal_reason !== 'assistant_reply_persisted' ||
      !result.turn.requested_by_user_id
    ) {
      return
    }

    await this.dispatchChatRetrievalArrival(result.turn, result.message.id)

    const trigger =
      this.atomicUnitMaterializationTrigger ?? registeredAtomicUnitMaterializationTrigger
    if (!trigger) return

    const triggerInput: ChatAtomicUnitMaterializationTriggerInput = {
      tenantId: input.tenantId,
      threadId: result.turn.thread_id,
      turnId: result.turn.id,
      runId: input.runId,
      sessionId: input.sessionId,
      userMessageId: result.turn.user_message_id,
      finalMessageId: result.message.id,
      requestedByUserId: result.turn.requested_by_user_id,
    }
    try {
      await trigger.dispatch(triggerInput)
    } catch (error) {
      await this.recordAtomicUnitMaterializationOutcome(input, result.turn.id, {
        status: 'isolated_failure',
        reason: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      }).catch(() => undefined)
    }
  }

  private async dispatchAtomicUnitShadowAfterCommit(
    input: ChatTurnAssistantReplyInput,
    result: ChatTurnFinalizationResult
  ): Promise<void> {
    const shadowHook = this.atomicUnitShadowHook ?? registeredAtomicUnitShadowHook
    if (
      !shadowHook ||
      input.atomicUnitShadowPayload === undefined ||
      result.kind !== 'created' ||
      !result.message ||
      !result.turn ||
      result.turn.status !== 'completed' ||
      result.turn.final_message_id !== result.message.id ||
      result.turn.terminal_reason !== 'assistant_reply_persisted'
    ) {
      return
    }

    try {
      const registration = await this.atomicUnitSourceRegistration.register({
        tenantId: input.tenantId,
        threadId: result.turn.thread_id,
        turnId: result.turn.id,
        runId: input.runId,
        finalMessageId: result.message.id,
        payload: input.atomicUnitShadowPayload,
      })
      if (!registration.ok) {
        await this.recordAtomicUnitShadowOutcome(input, result.turn.id, {
          status: 'ineligible_delivery',
          processed: 0,
          issues: [registration.issue],
        }).catch(() => undefined)
        return
      }
      const outcome = await shadowHook.dispatch({
        delivery: registration.delivery,
        payload: input.atomicUnitShadowPayload,
      })
      if (outcome.status !== 'completed' && outcome.status !== 'disabled') {
        await this.recordAtomicUnitShadowOutcome(input, result.turn.id, outcome).catch(
          () => undefined
        )
      }
    } catch (error) {
      await this.recordAtomicUnitShadowOutcome(input, result.turn.id, {
        status: 'isolated_failure',
        processed: 0,
        accepted: 0,
        rejected: 0,
        issues: [
          error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        ],
      }).catch(() => undefined)
    }
  }

  private async recordAtomicUnitShadowOutcome(
    input: ChatTurnAssistantReplyInput,
    turnId: string,
    outcome: ChatAtomicUnitShadowHookResult
  ): Promise<void> {
    await this.db
      .insertInto('agent_session_event')
      .values({
        id: randomUUID(),
        session_id: input.sessionId,
        tenant_id: input.tenantId,
        run_id: input.runId,
        event_type: 'chat.atomic_unit_shadow.outcome',
        event_payload: sql`${JSON.stringify({
          schema: 'sara.chat.atomic-unit-shadow-outcome.v1',
          chat_turn_id: turnId,
          status: outcome.status,
          processed: outcome.processed,
          issues: outcome.issues,
        })}::jsonb`,
        created_at: new Date(),
      })
      .execute()
  }

  private async recordAtomicUnitMaterializationOutcome(
    input: ChatTurnAssistantReplyInput,
    turnId: string,
    outcome: Record<string, unknown>
  ): Promise<void> {
    await this.db
      .insertInto('agent_session_event')
      .values({
        id: randomUUID(),
        session_id: input.sessionId,
        tenant_id: input.tenantId,
        run_id: input.runId,
        event_type: 'chat.atomic_unit_materialization.dispatch',
        event_payload: sql`${JSON.stringify({
          schema: 'sara.chat.atomic-unit-materialization-dispatch.v1',
          chat_turn_id: turnId,
          ...outcome,
        })}::jsonb`,
        created_at: new Date(),
      })
      .execute()
  }

  private async finalizeAssistantReplyAttempt(
    input: ChatTurnAssistantReplyInput,
    dropOptionalMetadata: boolean
  ): Promise<ChatTurnFinalizationResult> {
    markStepTiming('writer.finalize.entered_offset_ms')
    const afterCommit: Array<{ phase: string; run: () => Promise<unknown> }> = []
    let finishAfterMemory: (() => Promise<void>) | undefined
    let checkReport: (() => Promise<void>) | undefined
    let insertCompletedAt: number | null = null
    let transactionReadyAt: number | null = null
    const committed = await withChatLifecycleCheckout(() => this.db.transaction().execute<ChatTurnFinalizationResult>(async (trx) => {
      markStepTiming('writer.finalize.transaction_entered_offset_ms')
      const authority = input.commitAuthority
      if (authority && (!input.actionLogId || !input.idempotencyKey)) {
        throw new Error('CHAT_RUN_COMMIT_IDENTITY_REQUIRED')
      }
      if (authority) {
        const providerTokens = [
          authority.providerTurnUsage?.prompt_tokens,
          authority.providerTurnUsage?.completion_tokens,
        ]
        if (
          authority.tenantId !== input.tenantId ||
          authority.turnId !== input.turnId ||
          authority.sessionId !== input.sessionId ||
          authority.runId !== input.runId ||
          !authority.toolCallId.trim() ||
          !authority.leaseOwner.trim() ||
          !Number.isSafeInteger(authority.leaseGeneration) ||
          authority.leaseGeneration < 0 ||
          providerTokens.some(
            (value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)
          )
        ) {
          throw new Error('CHAT_RUN_COMMIT_AUTHORITY_MISMATCH')
        }
      }
      const turn = await timeStepAwait('writer.finalize.turn_lock_ms', () => trx
        .selectFrom('chat_turn')
        .selectAll()
        .select(sql<string | null>`(select coalesce(t.answer_variant_root_message_id, t.id)
          from chat_threads t join agent_session_run r on r.tenant_id = t.tenant_id
          join chat_messages q on q.thread_id = t.id and q.id = chat_turn.user_message_id
          where t.tenant_id = chat_turn.tenant_id and t.id = chat_turn.thread_id
            and q.role = 'user' and q.deleted_at is null and q.ai_context_enabled
            and not (q.message_params ? 'proactive_wake_id')
            and r.id = ${input.runId} and r.chat_turn_id = chat_turn.id
            and r.decision_state_before is distinct from 'background_result_ready')`.as('focus_branch'))
        .select(sql<number>`(select count(*)::int from chat_turn prior
          where prior.tenant_id = chat_turn.tenant_id and prior.thread_id = chat_turn.thread_id
          and (prior.created_at, prior.id) <= (chat_turn.created_at, chat_turn.id))`.as('focus_number'))
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .forNoKeyUpdate()
        .executeTakeFirst())

      if (!turn) return { kind: 'missing', message: null, turn: null }
      if (turn.status === 'cancelled') return { kind: 'cancelled', message: null, turn }

      if (turn.final_message_id) {
        const existing = await trx
          .selectFrom('chat_messages')
          .selectAll()
          .where('id', '=', turn.final_message_id)
          .executeTakeFirst()
        let runtimeAuthority: ChatTurnFinalizationResult['runtimeAuthority']
        if (authority) {
          const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, input.sessionId))
          const durabilityReady = await isAgentRuntimeDurabilityReady({ db: trx })
          const currentRun = durabilityReady
            ? await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
                lifecycleAgentSessions.lifecycleLockCommitRun(scope, input.sessionId, input.runId, authority.leaseOwner, authority.leaseGeneration))
            : undefined
          const steps = await readLifecycleRepositoryPages(after => withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.lifecycleListCommitStepCandidatesPage(scope, {
              sessionId: input.sessionId, runId: input.runId, toolCallId: authority.toolCallId,
              idempotencyKey: input.idempotencyKey!, stepId: authority.stepId ?? undefined,
              state: 'completed', actionLogId: input.actionLogId!,
            }, { after })))
          const step = steps.length === 1 ? { ...steps[0], ...(await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.lifecycleReadToolStepResult(scope, steps[0].id))) } : null
          const stepResult = step && isObjectRecord(step.result_json) ? step.result_json : null
          const stepMarker =
            stepResult && isObjectRecord(stepResult.runtime_authority)
              ? stepResult.runtime_authority
              : null
          const actionLog = await trx
            .selectFrom('action_log')
            .select(['id', 'source', 'idempotency_key', 'status', 'result_json'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.actionLogId!)
            .where('source', '=', 'chat')
            .where('idempotency_key', '=', input.idempotencyKey!)
            .forUpdate()
            .executeTakeFirst()
          const actionResult =
            actionLog && isObjectRecord(actionLog.result_json) ? actionLog.result_json : null
          const actionMarker =
            actionResult && isObjectRecord(actionResult.runtime_authority)
              ? actionResult.runtime_authority
              : null
          const exactReplay = Boolean(
            session &&
            durabilityReady &&
            currentRun?.finished_at &&
            currentRun.stop_reason === 'chat_message_create' &&
            currentRun.decision_state_after === 'done_candidate' &&
            turn.status === 'completed' &&
            turn.agent_session_id === input.sessionId &&
            turn.terminal_reason === 'assistant_reply_persisted' &&
            existing &&
            existing.role === 'assistant' &&
            existing.thread_id === turn.thread_id &&
            existing.agent_session_id === input.sessionId &&
            existing.agent_session_run_id === input.runId &&
            existing.chat_turn_id === input.turnId &&
            step &&
            stepMarker?.step_settled === true &&
            stepMarker.step_id === step.id &&
            stepResult?.message_id === existing.id &&
            actionLog?.source === 'chat' &&
            actionLog.status === 'success' &&
            actionMarker?.step_settled === true &&
            actionMarker.step_id === step.id
          )
          if (!exactReplay || !step) {
            return { kind: 'stale', message: null, turn }
          }
          runtimeAuthority = { step_id: step.id, step_settled: true }
        }
        return {
          kind: 'already_finalized',
          message: existing ?? null,
          turn,
          ...(runtimeAuthority ? { runtimeAuthority } : {}),
        }
      }

      if (isTerminal(turn.status)) return { kind: 'stale', message: null, turn }

      if (turn.active_run_id !== input.runId || turn.agent_session_id !== input.sessionId) {
        return { kind: 'stale', message: null, turn }
      }

      let settledStep: {
        id: string
        step_index: number
        started_at: Date | null
      } | null = null
      const session = await timeStepAwait('writer.finalize.session_lock_ms', () =>
        this.lockSessionBeforeMessage(trx, input.tenantId, input.sessionId))
      if (authority) {
        const { assertChatRunCommitLease } =
          await import('../../ai-employees/canonical/runtime/loopLifecycle')
        if (!session || session.active_run_id !== input.runId) {
          throw new Error('CHAT_RUN_COMMIT_SESSION_MISMATCH')
        }
        await timeStepAwait('writer.finalize.lease_guard_ms', () => assertChatRunCommitLease(trx, {
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          runId: input.runId,
          leaseOwner: authority.leaseOwner,
          leaseGeneration: authority.leaseGeneration,
        }))
        const matchingSteps = await timeStepAwait('writer.finalize.step_lock_ms', () =>
          readLifecycleRepositoryPages(after => withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.lifecycleListCommitStepCandidatesPage(scope, {
              sessionId: input.sessionId, runId: input.runId, toolCallId: authority.toolCallId,
              idempotencyKey: input.idempotencyKey!, stepId: authority.stepId ?? undefined, state: 'running',
            }, { after }))))
        if (matchingSteps.length !== 1) {
          throw new Error('CHAT_RUN_COMMIT_STEP_MISMATCH')
        }
        settledStep = matchingSteps[0]
        const actionLog = await timeStepAwait('writer.finalize.action_log_guard_ms', () => trx
          .selectFrom('action_log')
          .select(['id', 'source', 'idempotency_key'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.actionLogId!)
          .where('source', '=', 'chat')
          .where('idempotency_key', '=', input.idempotencyKey!)
          .executeTakeFirst())
        if (!actionLog) throw new Error('CHAT_RUN_COMMIT_ACTION_LOG_MISMATCH')
      }

      // Only exact durable tool receipts can attach writer output. Model prose/sources cannot
      // manufacture a card; recovered runs and reloaded messages retain the same writer bytes.
      const mailPreviews = []
      {
        const steps = await timeStepAwait('writer.finalize.mail_preview_receipts_ms', () => readLifecycleCompletedToolResults(trx, input.tenantId, input.sessionId, input.runId, 'email_draft_create'))
        for (const step of steps) {
          const envelope = isObjectRecord(step.result_json) ? step.result_json : {}
          let result: unknown = envelope.tool_result
          if (typeof result === 'string') {
            try { result = JSON.parse(result) } catch { continue }
          }
          const card = readMailComposeCardReceipt(result)
          if (card) mailPreviews.push(card)
        }
      }
      let answeredBy = authority?.answeredBy ?? null
      if (answeredBy) {
        const event = await trx.selectFrom('agent_session_pending_event').select('event_payload')
          .where('tenant_id', '=', input.tenantId).where('event_type', '=', 'chat.message.created')
          .where('dedupe_key', '=', `chat:user_message:${turn.thread_id}:${turn.user_message_id}`)
          .executeTakeFirst()
        const payload = isObjectRecord(event?.event_payload) ? event.event_payload : {}
        const preset = payload.chat_engine_preset
        answeredBy = { ...answeredBy, preset: preset === 'auto' || preset === 'fast' || preset === 'deep' ? preset : null }
      }
      const now = new Date()
      const answerId = randomUUID()
      const focus = input.focus && turn.focus_branch && turn.requested_by_user_id &&
        turn.status !== 'background' && turn.terminal_reason !== 'background_dependency_ready'
        ? { ...input.focus, user_id: turn.requested_by_user_id, thread_id: turn.thread_id,
          branch: turn.focus_branch, turn_id: turn.id, turn_number: turn.focus_number,
          request_id: turn.user_message_id, answer_id: answerId, answered_at: now.toISOString() } : undefined
      const scope = getChatTurnSnapshotScope()
      const deliveries = scope?.subjectDeliveries?.length
        ? (await import('./ChatQuestionContextPackage')).questionPackageDeliveries(scope, turn) : []
      const contacts = !dropOptionalMetadata && input.sources?.length && turn.focus_branch && turn.requested_by_user_id &&
        turn.status !== 'background' && turn.terminal_reason !== 'background_dependency_ready' && (focus?.subject || deliveries.length)
        ? await (await import('../atomic-units/SubjectWorkingStateProjection')).subjectContactReceipts(trx, {
            tenantId: input.tenantId, userId: turn.requested_by_user_id, threadId: turn.thread_id, turnId: turn.id,
            requestId: turn.user_message_id, answerId, sources: input.sources, focus, deliveries,
          }) : []
      markStepTiming('writer.finalize.insert_started_offset_ms')
      const message = await timeStepAwait('writer.finalize.insert_ms', () => trx
        .insertInto('chat_messages')
        .values({
          id: answerId,
          thread_id: turn.thread_id,
          role: 'assistant',
          content: input.content,
          reasoning_content: input.reasoningContent ?? authority?.replyThinking ?? null,
          used_snippets: jsonbArray(dropOptionalMetadata ? [] : input.usedSnippets),
          sources: jsonbArray(dropOptionalMetadata ? [] : input.sources),
          message_params: withChatSender({ ...assistantReplyMessageParams(input.responseChoices, input.details),
            ...(authority?.sourceOmissionNames !== undefined
              ? chatSourceOmissionMessageParams(authority.sourceOmissions ?? [], authority.sourceOmissionNames)
              : {}),
            ...(authority?.sourceStatusNotice
              ? chatSourceStatusNoticeMessageParams(authority.sourceStatusNotice) : {}),
            ...chatServerReplyParams(authority),
            ...(focus ? { focus: focus as unknown as string } : {}),
            ...(contacts.length ? { subject_contacts: contacts as unknown as string } : {}),
            ...chatKnowledgeReplyParams(input.tenantId, turn.thread_id, input.turnId),
            ...(answeredBy ? { [CHAT_ANSWERED_BY_MESSAGE_PARAM]: JSON.stringify(answeredBy) } : {}),
            ...(mailPreviews.length ? { mail_compose: JSON.stringify(mailPreviews) } : {}) }, { class: 'self' }),
          agent_session_id: input.sessionId,
          agent_session_run_id: input.runId,
          chat_turn_id: input.turnId,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow())
      markStepTiming('writer.finalize.insert_completed_offset_ms')
      insertCompletedAt = Date.now()

      /* A turn can have handed off to the background before the reply arrived. The placeholder is
         resolved here rather than left for a reader to see beside the answer it promised. */
      await timeStepAwait('writer.finalize.supersede_handoff_ms', () => supersedeBackgroundHandoff({
        db: trx,
        threadId: turn.thread_id,
        turnId: input.turnId,
        runId: input.runId,
        supersedingMessageId: message.id,
      }))

      const completedTurn = await timeStepAwait('writer.finalize.complete_turn_ms', () => trx
        .updateTable('chat_turn')
        .set({
          final_message_id: message.id,
          status: 'completed',
          terminal_reason: 'assistant_reply_persisted',
          completed_at: now,
          active_run_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId)
        .where('active_run_id', '=', input.runId)
        .returningAll()
        .executeTakeFirst())
      if (!completedTurn) {
        throw new Error(`Chat turn ${input.turnId} changed while finalizing its assistant reply`)
      }
      if (contacts.length && completedTurn.status === 'completed' && completedTurn.completed_at &&
          completedTurn.final_message_id === message.id && message.chat_turn_id === completedTurn.id &&
          message.thread_id === completedTurn.thread_id && message.role === 'assistant' && message.ai_context_enabled &&
          !message.deleted_at && !message.superseded_by_message_id) {
        // Only the committed final reply and its wake establish delivery. A rolled-back attempt
        // never runs this task. A focus-only contact keeps the previous snapshot and its own date.
        const unique = new Map(contacts.map(c => [c.object_ref_id, c]))
        const completedAt = completedTurn.completed_at
        const values = [...unique.values()].map(contact => {
          const snapshot = deliveries.find(d => d.isTest === contact.is_test && d.objectRefId === contact.object_ref_id)
          return {
            tenant_id: contact.tenant_id, user_id: contact.user_id, object_ref_id: contact.object_ref_id,
            last_turn_id: completedTurn.id, last_contact_at: completedAt, is_test: contact.is_test,
            delivered_state: snapshot ? { ...snapshot.state, delivered_at: completedAt.toISOString() } : {},
          }
        })
        afterCommit.push({ phase: 'subject_last_contact', run: () => this.db.insertInto('subject_last_contact')
          .values(values).onConflict(c => c.columns(['tenant_id', 'user_id', 'object_ref_id']).doUpdateSet({
            last_turn_id: sql`excluded.last_turn_id`, last_contact_at: sql`excluded.last_contact_at`, is_test: sql`excluded.is_test`,
            delivered_state: sql`case
              when excluded.is_test <> subject_last_contact.is_test then excluded.delivered_state
              when excluded.delivered_state = '{}'::jsonb or
                (excluded.delivered_state->>'built_at')::timestamptz < (subject_last_contact.delivered_state->>'built_at')::timestamptz
              then subject_last_contact.delivered_state
              else excluded.delivered_state end`,
          }).where(sql<boolean>`(subject_last_contact.is_test and not excluded.is_test) or
            (subject_last_contact.is_test = excluded.is_test and (excluded.last_contact_at, excluded.last_turn_id) >
              (subject_last_contact.last_contact_at, subject_last_contact.last_turn_id))`)).execute() })
      }
      if (authority?.onboardingWebsiteDeclined && turn.requested_by_user_id) {
        const { saveOnboardingWebsiteDecline } = await import('../../onboarding/onboardingWorkspaceState')
        await saveOnboardingWebsiteDecline(trx, { tenantId: input.tenantId, userId: turn.requested_by_user_id }, {
          threadId: turn.thread_id, userMessageId: turn.user_message_id,
        })
      }

      // Seal all messages actually presented to this run with its one final reply.
      const interjections = await trx.selectFrom('agent_session_pending_event').select(['id', 'event_payload'])
        .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
        .where('event_type', '=', 'chat.user_message.interject').where('processed_at', 'is', null)
        .where(sql<boolean>`event_payload->>'applied_run_id' = ${input.runId}`)
        .orderBy('created_at', 'asc').orderBy('id', 'asc').execute()
      for (const event of interjections) {
        const payload = event.event_payload as Record<string, unknown>
        if (payload.thread_id !== turn.thread_id || typeof payload.chat_turn_id !== 'string') continue
        const next = await trx.updateTable('chat_turn').set({ status: 'completed', final_message_id: message.id,
          terminal_reason: 'answered_in_running_turn', completed_at: now, updated_at: now })
          .where('tenant_id', '=', input.tenantId).where('thread_id', '=', turn.thread_id)
          .where('id', '=', payload.chat_turn_id).where('status', '=', 'queued')
          .returning('id').executeTakeFirst()
        if (!next) throw new Error('CHAT_INTERJECTION_TURN_CHANGED')
        await trx.updateTable('agent_session_pending_event').set({ processed_at: now, disposition: 'consumed' })
          .where('tenant_id', '=', input.tenantId).where('id', '=', event.id)
          .where('processed_at', 'is', null).execute()
      }

      // The final provider turn is only one request. The attempt ledger includes every request
      // and retry in this run; preserve unknown dimensions when its coverage is incomplete.
      const runCounters = authority
        ? await timeStepAwait('writer.finalize.counters_ms', () => readTerminalRunCounters(trx, {
            tenantId: input.tenantId,
            runId: input.runId,
            requireProviderAttempts: true,
          }))
        : null

      // A queued write still needs this exact session, open run and lease after COMMIT.
      const closeSession = (connection: DbExecutor, completedAt: Date, actionCount: number) =>
        timeStepAwait('writer.finalize.terminal_state_ms', () => this.completeTerminalState(connection, {
          tenantId: input.tenantId,
          turn: completedTurn,
          sessionId: input.sessionId,
          runId: input.runId,
          decisionState: 'done_candidate',
          stopReason: 'chat_message_create',
          errorJson: null,
          processedUserMessageId: turn.user_message_id,
          threadStatus: 'idle',
          completedAt,
          // The separate lease-fenced terminal write owns finished_at.
          deferRunFinishedAt: true,
          ...(authority
            ? {
                syncSessionRunCounters: true,
                runCounters: {
                  executedActionCount: actionCount,
                  ...(typeof runCounters?.promptTokens === 'number'
                    ? { promptTokens: runCounters.promptTokens }
                    : {}),
                  ...(typeof runCounters?.completionTokens === 'number'
                    ? { completionTokens: runCounters.completionTokens }
                    : {}),
                },
              }
            : {}),
        }))
      if (!authority?.settleChatMemory) await closeSession(trx, now, settledStep?.step_index ?? 0)

      let runtimeAuthority: ChatTurnFinalizationResult['runtimeAuthority']
      if (authority && settledStep) {
        const [
          { settleStepRecordInTransaction },
          { writeRunTerminalState },
        ] = await Promise.all([
          import('../../ai-employees/canonical/runtime/stepRecovery'),
          import('../../ai-employees/canonical/runtime/runTerminalGuards'),
        ])
        const runtimeTimings = currentStepTimingsSnapshot()
        await settleStepRecordInTransaction({
          db: trx,
          tenantId: input.tenantId,
          runId: input.runId,
          runLeaseOwner: authority.leaseOwner,
          runLeaseGeneration: authority.leaseGeneration,
          stepId: settledStep.id,
          toolKey: 'chat_message_create',
          resultStatus: 'success',
          resultJson: {
            runtime_authority: { step_id: settledStep.id, step_settled: true },
            // Commit the expected receipts with the reply, before any queued write starts.
            ...(authority.settleChatMemory ? { queued_memory: {
              call_ids: authority.settleChatMemory.callIds, lease_generation: authority.leaseGeneration,
            } } : {}),
            message_id: message.id,
            ...(authority.focusTaskDerived ? { focus_task_derived: true } : {}),
            ...(authority.sourceOmissions?.length ? { source_omissions: authority.sourceOmissions } : {}),
            ...(Object.keys(runtimeTimings).length ? { runtime_timings: runtimeTimings } : {}),
          },
          latencyMs: settledStep.started_at
            ? Math.max(0, now.getTime() - new Date(settledStep.started_at).getTime())
            : 0,
          actionLogId: input.actionLogId!,
          errorJson: null,
        })
        // The reply, final slot and exact step always commit together.
        const deliveredStep = settledStep
        const eventIdentity = {
          tenant_id: input.tenantId,
          session_id: input.sessionId,
          run_id: input.runId,
          step_id: deliveredStep.id,
          occurred_at: now.toISOString(),
        }
        const progressKey = 'chat.tools.chatReplyDelivered'
        afterCommit.push({ phase: 'runtime_events', run: () => emitRuntimeEvents([
          {
            ...eventIdentity,
            event_id: runtimeEventDedupId('tool', deliveredStep.id, 'progress', progressKey),
            type: 'tool.progress',
            payload_json: {
              status_key: 'running', tool_key: 'chat_message_create',
              tool_call_id: authority.toolCallId,
              progress: { completed: 0, total: 0, label_key: progressKey },
            },
          },
          {
            ...eventIdentity,
            event_id: runtimeEventDedupId('tool', deliveredStep.id, 'completed'),
            type: 'tool.completed',
            payload_json: {
              status_key: 'completed', tool_key: 'chat_message_create',
              tool_call_id: authority.toolCallId,
              duration_ms: deliveredStep.started_at
                ? Math.max(0, now.getTime() - new Date(deliveredStep.started_at).getTime()) : 0,
            },
          },
          {
            ...eventIdentity,
            event_id: runtimeEventDedupId('step', deliveredStep.id, 'completed'),
            type: 'step.completed',
            payload_json: { status_key: 'completed', step_index: deliveredStep.step_index },
          },
        ], { db: this.db }) })
        afterCommit.push({ phase: 'working_state', run: async () => {
          const { emitChatWorkingStateEvent } = await import('../../ai-employees/canonical/runtime/loopLifecycle')
          return emitChatWorkingStateEvent({
            db: this.db,
            tenantId: input.tenantId,
            sessionId: input.sessionId,
            runId: input.runId,
            threadId: turn.thread_id,
            stepIndex: deliveredStep.step_index,
            toolName: 'chat_reply_delivered',
            presentationScope: 'primary',
            phase: 'completed',
            status: 'complete',
            detail: 'The assistant reply is persisted and visible.',
          })
        } })
        const closeRun = (connection: typeof trx, finishedAt: Date) => writeRunTerminalState({ tenantId: input.tenantId,
          db: connection,
          runId: input.runId,
          patch: {
            finished_at: finishedAt,
            stop_reason: 'chat_message_create',
            decision_state_after: 'done_candidate',
            error_json: null,
            updated_at: finishedAt,
          },
          runtimeTimings,
          leaseFence: { owner: authority.leaseOwner, generation: authority.leaseGeneration },
        })
        const settleMemory = authority.settleChatMemory
        if (!settleMemory) {
          await closeRun(trx, now)
        } else {
          finishAfterMemory = async () => {
            // No checkout from the reply transaction is held during tool execution.
            const actionCount = await settleMemory.drain(deliveredStep.step_index)
            const { assertChatRunCommitLease } = await import('../../ai-employees/canonical/runtime/loopLifecycle')
            await withChatLifecycleCheckout(() => this.db.transaction().execute(async connection => {
              const session = await withLifecycleRepositoryScope(connection, input.tenantId, scope =>
                lifecycleAgentSessions.lockAgentSession(scope, input.sessionId))
              if (session?.active_run_id !== input.runId) throw new Error('CHAT_RUN_COMMIT_SESSION_MISMATCH')
              await assertChatRunCommitLease(connection, {
                tenantId: input.tenantId, sessionId: input.sessionId, runId: input.runId,
                leaseOwner: authority.leaseOwner, leaseGeneration: authority.leaseGeneration,
              })
              const finishedAt = new Date()
              await closeSession(connection, finishedAt, actionCount)
              await closeRun(connection, finishedAt)
            }))
          }
        }
        if (turn.requested_by_user_id && message.semantic_type === 'plain') {
          const { BResultService } = await import('../BResultService')
          const owner = { tenantId: input.tenantId, userId: turn.requested_by_user_id }
          const report = await new BResultService(trx).storeRunReport({
            ...owner,
            sessionId: input.sessionId,runId: input.runId,stepId: settledStep.id,
            turnId: turn.id,threadId: turn.thread_id,messageId: message.id,
            originalSentence: message.content ?? '',sources: message.sources,
          })
          if (report) {
            checkReport = () => new BResultService(this.db).checkCreatedResultStatements(owner, report)
          }
        }
        runtimeAuthority = { step_id: settledStep.id, step_settled: true }
      }

      const memorySource = this.memoryPassSource(input, { kind: 'created', turn: completedTurn, message })
      if (memorySource) {
        // The reply wake must see the queued receipt on the first read. Only the existing
        // job is staged here. Its lease and model run start after the reply commits.
        await sql`SAVEPOINT chat_reply_memory_pass`.execute(trx)
        let memoryJobId: string | null = null
        try {
          memoryJobId = await ensureChatMemoryPassJob(trx, memorySource)
        } catch {
          await sql`ROLLBACK TO SAVEPOINT chat_reply_memory_pass`.execute(trx)
          await trx.updateTable('chat_messages').set({
            message_params: sql`message_params || '{"memory_pass_enqueue_failed":true}'::jsonb`,
          }).where('thread_id', '=', message.thread_id).where('id', '=', message.id).execute()
          console.warn('[chat-memory-pass]', { reason: 'enqueue_failed', turn_id: completedTurn.id })
        }
        await sql`RELEASE SAVEPOINT chat_reply_memory_pass`.execute(trx)
        if (memoryJobId) {
          const jobId = memoryJobId
          const dispatch = () => dispatchChatMemoryPassAfterCommit(this.db, memorySource, jobId)
          if (finishAfterMemory) {
            // The reply and its queued receipt commit first. Only the pass
            // depends on the saves. A crash leaves the same job for discovery.
            const settleWrites = finishAfterMemory
            finishAfterMemory = async () => {
              await settleWrites()
              await dispatch()
            }
          } else {
            afterCommit.push({ phase: 'memory_pass_dispatch', run: dispatch })
          }
        }
      }

      await sql`select pg_notify(${CHAT_MESSAGE_WAKE_CHANNEL}, ${JSON.stringify({
        tenant_id: turn.tenant_id, thread_id: turn.thread_id,
        chat_turn_id: turn.id, message_id: message.id,
      })})`.execute(trx)
      transactionReadyAt = Date.now()
      return {
        kind: 'created',
        message,
        turn: completedTurn,
        ...(runtimeAuthority ? { runtimeAuthority } : {}),
      }
    }))
    // INSERT completion above is still inside the transaction. This boundary includes all
    // authority/step/run writes and COMMIT; never label the earlier statement stamp as commit.
    const committedAt = Date.now()
    recordStepTiming('writer.finalize.committed_unix_ms', committedAt)
    // This is AFTER the actual reply/step/run transaction, not an INSERT/first-token stamp.
    if (committed.kind === 'created' && committed.message && committed.turn?.status === 'completed' &&
        committed.runtimeAuthority?.step_settled && input.actionLogId) {
      // The existing owner-fenced callback is synchronous. Only its own 0→1 seal transition
      // may persist this snapshot; a nested foreign/already-sealed owner contributes nothing.
      const alreadySealed = currentStepTimingsSnapshot().write_statements_final_sealed === 1
      createWriteStatementsFinalFence(`${input.tenantId}:${input.runId}`)()
      const sealedMetrics = currentStepTimingsSnapshot()
      if (!alreadySealed && sealedMetrics.write_statements_final_sealed === 1) {
        const finalWriteMetrics = Object.fromEntries(Object.entries(sealedMetrics)
          .filter(([key, value]) => /^(?:write_statements_|write_statement_class_|unclassified_statements_)/.test(key) &&
            typeof value === 'number' && Number.isFinite(value)))
        const finalStepId = committed.runtimeAuthority.step_id
        const finalMessageId = committed.message.id
        afterCommit.push({ phase: 'final_write_timings', run: async () => {
          const updated = await withLifecycleRepositoryScope(this.db, input.tenantId, scope =>
            lifecycleAgentSessions.lifecyclePersistFinalWriteMetrics(scope, {
              sessionId: input.sessionId, runId: input.runId, actionLogId: input.actionLogId,
              turnId: input.turnId, stepId: finalStepId, messageId: finalMessageId, metrics: finalWriteMetrics,
            }))
          if (updated.rows.length !== 1) throw new Error('CHAT_FINAL_WRITE_TIMINGS_FENCE_MISMATCH')
        } })
      }
    }

    if (committed.kind === 'created' && committed.message && committed.turn) {
      markLogolyticsChatFirstText(committed.turn.id)
      console.info('[Chat reply committed]', {
        tenant_id: input.tenantId, turn_id: input.turnId, run_id: input.runId,
        message_id: committed.message.id, insert_completed_unix_ms: insertCompletedAt,
        transaction_ready_unix_ms: transactionReadyAt, committed_unix_ms: committedAt,
      })
      const message = committed.message, turn = committed.turn
      const snapshot = getChatTurnSnapshotScope()
      if (turn.status === 'completed' && snapshot?.turnId === turn.id &&
          snapshot.tenantId === turn.tenant_id && snapshot.threadId === turn.thread_id && snapshot.enqueueComparison) {
        // (decided 16.12.2026 20:2x Vienna, "Ja, abschalten."): the shadow comparison is switched off.
        // No comparison job is enqueued any more; the snapshot hook is only dropped.
        delete snapshot.enqueueComparison
      }
      afterCommit.push({ phase: 'result_notification', run: () => this.notifyDeliveredChatResult(this.db, {
        tenantId: input.tenantId, userId: turn.requested_by_user_id,
        threadId: turn.thread_id, message, backgroundRunId: input.runId,
      }) })
      // PG_NOTIFY and the reply are committed already. Start independent followups together;
      // their failure cannot turn an attributed, visible answer into a failed/repeated write.
      const outcomes = await Promise.allSettled(afterCommit.map(task => task.run()))
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status !== 'rejected') continue
        const code = (outcome.reason as { code?: unknown } | null)?.code
        console.warn('[Chat reply after commit]', {
          event: 'followup_failed', phase: afterCommit[index]!.phase,
          tenant_id: input.tenantId, run_id: input.runId, message_id: message.id,
          code: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
            ? code : 'CHAT_REPLY_FOLLOWUP_FAILED',
        })
      }
      await finishAfterMemory?.()
      await checkReport?.()
    }
    return committed
  }

  private async recordReplyMetadataDropped(input: ChatTurnAssistantReplyInput): Promise<void> {
    await this.db
      .insertInto('agent_session_event')
      .values({
        id: randomUUID(),
        session_id: input.sessionId,
        tenant_id: input.tenantId,
        run_id: input.runId,
        event_type: 'chat.reply.metadata_dropped',
        event_payload: sql`${JSON.stringify({
          chat_turn_id: input.turnId,
          reason: 'invalid_json_metadata',
          recovered: true,
        })}::jsonb`,
        created_at: new Date(),
      })
      .execute()
  }

  /**
   * Compatibility entry point retained for existing callers. Canonical chat replies now persist
   * usage counters and close the run in the same transaction that writes the reply and settles its
   * step, so a post-commit write here would reintroduce the atomicity gap.
   */
  async updateReplyUsage(input: {
    tenantId: string
    runId: string
    promptTokens?: number
    completionTokens?: number
    executedActionCount?: number
    finishedAt?: Date
  }): Promise<void> {
    const current = await withLifecycleRepositoryScope(this.db, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, input.runId))
    // Preserve the authoritative atomic reply's aggregate, including unknown dimensions, when
    // the loop's post-step closure arrives. Receipt-absent legacy callers retain their existing
    // idempotent compatibility fill below.
    if (
      current?.finished_at &&
      current.stop_reason === 'chat_message_create' &&
      current.decision_state_after === 'done_candidate'
    ) {
      const authoritySteps = await readLifecycleRepositoryPages(after => withLifecycleRepositoryScope(this.db, input.tenantId, scope =>
        lifecycleAgentSessions.lifecycleListAuthorityStepsPage(scope, current.session_id, input.runId, { after })))
      if (authoritySteps.length > 0) {
        const { hasExactAuthoritySettledStep } =
          await import('../../ai-employees/canonical/runtime/stepRecovery')
        for (const step of authoritySteps) {
          if (
            step.tool_call_id &&
            (await hasExactAuthoritySettledStep({
              db: this.db,
              tenantId: input.tenantId,
              runId: input.runId,
              stepId: step.id,
              toolCallId: step.tool_call_id,
              toolResult: '',
            }))
          ) {
            // The atomic finalizer owns complete run usage and unknown dimensions alike.
            // A post-step single-turn value must not replace either after the reply commits.
            return
          }
        }
        // An unverifiable receipt is not a legacy receipt absence. Preserve the committed
        // counters and visible reply; a post-success usage fill cannot establish better totals.
        return
      }
      const patch: Record<string, unknown> = { updated_at: new Date() }
      let changed = false
      if (
        typeof input.promptTokens === 'number' &&
        input.promptTokens !== current.cumulative_prompt_tokens
      ) {
        patch.cumulative_prompt_tokens = input.promptTokens
        changed = true
      }
      if (
        typeof input.completionTokens === 'number' &&
        input.completionTokens !== current.cumulative_completion_tokens
      ) {
        patch.cumulative_completion_tokens = input.completionTokens
        changed = true
      }
      if (
        typeof input.executedActionCount === 'number' &&
        input.executedActionCount !== current.executed_action_count
      ) {
        patch.executed_action_count = input.executedActionCount
        changed = true
      }
      if (changed) {
        await withLifecycleRepositoryScope(this.db, input.tenantId, scope => lifecycleAgentSessions.lifecycleFillAuthoritativeRunCounters(scope, input.runId, patch))
      }
      return
    }

    // Preserve the post-step compatibility path for legacy direct service callers. Its open run
    // still needs the old finish/counter write because it did not carry trusted commit authority.
    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (typeof input.promptTokens === 'number') patch.cumulative_prompt_tokens = input.promptTokens
    if (typeof input.completionTokens === 'number') {
      patch.cumulative_completion_tokens = input.completionTokens
    }
    if (typeof input.executedActionCount === 'number') {
      patch.executed_action_count = input.executedActionCount
    }
    if (input.finishedAt) patch.finished_at = input.finishedAt
    await withLifecycleRepositoryScope(this.db, input.tenantId, scope =>
      lifecycleAgentSessions.lifecycleUpdateLegacyRunUsage(scope, input.runId, patch, Boolean(input.finishedAt)))
  }

  async finalizeCompletedWriteRefusal(input: {
    tenantId: string; threadId: string; turnId: string; sessionId: string; runId: string
  }): Promise<boolean> {
    const run = await withLifecycleRepositoryScope(this.db, input.tenantId, scope => lifecycleAgentSessions.lifecycleReadRunInTurn(scope, input.sessionId, input.runId, input.turnId))
    const proof = readCompletedWriteRefusal(run?.error_json)
    if (!proof || run?.finished_at || proof.runId !== input.runId ||
        proof.turnId !== input.turnId || proof.sessionId !== input.sessionId) return false
    const result = await this.finalizeFailure({ ...input, reason: 'worker_failed',
      message: 'The run was interrupted after confirmed changes. No changes were repeated.',
      requireCompletedWriteRefusal: proof })
    return result?.kind === 'created' || result?.kind === 'already_finalized'
  }

  async finalizeFailure(input: {
    tenantId: string
    threadId: string
    reason: ChatTurnRecoveryReason
    semanticFailureReason?: 'context_capacity'
    message: string
    limit?: ChatRunFailureLimit
    providerFailure?: ChatProviderFailure | null
    budgetFailure?: ChatSemanticMessageFields | null
    runtimeFailure?: Record<string, unknown>
    preparationFailure?: ChatPreparationFailureNotice
    turnId?: string | null
    sessionId?: string | null
    runId?: string | null
    /** Settled P06 continuation failures must still prove expired exact ownership at commit. */
    requireExpiredRunLease?: { owner: string; generation: number }
    requireCompletedWriteRefusal?: CompletedWriteRefusal
    requireTerminalRunBefore?: Date
    stallFence?: lifecycleAgentSessions.ChatRunStallFence
  }): Promise<ChatTurnFinalizationResult | null> {
    const resolvedTurn = input.turnId
      ? await this.get(input.tenantId, input.turnId)
      : await this.findRecoverableTurn(input.tenantId, input.threadId, input.runId ?? null)
    if (!resolvedTurn) return null
    const failureCode = runFailureCode(input.runtimeFailure)
    const copyReason = input.reason === 'runtime_stalled' ? 'stale_progress_timeout' : input.reason
    const providerFailure = !input.budgetFailure && !input.semanticFailureReason ? input.providerFailure : null
    let providerContent: string | null = null
    if (providerFailure && resolvedTurn.thread_id === input.threadId && !isTerminal(resolvedTurn.status) && !resolvedTurn.final_message_id) {
      const source = await lifecycleAgentSessions.getOwnerPromptSourceTurn(
        lifecycleAgentSessions.agentSessionScope(input.tenantId, this.db),
        { tenantId: input.tenantId, threadId: input.threadId, turnId: resolvedTurn.id,
          actorUserId: resolvedTurn.requested_by_user_id, sourceMessageId: resolvedTurn.user_message_id },
      ).catch(() => undefined)
      const language = detectCurrentMessageLanguage(source?.content ?? '') ??
        (await loadCanonicalPromptPreferences(this.db, input.tenantId, resolvedTurn.requested_by_user_id)
          .catch(() => undefined))?.user_language.primary_language
      providerContent = chatProviderFailureContent(providerFailure, language)
    }

    const replyRunId = input.runId ?? resolvedTurn.active_run_id
    const writeNotice = input.requireCompletedWriteRefusal && replyRunId
      ? completedWriteInterruptionNotice(await loadStoppedChatSteps(this.db, input.tenantId, replyRunId)) : null
    if (input.requireCompletedWriteRefusal && !writeNotice) return { kind: 'stale', message: null, turn: resolvedTurn }
    const candidate = replyRunId && !isTerminal(resolvedTurn.status) && !resolvedTurn.final_message_id
      ? await collectStoppedChatReply(this.db, {
          tenantId: input.tenantId, threadId: input.threadId,
          userMessageId: resolvedTurn.user_message_id, runId: replyRunId,
          userId: resolvedTurn.requested_by_user_id,
        }, input.semanticFailureReason ?? copyReason, undefined, undefined, undefined, {
          runtimeFailure: input.runtimeFailure, providerFailure: input.providerFailure,
          budgetFailure: Boolean(input.budgetFailure),
          finishedDraftOnly: Boolean(input.requireCompletedWriteRefusal || input.budgetFailure || input.requireTerminalRunBefore),
        }).catch(() => null)
      : null
    // The stored line says the server's sentences in the language of the question.
    const noticeSentences = (reply: NonNullable<typeof candidate>, base: string | null) => [base, ...reply.said ?? []].filter(Boolean).join('\n\n')

    const result = await withChatLifecycleCheckout(() => this.db.transaction().execute<ChatTurnFinalizationResult>(async (trx) => {
      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', resolvedTurn.id)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (!turn) return { kind: 'missing', message: null, turn: null }
      if (input.stallFence) {
        const runId = input.runId
        const sessionId = input.sessionId
        if (!runId || !sessionId || turn.thread_id !== input.threadId || turn.agent_session_id !== sessionId) {
          return { kind: 'stale', message: null, turn }
        }
        if (isTerminal(turn.status)) {
          // No message write is needed. Serialize the exact old run's release under
          // the normal turn -> session -> run lock order.
          const owner = await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.lifecycleLockChatSession(scope, sessionId, turn.thread_id))
          if (!owner) return { kind: 'stale', message: null, turn }
          const now = new Date()
          const settled = await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.lifecycleTerminalizeRun(scope, {
              runId, decisionState: 'blocked', stopReason: input.reason, completedAt: now,
              errorJson: { message: input.message, recovered_by: 'chat_turn_lifecycle',
                reason: input.reason, cause: input.runtimeFailure },
              stallFence: input.stallFence, stalledTerminalTurn: true,
            }))
          if (Number(settled.numUpdatedRows) === 0) return { kind: 'stale', message: null, turn }
          // The terminal turn and its reply already won. Only release the exact old owner.
          await updateAgentSessionForCurrentRun({ db: trx, tenantId: input.tenantId, sessionId, runId,
            patch: { active_run_id: null, lock_status: 'idle', lock_acquired_at: null, lock_expires_at: null, updated_at: now } })
          return { kind: 'already_finalized', message: null, turn }
        }
        if (turn.active_run_id !== runId) return { kind: 'stale', message: null, turn }
        // The normal terminal write checks the current session, progress and lease while
        // holding the session lock, after preparing the existing single notice.
      }
      if (turn.status === 'cancelled') return { kind: 'cancelled', message: null, turn }

      if (turn.final_message_id) {
        const existing = await trx
          .selectFrom('chat_messages')
          .selectAll()
          .where('id', '=', turn.final_message_id)
          .executeTakeFirst()
        return { kind: 'already_finalized', message: existing ?? null, turn }
      }

      if (isTerminal(turn.status) || hasConflictingActiveOwner(turn, input) ||
          (candidate && replyRunId !== turn.active_run_id)) {
        return { kind: 'stale', message: null, turn }
      }

      const now = new Date()
      const runId = input.runId ?? turn.active_run_id
      const sessionId = input.sessionId ?? turn.agent_session_id
      if (input.requireTerminalRunBefore) {
        if (!runId || !sessionId || turn.thread_id !== input.threadId || turn.active_run_id !== runId ||
            turn.agent_session_id !== sessionId || turn.status !== 'running' || turn.cancel_requested_at) {
          return { kind: 'stale', message: null, turn }
        }
        // A claim or a second sweep can win after discovery. Re-read eligibility while holding
        // the canonical turn -> session locks, before persisting a notice or releasing the session.
        const owner = await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
          lifecycleAgentSessions.lifecycleLockChatSession(scope, sessionId, turn.thread_id))
        if (!owner || !await terminalChatTurnRecoveryCandidates(trx, input.tenantId, input.requireTerminalRunBefore)
          .select('run.id').where('turn.id', '=', turn.id).where('run.id', '=', runId).executeTakeFirst()) {
          return { kind: 'stale', message: null, turn }
        }
        const marker = sql`event_payload -> ${sql.lit(SESSION_WAKE_CAUSE_PAYLOAD_KEY)}`
        const settledInterjections = await trx.updateTable('agent_session_pending_event')
          .set({ processed_at: now, disposition: 'session_ended' })
          .where('tenant_id', '=', input.tenantId)
          .where('session_id', '=', sessionId)
          .where('event_type', '=', 'chat.user_message.interject')
          .where('processed_at', 'is', null)
          .where(sql<boolean>`(
            ${marker} ->> 'cause_id' <> id::text
            OR ${marker} ->> 'tenant_id' <> tenant_id::text
            OR ${marker} ->> 'session_id' <> session_id::text
          )`)
          .returning(['id', sql<string | null>`${marker} ->> 'cause_id'`.as('marker_id')])
          .execute()
        for (const event of settledInterjections) {
          console.warn(`[Chat recovery] Settling mismatched interjection ${event.id}, marker ${JSON.stringify(event.marker_id)}`)
        }
      }
      const refusal = input.requireCompletedWriteRefusal
      const expiryFence = refusal ? { owner: refusal.leaseOwner, generation: refusal.leaseGeneration } : input.requireExpiredRunLease
      if (expiryFence) {
        if (!runId || !sessionId || turn.active_run_id !== runId || turn.agent_session_id !== sessionId) return { kind: 'stale', message: null, turn }
        // Same canonical lock order as claimRun: turn -> session -> run. Holding the expired run
        // lock prevents renewal or a newer lease owner from racing message/turn persistence.
        const owner = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, sessionId))
        if (!owner || owner.active_run_id !== runId || (refusal ? owner.decision_state === 'recovery_blocked_continuation' : owner.decision_state !== 'recovery_blocked_continuation') || owner.status !== 'active' || owner.source_entity_type !== 'chat_thread' || owner.source_entity_id !== turn.thread_id) return { kind: 'stale', message: null, turn }
        const expiredRun = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleLockExpiredTurnRun(scope, sessionId, runId, turn.id, expiryFence))
        if (!expiredRun) return { kind: 'stale', message: null, turn }
        if (refusal) {
          const current = readCompletedWriteRefusal(expiredRun.error_json)
          if (!current || current.runId !== runId || current.turnId !== turn.id ||
              current.sessionId !== sessionId || current.leaseOwner !== refusal.leaseOwner ||
              current.leaseGeneration !== refusal.leaseGeneration ||
              current.replacementRunId !== refusal.replacementRunId || current.refusedAt !== refusal.refusedAt) {
            return { kind: 'stale', message: null, turn }
          }
        }
        const openStep = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleFindUnconfirmedRunStep(scope, sessionId, runId))
        const openAsk = await trx.selectFrom('agent_session_ask').select('id').where('tenant_id', '=', input.tenantId).where('session_id', '=', sessionId).where('status', '=', 'open').executeTakeFirst()
        const failure = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleFindUnavailableContinuationStep(scope, sessionId, runId))
        if (openStep || openAsk || (!refusal && !failure)) return { kind: 'stale', message: null, turn }
      }
      const recoveredReply = candidate?.revalidateDisclosure && !await candidate.revalidateDisclosure(this.db)
        ? candidate.disclosureFailure : candidate
      // A whole answer that was only not delivered needs no line: it ends the turn as it is.
      const finished = recoveredReply?.finished ? recoveredReply : null
      // A refused answer leaves the turn failed, also when a text about the rest stands in its place.
      const answered = recoveredReply && !recoveredReply.refusalNotice && !recoveredReply.unanswered
      const failure = writeNotice?.fields ?? input.budgetFailure ?? (
        input.semanticFailureReason ? runFailedSemanticFields(input.semanticFailureReason)
        : input.providerFailure ? providerFailedSemanticFields(input.providerFailure)
        : input.preparationFailure ? preparationFailedSemanticFields(input.preparationFailure)
        : runFailedSemanticFields(copyReason, input.limit)
      )
      // Before the counters lock the run: a step write takes the session, then the run.
      if (sessionId) await this.lockSessionBeforeMessage(trx, input.tenantId, sessionId)
      const runCounters = runId
        ? await readTerminalRunCounters(trx, { tenantId: input.tenantId, runId })
        : null
      // A failed model closing reply must not add machine prose after its real ready card.
      // Match the settled creation receipt and the revision's exact causal writer; no card from
      // another turn/run/owner can suppress this turn's ordinary failure notice.
      let readyArtifactCard: Selectable<Database['chat_messages']> | undefined
      if (!recoveredReply && runId && sessionId) {
        const artifactSteps = await readLifecycleCompletedToolResults(trx, input.tenantId, sessionId, runId, 'artifact_create')
        for (const step of artifactSteps) {
          let result: Record<string, any>
          try {
            const stored = step.result_json as { tool_result?: unknown } | null
            result = typeof stored?.tool_result === 'string' ? JSON.parse(stored.tool_result) : {}
          } catch { continue }
          if (!result || typeof result !== 'object') continue
          const receipt = result.receipt
          if (result.schema !== 'sara.artifact-receipt.v1' || !['ready', 'rendering'].includes(receipt?.state) ||
              typeof receipt.artifact_ref !== 'string' || typeof receipt.revision_ref !== 'string' ||
              (receipt.operation_ref !== null && typeof receipt.operation_ref !== 'string') ||
              !Array.isArray(receipt.outputs) || (receipt.state === 'rendering' && receipt.outputs.length === 0) ||
              receipt.outputs.some((output: any) => typeof output?.output_ref !== 'string')) continue
          // The PDF publication path need not wait for a second export format. Match the
          // required PDF slots against live bytes; every causal/ownership fence below stays.
          const pdfOutputs = receipt.outputs.filter((output: any) => output.format === 'pdf')
          const requiredOutputs = pdfOutputs.length ? pdfOutputs : receipt.outputs
          if (requiredOutputs.some((output: any) => output.state !== 'ready')) continue
          const outputIds = [...new Set<string>(requiredOutputs.map((output: { output_ref: string }) => output.output_ref))]
          readyArtifactCard = await trx.selectFrom('chat_messages as card').selectAll('card')
            .where('card.thread_id', '=', turn.thread_id).where('card.chat_turn_id', '=', turn.id)
            .where('card.role', '=', 'system').where('card.semantic_type', '=', 'artifact_revision')
            .where('card.deleted_at', 'is', null).where('card.superseded_by_message_id', 'is', null)
            .where(sql<boolean>`card.message_params ->> 'artifact_ref' = ${receipt.artifact_ref}`)
            .where(sql<boolean>`card.message_params ->> 'artifact_revision_ref' = ${receipt.revision_ref}`)
            .where(sql<boolean>`EXISTS (
              SELECT 1 FROM artifact_revision revision
              JOIN artifact_instance artifact ON artifact.id = revision.artifact_id AND artifact.tenant_id = revision.tenant_id
              WHERE revision.tenant_id = ${input.tenantId}::uuid AND revision.id::text = ${receipt.revision_ref}
                AND revision.causative_session_id = ${sessionId}::uuid AND revision.causative_run_id = ${runId}::uuid
                AND revision.causative_step_id = ${step.id}::uuid
                AND artifact.public_id = ${receipt.artifact_ref} AND artifact.owner_user_id = ${turn.requested_by_user_id}::uuid
                AND artifact.deleted_at IS NULL
                AND (SELECT count(*) FROM artifact_output output WHERE output.tenant_id = revision.tenant_id
                  AND output.revision_id = revision.id AND output.state = 'ready'
                  AND output.id::text = ANY(${sql.val(outputIds)}::text[])) = ${outputIds.length}
                AND ${receipt.operation_ref === null ? sql<boolean>`NOT EXISTS (
                  SELECT 1 FROM artifact_render_operation operation WHERE operation.tenant_id = revision.tenant_id
                    AND operation.revision_id = revision.id)` : sql<boolean>`EXISTS (
                  SELECT 1 FROM artifact_render_operation operation WHERE operation.tenant_id = revision.tenant_id
                    AND operation.revision_id = revision.id AND operation.id::text = ${receipt.operation_ref}
                    AND operation.state = 'succeeded')`}
            )`)
            .orderBy('card.id', 'asc').limit(1).executeTakeFirst()
          if (readyArtifactCard) break
        }
      }
      // Exactly one line of the system ends a run, and it holds all the server has to say.
      const line = readyArtifactCard || finished ? undefined : await trx.insertInto('chat_messages').values({
          id: randomUUID(),
          thread_id: turn.thread_id,
          role: 'system',
          content: recoveredReply
            ? noticeSentences(recoveredReply, writeNotice?.content ?? providerContent ?? input.message)
            : writeNotice?.content ?? providerContent ?? input.message,
          reasoning_content: null,
          used_snippets: jsonbArray([]),
          sources: jsonbArray([]),
          agent_session_id: sessionId ?? null,
          agent_session_run_id: runId ?? null,
          chat_turn_id: turn.id,
          ...failure,
          message_params: withChatSender({
            // Without words of the model, what would stand beside its answer stands on this line.
            ...(recoveredReply?.content ? {} : { ...recoveredReply?.messageParams, ...chatKnowledgeReplyParams(input.tenantId, turn.thread_id, turn.id) }),
            ...failure.message_params,
            ...runEndFacts(recoveredReply),
            // A start that fails has no run that could keep its error. No notice text reads this.
            ...(!answered && failureCode ? { failure_code: failureCode } : {}),
          }, { class: 'machine' }),
          created_at: now,
        }).returningAll().executeTakeFirstOrThrow()
      // The words of the model stand in a message of their own below it, also when they are only a beginning.
      const words = recoveredReply?.content ? await trx
        .insertInto('chat_messages')
        .values({
          id: randomUUID(),
          thread_id: turn.thread_id,
          role: 'assistant',
          content: recoveredReply.content,
          reasoning_content: null,
          used_snippets: jsonbArray(recoveredReply.usedSnippets),
          sources: jsonbArray(recoveredReply.sources),
          agent_session_id: sessionId ?? null,
          agent_session_run_id: runId ?? null,
          chat_turn_id: turn.id,
          semantic_type: 'plain', message_key: null, superseded_by_message_id: null,
          message_params: withChatSender({
            ...recoveredReply.messageParams,
            ...chatKnowledgeReplyParams(input.tenantId, turn.thread_id, turn.id),
          }, { class: 'self' }),
          created_at: line ? new Date(now.getTime() + 1) : now,
        })
        .returningAll()
        .executeTakeFirstOrThrow() : undefined
      const message = readyArtifactCard ?? words ?? line!
      // An open stream can have written the bare status of the run first. This line says it with everything.
      if (line) await trx.updateTable('chat_messages').set({ superseded_by_message_id: line.id })
        .where('thread_id', '=', turn.thread_id).where('chat_turn_id', '=', turn.id).where('role', '=', 'system')
        .where('message_key', '=', CHAT_MESSAGE_KEYS.terminalStatus).where('superseded_by_message_id', 'is', null).execute()

      await supersedeBackgroundHandoff({
        db: trx,
        threadId: turn.thread_id,
        turnId: turn.id,
        runId: runId ?? null,
        supersedingMessageId: message.id,
      })

      const sourceOmissions = recoveredReply?.sourceOmissions
      if (sourceOmissions && sessionId && runId) {
        await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
          lifecycleAgentSessions.recordRecoveredChatReplySourceOmissions(scope, { sessionId, runId, messageId: message.id, ...sourceOmissions }))
      }
      const failedTurn = await trx
        .updateTable('chat_turn')
        .set({
          final_message_id: message.id,
          status: answered ? 'completed' : 'failed',
          terminal_reason: input.reason === 'worker_failed' && input.providerFailure?.reason === 'rate_limit'
            ? 'provider_rate_limited' : input.reason,
          completed_at: now,
          active_run_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', turn.id)
        .returningAll()
        .executeTakeFirstOrThrow()

      await this.completeTerminalState(trx, {
        tenantId: input.tenantId,
        turn: failedTurn,
        sessionId,
        runId,
        decisionState: answered ? 'done_candidate' : input.reason === 'queue_wait_timeout' ? 'queue_recovered' : 'blocked',
        stopReason: input.reason,
        errorJson: {
          message: input.message,
          recovered_by: 'chat_turn_lifecycle',
          reason: input.reason,
          ...(refusal ? { completed_write_refusal: refusal } : {}),
          ...(input.runtimeFailure ? { cause: input.runtimeFailure } : {}),
        },
        processedUserMessageId: turn.user_message_id,
        threadStatus: await trx.selectFrom('agent_session_pending_event').select('id')
          .where('tenant_id', '=', input.tenantId).where('session_id', '=', input.sessionId)
          .where('event_type', '=', 'chat.knowledge.pending').where('processed_at', 'is', null)
          .where(sql<boolean>`event_payload ->> 'origin_run_id' = ${input.runId}`)
          .where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${input.turnId}`).executeTakeFirst() ? 'yielding' : 'idle',
        completedAt: now,
        runCounters,
        stallFence: input.stallFence,
        respectProviderDeadline: Boolean(input.requireExpiredRunLease) || input.reason === 'stale_progress_timeout' || input.reason === 'runtime_timeout',
      })

      if (!recoveredReply && sessionId && runId && !failedTurn.cancel_requested_at) {
        const causes = await trx.selectFrom('agent_session_pending_event').select('event_payload')
          .where('tenant_id', '=', input.tenantId).where('session_id', '=', sessionId)
          .where('event_type', '=', 'toolbroker.background.ready')
          .where('event_payload', '@>', JSON.stringify({ chat_turn_id: failedTurn.id })).execute()
        for (const cause of causes) {
          const payload = cause.event_payload as Record<string, unknown>
          if (payload.schema !== 'sara.chat.background-result.v1' || payload.dependency_type !== 'workplanner' ||
              typeof payload.dependency_run_id !== 'string' || typeof payload.broker_run_id !== 'string') continue
          const origin = await trx.selectFrom('tool_broker_run').select('agent_session_run_id')
            .where('tenant_id', '=', input.tenantId).where('id', '=', payload.broker_run_id).executeTakeFirst()
          if (!origin?.agent_session_run_id) continue
          const scope = { tenantId: input.tenantId, turnId: failedTurn.id, sessionId,
            originRunId: origin.agent_session_run_id, dependencyType: 'workplanner' as const,
            dependencyRunId: payload.dependency_run_id, brokerRunId: payload.broker_run_id,
            expectedFailedMessageId: message.id }
          const eligible = await new ChatTurnLifecycleService(trx).readFailedBackgroundDelivery(scope)
          if (!eligible || eligible.failedRunId !== runId) continue
          // Same transaction as failure acknowledgement: a crash cannot discard the reattempt.
          // Existing WorkPlanner outbox/queue owns delivery and its handoff retry budget.
          await new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), this.db).persistRequestInTransaction(trx, {
            tenantId: input.tenantId, userId: eligible.requesterUserId, runId: scope.dependencyRunId,
            intentKey: `chat-delivery:${runId}`, trigger: 'recover',
          })
        }
      }
      return { kind: 'created', message, turn: failedTurn }
    })).catch(error => {
      // The final run UPDATE refused an in-flight provider that appeared after an earlier read.
      // Transaction rollback removes every tentative message/turn/session write.
      if (error instanceof Error && (error.message === 'CHAT_PROVIDER_ATTEMPT_IN_FLIGHT' ||
          error.message === 'CHAT_STALLED_RUN_FENCE_LOST')) {
        return { kind: 'stale' as const, message: null, turn: resolvedTurn }
      }
      throw error
    })
    if (result.kind === 'created' && result.turn) {
      await this.dispatchChatRetrievalArrival(result.turn,
        result.message?.semantic_type === 'plain' ? result.message.id : undefined, true)
    }
    return result
  }

  /** One retained host completion; never reopens the canonical main final/run. */
  async beginKnowledgeSupplement(input: { tenantId: string; turnId: string; sessionId: string; runId: string; deadlineAt: Date | null; sourceKind?: 'asset_reading'; cohort: 'canary' | 'control' }): Promise<string | null> {
    if (input.deadlineAt !== null && (!Number.isFinite(input.deadlineAt.getTime()) || input.deadlineAt.getTime() <= Date.now())) return null
    return this.db.transaction().execute(async trx => {
      const turn = await trx.selectFrom('chat_turn').selectAll().where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turnId).forNoKeyUpdate().executeTakeFirst()
      if (!turn || turn.status !== 'running' || turn.final_message_id || turn.cancel_requested_at ||
          turn.agent_session_id !== input.sessionId || turn.active_run_id !== input.runId) return null
      // The supplement runs after the answer. Keep today's window (run start to its deadline) but
      // start counting it when this pending event is registered, so a long answer does not consume it.
      let deadlineAt = input.deadlineAt
      if (deadlineAt !== null) {
        const run = await trx.selectFrom('agent_session_run').select('started_at')
          .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).executeTakeFirst()
        if (run) deadlineAt = knowledgeSupplementDeadlineAt(deadlineAt, new Date(run.started_at))
      }
      const id = runtimeEventDedupId(input.sourceKind === 'asset_reading' ? 'chat-asset-reading-pending' : 'chat-knowledge-pending', input.tenantId, input.turnId, input.runId)
      await trx.insertInto('agent_session_pending_event').values({ id, tenant_id: input.tenantId,
        session_id: input.sessionId, event_type: 'chat.knowledge.pending', dedupe_key: id, merge_key: null,
        event_payload: { thread_id: turn.thread_id, chat_turn_id: turn.id, origin_run_id: input.runId,
          ...(input.sourceKind ? { source_kind: input.sourceKind } : {}),
          user_message_id: turn.user_message_id, requested_by_user_id: turn.requested_by_user_id,
          cohort: input.cohort, queue_job_id: turn.queue_job_id, queue_owned: !this.requestExecutionEnabled,
          deadline_at: deadlineAt?.toISOString() ?? null }, created_at: new Date(), processed_at: null,
      }).onConflict(c => c.column('id').doNothing()).execute()
      return id
    })
  }

  /** The same source check is used by foreground, scheduled admission and output. */
  async readKnowledgeSupplementContext(input: { tenantId: string; pendingId: string; allowRunning?: boolean }) {
    return readChatKnowledgeContinuation(this.db, input)
  }

  async registerAssetReadingSources(input: { tenantId: string; pendingId: string; refs: ChatAssetReadingRef[]; delivery: 'vision_discrepancy' | 'unknown' }) {
    await this.db.updateTable('agent_session_pending_event').set({ event_payload:
      sql`event_payload || ${JSON.stringify({ tenant_id: input.tenantId, asset_reading_pending_id: input.pendingId, asset_reading_refs: input.refs, asset_reading_delivery: input.delivery, state: 'blocked_dependency', blocked_reason: 'asset_reading_pending' })}::jsonb` })
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.pendingId)
      .where('event_type', '=', CHAT_KNOWLEDGE_PENDING).where('processed_at', 'is', null).execute()
    // Completion and foreground finish both recheck AFTER registration, so an early completion
    // cannot be lost. Registration never waits for OCR or walks the reading in the foreground.
  }

  /** Existing producer completion notification, not a client/model grant or a new queue. */
  async notifyAssetReadingReady(input: { tenantId: string; assetId: string; assetVersionId: string; jobId: string }): Promise<void> {
    const job = await this.db.selectFrom('asset_processing_jobs').select('id').where('id', '=', input.jobId)
      .where('tenant_id', '=', input.tenantId).where('asset_id', '=', input.assetId)
      .where('asset_version_id', '=', input.assetVersionId).where('job_type', '=', 'ocr').executeTakeFirst()
    if (!job) throw new Error('CHAT_ASSET_READING_JOB_SCOPE_MISMATCH')
    const pending = await this.db.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', input.tenantId).where('event_type', '=', CHAT_KNOWLEDGE_PENDING).where('processed_at', 'is', null)
      .where('event_payload', '@>', JSON.stringify({ asset_reading_refs: [{ asset_id: input.assetId, asset_version_id: input.assetVersionId }] })).execute()
    for (const marker of pending) await this.refreshAssetReadingContinuation({ tenantId: input.tenantId, pendingId: marker.id })
  }

  async refreshAssetReadingContinuation(input: { tenantId: string; pendingId: string }) {
    let current: Awaited<ReturnType<typeof readChatKnowledgeContinuation>>
    try { current = await readChatKnowledgeContinuation(this.db, { ...input, allowRunning: true }) }
    catch { return this.settleKnowledgeSupplement({ ...input, reason: 'asset_reading_source_access_unavailable' }) }
    if (!current) return this.settleKnowledgeSupplement({ ...input, reason: 'origin_superseded_or_unavailable' })
    const refs = chatAssetReadingRefs(current.scope)
    if (!refs.length || current.scope.continuation_run_id || current.scope.output_message_id || current.scope.consumed_in_run_id || current.scope.state === 'ready') return
    let assets: Awaited<ReturnType<typeof readChatAssetReadings>>
    try {
      assets = await readChatAssetReadings(this.db, { tenantId: input.tenantId,
        userId: current.scope.requested_by_user_id, threadId: current.scope.thread_id, refs })
    } catch {
      return this.settleKnowledgeSupplement({ ...input, reason: 'asset_reading_source_unavailable' })
    }
    if (current.scope.asset_reading_delivery !== 'vision_discrepancy') {
      await this.retainKnowledgeContinuation({ ...input, recoveryRefs: [], blockedReason: 'chat_image_capability_unknown' })
      return
    }
    if (!assets.pending) {
      if (!current.finalMessageId) return // Initial MAIN has not committed its authoritative answer yet.
      if (assets.states.some(source => source.state !== 'ready')) return this.settleKnowledgeSupplement({ ...input, reason: 'asset_reading_source_failed' })
      if (!chatAssetReadingDiscrepancies(assets, current.final).length) return this.settleKnowledgeSupplement({ ...input, reason: 'vision_reading_file_only_no_proved_used_value_discrepancy' })
    }
    const updated = await this.db.updateTable('agent_session_pending_event').set({ event_payload:
      sql`event_payload || ${JSON.stringify({ asset_reading_state: assets.pending ? 'pending' : 'terminal', asset_reading_outcomes: assets.states })}::jsonb` })
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.pendingId).where('processed_at', 'is', null)
      .where(sql<boolean>`event_payload ->> 'continuation_run_id' IS NULL AND event_payload ->> 'output_message_id' IS NULL AND event_payload ->> 'consumed_in_run_id' IS NULL`)
      .returning('id').executeTakeFirst()
    if (!updated) return
    if (!assets.pending) {
      await this.retainKnowledgeContinuation({ ...input, recoveryRefs: [], assetsReady: true })
    }
  }

  async retainKnowledgeContinuation(input: { tenantId: string; pendingId: string; recoveryRefs: string[]; blockedReason?: string; assetsReady?: boolean }) {
    const current = await readChatKnowledgeContinuation(this.db, { ...input, allowRunning: true })
    if (!current) return this.settleKnowledgeSupplement({ ...input, reason: 'origin_superseded_or_unavailable' })
    return this.db.transaction().execute(async trx => {
      const session = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleRequireLockedSession(scope, current.marker.session_id))
      const marker = await trx.selectFrom('agent_session_pending_event').selectAll().where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.pendingId).where('processed_at', 'is', null).forUpdate().executeTakeFirst()
      if (!marker) return
      const scope = marker.event_payload as Record<string, any>
      if (scope.continuation_run_id || scope.output_message_id || scope.consumed_in_run_id) return
      const refs = [...new Set([...(Array.isArray(scope.recovery_refs) ? scope.recovery_refs : []), ...input.recoveryRefs])]
      const now = new Date()
      const hasAssets = chatAssetReadingRefs(scope).length > 0
      const sourcePending = hasAssets && scope.asset_reading_state !== 'terminal'
      const blocked = sourcePending || (Boolean(input.blockedReason) && !input.assetsReady)
      const state = blocked ? 'blocked_dependency' : 'ready'
      const blockedReason = sourcePending ? 'asset_reading_pending' : blocked ? input.blockedReason : null
      // Replaying the same ready handoff must not wake MAIN twice. A new denial still wins.
      if (!blocked && scope.state === 'ready' && scope.session_wake_cause &&
          Array.isArray(scope.recovery_refs) && refs.length === scope.recovery_refs.length) return
      const payload = { ...scope, state, recovery_refs: refs, blocked_reason: blockedReason }
      await trx.updateTable('agent_session_pending_event').set({ event_payload: blocked || scope.session_wake_cause ? payload : withSessionWakeCause(payload, {
        causeId: marker.id, tenantId: input.tenantId, sessionId: marker.session_id, sourceRunId: scope.origin_run_id,
        reason: 'chat.knowledge.ready', availableAt: now,
      }) }).where('tenant_id', '=', input.tenantId).where('id', '=', marker.id).execute()
      if (!blocked && !['cancelled', 'paused'].includes(session.status)) {
        const active = session.active_run_id ? await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.getAgentSessionRun(scope, session.active_run_id!)) : null
        // An active MAIN consumes this wake at its next boundary. A finished run has a fresh successor.
        await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleWakeKnowledgeSession(scope, session.id, now, Boolean(!active || active.finished_at)))
      }
    })
  }

  /** CAS settlement: append distinct plain/null-turn message or explicitly drop this pending work. */
  async settleKnowledgeSupplement(input: { tenantId: string; pendingId: string; content?: string | null;
    expectedFinalMessageId?: string; revalidateDisclosure?: () => Promise<boolean>; reason: string }) {
    // This service settles source work only. Visible prose uses canonical chat.message.create.
    return this.db.transaction().execute(async trx => {
      const marker = await trx.selectFrom('agent_session_pending_event').selectAll().where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.pendingId).where('event_type', '=', CHAT_KNOWLEDGE_PENDING).forUpdate().executeTakeFirst()
      if (!marker || marker.processed_at) return 'already_settled' as const
      if (input.content) throw new Error('KNOWLEDGE_SUPPLEMENT_REQUIRES_CANONICAL_MAIN_WRITE')
      const scope = marker.event_payload as Record<string, any>
      const now = new Date()
      await trx.updateTable('agent_session_pending_event').set({ processed_at: now, disposition: 'session_ended',
        event_payload: { ...scope, state: input.reason, outcome: input.reason } })
        .where('tenant_id', '=', input.tenantId).where('id', '=', marker.id).where('processed_at', 'is', null).execute()
      await trx.updateTable('chat_threads').set({ agent_status: 'idle', agent_status_updated_at: now, updated_at: now })
        .where('tenant_id', '=', input.tenantId).where('id', '=', scope.thread_id)
        .where('last_agent_run_id', '=', scope.continuation_run_id ?? scope.origin_run_id).where('agent_status', '=', 'yielding').execute()
      return 'dropped' as const
    })
  }

  async discardKnowledgeSupplements(input: { tenantId: string; turnId?: string; threadId?: string; reason: string }) {
    let query = this.db.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', input.tenantId).where('event_type', '=', 'chat.knowledge.pending').where('processed_at', 'is', null)
    if (input.turnId) query = query.where(sql<boolean>`event_payload ->> 'chat_turn_id' = ${input.turnId}`)
    if (input.threadId) query = query.where(sql<boolean>`event_payload ->> 'thread_id' = ${input.threadId}`)
    if (!input.turnId && !input.threadId) throw new Error('CHAT_KNOWLEDGE_EXACT_SCOPE_REQUIRED')
    for (const row of await query.execute()) await this.settleKnowledgeSupplement({ tenantId: input.tenantId,
      pendingId: row.id, reason: input.reason })
  }

  async cancelThread(input: {
    tenantId: string
    threadId: string
    reason?: string
    activeOnly?: boolean
    preparation?: { turnId: string; count: number }
    /** Stops this one turn of the chat, if it still runs or waits, and no other. */
    turnId?: string
    adminAuditContext?: MutationContext
    /** Runs as soon as the turns are stopped and before their interim answer is written, which takes seconds. */
    afterStop?: (cancelledTurnIds: string[], stoppedTurns: ChatTurnRecord[]) => Promise<void>
  }): Promise<{ cancelledTurnIds: string[] }> {
    // One turn alone keeps what it left behind when it had already finished: nothing is discarded before it is stopped.
    if (!input.preparation && !input.turnId) await this.discardKnowledgeSupplements({ tenantId: input.tenantId, threadId: input.threadId, reason: 'cancelled_by_user' })
    const now = new Date()
    const snapshots: Array<{ turn: ChatTurnRecord; steps?: Awaited<ReturnType<typeof loadStoppedChatSteps>> }> = []
    const result = await this.db.transaction().execute(async (trx) => {
      let turnQuery = trx.selectFrom('chat_turn').selectAll()
        .where('tenant_id', '=', input.tenantId).where('thread_id', '=', input.threadId)
        .where('status', 'in', ['queued', 'dispatching', 'running', 'background'])
      // The preparation watchdog asks below whether a run exists. FOR UPDATE waits for one that is just
      // being inserted (its foreign key holds this turn), so the question sees it.
      turnQuery = input.preparation ? turnQuery.forUpdate() : turnQuery.forNoKeyUpdate()
      if (input.activeOnly) turnQuery = turnQuery.where('active_run_id', 'is not', null)
      if (input.turnId) turnQuery = turnQuery.where('id', '=', input.turnId)
      if (input.preparation) turnQuery = turnQuery.where('id', '=', input.preparation.turnId)
        .where('active_run_id', 'is', null).where('final_message_id', 'is', null)
        .where('cancel_requested_at', 'is', null).where('status', 'in', ['dispatching', 'running'])
      const turns = await turnQuery.execute()
      // A detached or already completed run also ends the preparation phase.
      if (input.preparation && turns.length && await trx.selectFrom('agent_session_run').select('id')
        .where('tenant_id', '=', input.tenantId).where('chat_turn_id', '=', input.preparation.turnId)
        .executeTakeFirst()) return { cancelledTurnIds: [] }
      if (turns.length === 0) return { cancelledTurnIds: [] }
      // Freeze evidence while the turn is locked, then establish the existing run/session stop
      // fence immediately. The original loop cannot perform more work during partial synthesis.
      for (const turn of turns) {
        snapshots.push(turn.active_run_id && !turn.final_message_id
          ? { turn, steps: await loadStoppedChatSteps(trx, input.tenantId, turn.active_run_id) }
          : { turn })
        await this.completeTerminalState(trx, {
          tenantId: input.tenantId, turn, sessionId: turn.agent_session_id, runId: turn.active_run_id,
          decisionState: 'cancelled_by_user', runDecisionState: 'cancelled', sessionStatus: 'cancelled',
          stopReason: input.preparation ? 'preparation_runaway' : 'cancelled_by_user',
          errorJson: { message: input.preparation ? 'Chat preparation exceeded the workload threshold.' : 'Cancelled by user.' },
          processedUserMessageId: turn.user_message_id, threadStatus: 'idle', completedAt: now,
        })
        if (input.preparation) {
          const notice = await insertChatSemanticNotice(trx, {
            threadId: turn.thread_id, turnId: turn.id, sessionId: turn.agent_session_id, runId: null, content: null,
            fields: { semantic_type: 'system_notice', message_key: CHAT_MESSAGE_KEYS.preparationAborted,
              message_params: { count: input.preparation.count }, superseded_by_message_id: null },
          })
          if (!notice) throw new Error('CHAT_PREPARATION_NOTICE_MISSING')
          await trx.updateTable('chat_turn').set({ final_message_id: notice.id })
            .where('tenant_id', '=', input.tenantId).where('id', '=', turn.id).execute()
        } else if (!turn.active_run_id && !turn.final_message_id) {
          // No interim answer can follow. The reader's open stream cannot be relied on for the line, because Stop closes it.
          await this.sayStoppedBeforeRun(trx, turn)
        }
      }

      await trx
        .updateTable('chat_turn')
        .set({
          status: 'cancelled',
          terminal_reason: input.reason ?? 'cancelled_by_user',
          cancel_requested_at: now,
          completed_at: now,
          active_run_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where(
          'id',
          'in',
          turns.map((turn) => turn.id)
        )
        .execute()
      if (input.adminAuditContext) for (const turn of turns) {
        await auditLogService.logMutation(trx, input.adminAuditContext, {
          action: 'update', entityType: 'chat_turn', entityId: turn.id,
          parentEntityType: 'chat_thread', parentEntityId: turn.thread_id,
          revisions: [{ tableName: 'chat_turn', recordPk: turn.id, op: 'U', before: { ...turn },
            after: { ...turn, status: 'cancelled', terminal_reason: input.reason ?? 'cancelled_by_user',
              active_run_id: null, cancel_requested_at: now, completed_at: now, updated_at: now } }],
        })
      }

      return { cancelledTurnIds: turns.map((turn) => turn.id) }
    })
    // Terminal turns cannot begin another marker. This final exact-scope pass closes the
    // race where begin inserted after the initial discard but main completed before Stop locked it.
    if (!input.preparation && (!input.turnId || result.cancelledTurnIds.length)) await this.discardKnowledgeSupplements({
      tenantId: input.tenantId, threadId: input.threadId, turnId: input.turnId, reason: 'cancelled_by_user' })
    // The next message may start its own run while the interim answer is written. Nothing for the whole chat runs after this.
    const failures: unknown[] = []
    await input.afterStop?.(result.cancelledTurnIds, snapshots.map(snapshot => snapshot.turn)).catch(error => { failures.push(error) })
    for (const { turn, steps } of snapshots) {
      const scope = { tenantId: input.tenantId, threadId: input.threadId, userMessageId: turn.user_message_id,
        runId: turn.active_run_id!, userId: turn.requested_by_user_id, cancelledAt: now }
      const reason = input.reason ?? 'cancelled_by_user'
      const [candidate, changes] = steps ? await Promise.all([collectStoppedChatReply(this.db, scope, reason, steps).catch(() => null),
        readStoppedRunChanges(this.db, scope, steps).catch(() => ({}))]) : [null, {}]
      if (!steps) { await this.dispatchChatRetrievalArrival(turn); continue }
      const messageId = await this.db.transaction().execute(async (trx) => {
        const stopped = await trx.selectFrom('chat_turn').selectAll()
          .where('tenant_id', '=', input.tenantId).where('id', '=', turn.id)
          .where('status', '=', 'cancelled').where('cancel_requested_at', '=', now)
          .forNoKeyUpdate().executeTakeFirst()
        if (!stopped || stopped.final_message_id) return
        const reply = candidate?.revalidateDisclosure && !await candidate.revalidateDisclosure(this.db)
          ? candidate.disclosureFailure : candidate
        // What the server knows about the stop stands in its own line. The answer below it holds the model's words only.
        const line = reply?.finished ? undefined : await writeStoppedRunLine(trx, turn, turn.active_run_id!, now, { ...changes, reason, note: reply?.note })
        if (!reply?.content) {
          if (!line) return
          await trx.updateTable('chat_turn').set({ final_message_id: line.id })
            .where('tenant_id', '=', input.tenantId).where('id', '=', turn.id).execute()
          await supersedeBackgroundHandoff({ db: trx, threadId: turn.thread_id, turnId: turn.id,
            runId: turn.active_run_id, supersedingMessageId: line.id })
          return
        }
        // This reply belongs to the immutable stop snapshot, never to a late provider/tool result.
        const message = await trx.insertInto('chat_messages').values({
          id: randomUUID(), thread_id: turn.thread_id, role: 'assistant', content: reply.content,
          reasoning_content: null, used_snippets: jsonbArray(reply.usedSnippets), sources: jsonbArray(reply.sources),
          agent_session_id: turn.agent_session_id, agent_session_run_id: turn.active_run_id,
          chat_turn_id: turn.id, semantic_type: 'plain', message_key: null, message_params: withChatSender(reply.messageParams, { class: 'self' }),
          // Written seconds later, but it tells the state at the stop: it stands right below the line, not under a newer question.
          created_at: new Date(now.getTime() + 1),
        }).returning('id').executeTakeFirstOrThrow()
        const { sourceOmissions } = reply
        const { agent_session_id: sessionId, active_run_id: runId } = turn
        if (sourceOmissions && sessionId && runId) {
          await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
            lifecycleAgentSessions.recordRecoveredChatReplySourceOmissions(scope, { sessionId, runId, messageId: message.id, ...sourceOmissions }))
        }
        await trx.updateTable('chat_turn').set({ final_message_id: message.id })
          .where('tenant_id', '=', input.tenantId).where('id', '=', turn.id).execute()
        await supersedeBackgroundHandoff({ db: trx, threadId: turn.thread_id, turnId: turn.id,
          runId: turn.active_run_id, supersedingMessageId: message.id })
        return message.id
      })
      if (messageId) await this.dispatchChatRetrievalArrival(turn, messageId, true)
      else await this.dispatchChatRetrievalArrival(turn)
    }
    if (failures.length) throw failures[0]
    return result
  }

  private async reserveNextDispatch(params: {
    tenantId: string
    threadId: string
    sessionId: string
  }): Promise<ChatTurnRecord | null> {
    return this.db.transaction().execute(async (trx) => {
      const session = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleLockChatSession(scope, params.sessionId, params.threadId))
      if (!session) {
        const externalSession = await trx.selectFrom('agent_session').select('id')
          .where('tenant_id', '=', params.tenantId).where('id', '=', params.sessionId)
          .where('source_entity_id', '=', params.threadId).where('session_type', '=', 'external')
          .executeTakeFirst()
        if (externalSession) return null
        throw new Error('CHAT_DISPATCH_SESSION_MISSING')
      }
      const activeRunId = session.active_run_id
      if (activeRunId) {
        const run = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.getAgentSessionRunInSession(scope, params.sessionId, activeRunId))
        if (!run) throw new Error('CHAT_DISPATCH_ACTIVE_RUN_MISSING')
        if (!run.finished_at) return null

        // Waiting on a dependency owns the old turn, not the foreground session. Release only
        // the finished session pointer; keep the background turn/run binding for later delivery.
        const ownedTurn = await trx
          .selectFrom('chat_turn')
          .select(['id', 'status', 'terminal_reason'])
          .where('tenant_id', '=', params.tenantId)
          .where('thread_id', '=', params.threadId)
          .where('agent_session_id', '=', params.sessionId)
          .where('active_run_id', '=', activeRunId)
          .where('status', 'in', ['dispatching', 'running', 'background'])
          .executeTakeFirst()
        // A finished run is not yet released while its turn awaits terminal finalization.
        if (ownedTurn && ownedTurn.status !== 'background') return null
        const waitingForDependency = ownedTurn?.terminal_reason === 'waiting_for_background_dependency'
        if (ownedTurn && !waitingForDependency) return null
        // A worker swap can leave the session status behind after an unowned run finishes.
        const endedSession = ['failed', 'escalated', 'yielding'].includes(session.status)
        const now = new Date()
        const released = await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
          lifecycleAgentSessions.lifecycleReleaseFinishedSession(scope, params.sessionId, activeRunId, {
            ...(endedSession || waitingForDependency ? terminalChatSessionResetPatch(now) : {}),
            active_run_id: null,
            lock_status: 'idle',
            lock_acquired_at: null,
            lock_expires_at: null,
            updated_at: now,
          }))
        if (!released) throw new Error('CHAT_DISPATCH_SESSION_RELEASE_FAILED')
        console.info('[Chat stale active run cleared]', {
          tenant_id: params.tenantId,
          session_id: params.sessionId,
          run_id: activeRunId,
          finished_at: run.finished_at,
        })
      }

      // The session mutex also fences reservations before a worker claims its run. Two ingress
      // or completion calls must not enqueue different turns while active_run_id is still null.
      const reservedOwner = await trx
        .selectFrom('chat_turn')
        .select(['id', 'status', 'queue_job_id', 'active_run_id', 'updated_at'])
        .where('tenant_id', '=', params.tenantId)
        .where('thread_id', '=', params.threadId)
        .where('agent_session_id', '=', params.sessionId)
        .where('status', 'in', ['dispatching', 'running'])
        .executeTakeFirst()
      if (reservedOwner && !reservedOwner.active_run_id && reservedOwner.status === 'dispatching') {
        const wakeTurn = await trx.selectFrom('chat_turn').selectAll()
          .where('tenant_id', '=', params.tenantId).where('thread_id', '=', params.threadId)
          .where('agent_session_id', '=', params.sessionId).where('id', '=', reservedOwner.id)
          .where('status', '=', 'dispatching').where('active_run_id', 'is', null)
          .where(sql<boolean>`EXISTS (SELECT 1 FROM agent_session_pending_event wake
            WHERE wake.tenant_id=chat_turn.tenant_id AND wake.session_id=chat_turn.agent_session_id
              AND wake.event_type='proactive.wakeup' AND wake.processed_at IS NULL
              AND wake.event_payload->>'chat_turn_id'=chat_turn.id::text)`)
          .forNoKeyUpdate().skipLocked().executeTakeFirst()
        if (wakeTurn && await verifiedProactiveWake(trx, params.tenantId, params.threadId,
          wakeTurn.user_message_id, wakeTurn.requested_by_user_id)) return wakeTurn
      }
      if (isHotChat && reservedOwner?.status === 'dispatching' && !reservedOwner.active_run_id &&
          reservedOwner.queue_job_id && !await withLifecycleRepositoryScope(trx, params.tenantId, scope =>
            lifecycleAgentSessions.lifecycleFindUnfinishedTurnRun(scope, params.sessionId, reservedOwner.id))) {
        // Queue loss before claim. A concurrent claimant takes the turn lock first.
        return await trx.selectFrom('chat_turn').selectAll()
          .where('tenant_id', '=', params.tenantId).where('id', '=', reservedOwner.id)
          .where('status', '=', 'dispatching').where('active_run_id', 'is', null)
          .where('queue_job_id', '=', reservedOwner.queue_job_id).where('cancel_requested_at', 'is', null)
          .where('final_message_id', 'is', null).forUpdate().skipLocked().executeTakeFirst() ?? null
      }
      if (reservedOwner) {
        const cutoff = new Date(Date.now() - 60_000)
        if (reservedOwner.status !== 'dispatching' || reservedOwner.queue_job_id ||
          reservedOwner.active_run_id || reservedOwner.updated_at >= cutoff) return null
        // Claim takes the turn lock before the session lock. Do not wait on that claimant while
        // holding the session mutex: a locked row or a newly inserted run still owns the turn.
        const orphan = await trx.selectFrom('chat_turn').select('id')
          .where('tenant_id', '=', params.tenantId).where('id', '=', reservedOwner.id)
          .where(excludeExternalAgentSession('chat_turn'))
          .where('status', '=', 'dispatching').where('queue_job_id', 'is', null)
          .where('active_run_id', 'is', null).where('updated_at', '<', cutoff)
          .forUpdate().skipLocked().executeTakeFirst()
        if (!orphan) return null
        const liveRun = await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleFindUnfinishedTurnRun(scope, params.sessionId, reservedOwner.id))
        if (liveRun) return null
        await trx.updateTable('chat_turn').set({ status: 'queued', updated_at: new Date() })
          .where('tenant_id', '=', params.tenantId).where('id', '=', reservedOwner.id)
          .where('status', '=', 'dispatching').where('queue_job_id', 'is', null)
          .where('active_run_id', 'is', null).execute()
      }

      const turn = await trx
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', params.tenantId)
        .where('thread_id', '=', params.threadId)
        .where('status', '=', 'queued')
        .where(excludeExternalAgentSession('chat_turn'))
        .where((eb) =>
          eb.or([eb('agent_session_id', 'is', null), eb('agent_session_id', '=', params.sessionId)])
        )
        // Keep ordinary FIFO and finish the active turn before reserving another one.
        .orderBy(plannerQuestionTurnSource('chat_turn'), 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst()
      if (!turn) return null

      if (turn.terminal_reason === 'background_dependency_ready') {
        // A deferred old-turn continuation may follow a completed foreground successor.
        // Restore its run-entry state under the same session mutex, without borrowing that run.
        await withLifecycleRepositoryScope(trx, params.tenantId, scope => lifecycleAgentSessions.lifecycleWakeIdleBackgroundSession(scope, params.sessionId))
      }

      const reservedTurn = await trx
        .updateTable('chat_turn')
        .set({
          agent_session_id: params.sessionId,
          status: 'dispatching',
          updated_at: new Date(),
        })
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', turn.id)
        .where('status', '=', 'queued')
        .returningAll()
        .executeTakeFirst()
      return reservedTurn ?? null
    })
  }

  private async markQueueJob(tenantId: string, turnId: string, queueJobId: string): Promise<void> {
    await this.db
      .updateTable('chat_turn')
      .set({ queue_job_id: queueJobId, updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', turnId)
      .where('status', '=', 'dispatching')
      .execute()
  }

  private async failDispatchReservation(tenantId: string, turn: ChatTurnRecord): Promise<void> {
    const now = new Date()
    await this.db.transaction().execute(async (trx) => {
      const failed = await trx
        .updateTable('chat_turn')
        .set({
          status: 'failed',
          terminal_reason: 'worker_failed',
          queue_job_id: null,
          completed_at: now,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', turn.id)
        .where('status', '=', 'dispatching')
        .returning('id')
        .executeTakeFirst()
      if (!failed) return

      await trx
        .updateTable('agent_session_pending_event')
        .set({ processed_at: now, disposition: 'session_ended' })
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', turn.agent_session_id!)
        .where('event_type', '=', 'chat.message.created')
        .where('processed_at', 'is', null)
        .where((eb) => eb('event_payload', '@>', JSON.stringify({ chat_turn_id: turn.id })))
        .execute()

      await trx
        .updateTable('chat_threads')
        .set({
          agent_status: 'escalated',
          agent_status_updated_at: now,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', turn.thread_id)
        .execute()
    })
  }

  private async findRecoverableTurn(
    tenantId: string,
    threadId: string,
    runId: string | null
  ): Promise<ChatTurnRecord | null> {
    let query = this.db
      .selectFrom('chat_turn')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('thread_id', '=', threadId)
      .where(excludeExternalAgentSession('chat_turn'))
      .where('status', 'in', ['dispatching', 'running', 'background'])

    if (runId) {
      query = query.where('active_run_id', '=', runId)
    }

    const row = await query.orderBy('updated_at', 'desc').executeTakeFirst()
    return row ?? null
  }

  private async completeTerminalState(
    trx: DbExecutor,
    input: {
      tenantId: string
      turn: ChatTurnRecord
      sessionId: string | null
      runId: string | null
      decisionState: string
      runDecisionState?: string
      sessionStatus?: string
      stopReason: string
      errorJson: Record<string, unknown> | null
      processedUserMessageId: string
      threadStatus: 'idle'
      completedAt: Date
      /** Leave the run open until the caller has settled its current durable step. */
      deferRunFinishedAt?: boolean
      /** Durable aggregate truth for terminalization. */
      runCounters?: TerminalRunCounters | null
      /** Refresh the session's current-run checkpoint, not its all-runs usage total. */
      syncSessionRunCounters?: boolean
      /** Recovery may not overtake the provider's own outstanding deadline. */
      respectProviderDeadline?: boolean
      stallFence?: lifecycleAgentSessions.ChatRunStallFence
    }
  ): Promise<void> {
    // Session-first is the canonical wake lock order. Cause producers and boundary consumers take
    // the same row before touching a run or pending event, so terminal chat finalization cannot
    // invert those locks while preserving a marker that arrived during this turn.
    const lockedSession = input.sessionId
      ? await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lockAgentSession(scope, input.sessionId!))
      : null
    const targetSessionStatus =
      input.sessionStatus ?? (input.decisionState === 'done_candidate' ? 'completed' : 'failed')
    const proactive = await readProactiveBinding(trx, input.tenantId, input.turn.thread_id)
    const proactiveWake = proactive ? await verifiedProactiveWake(trx, input.tenantId,
      input.turn.thread_id, input.turn.user_message_id, input.turn.requested_by_user_id) : null
    if (input.runId) {
      const terminalized = await withLifecycleRepositoryScope(trx, input.tenantId, scope =>
        lifecycleAgentSessions.lifecycleTerminalizeRun(scope, { ...input, runId: input.runId! }))
      if ((input.stallFence || input.respectProviderDeadline) && Number(terminalized.numUpdatedRows) === 0) {
        throw new Error(input.stallFence ? 'CHAT_STALLED_RUN_FENCE_LOST' : 'CHAT_PROVIDER_ATTEMPT_IN_FLIGHT')
      }
    }
    // A run may already have failed before a recovery reply marks the chat turn completed.
    // Read the durable run after terminalization so the wake reflects that actual outcome.
    const wakeRun = proactive && input.runId ? await trx.selectFrom('agent_session_run')
      .select(['decision_state_after', 'stop_reason', 'error_json'])
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).executeTakeFirst() : null
    const runFailed = wakeRun?.stop_reason === 'failed' || wakeRun?.decision_state_after === 'blocked'
    const runError = wakeRun?.error_json as Record<string, unknown> | null | undefined
    const wakeFailureCode = runFailed
      ? (typeof runError?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(runError.code) ? runError.code : wakeRun?.stop_reason)
      : input.turn.terminal_reason ?? input.stopReason
    const turnOutcome = proactiveTurnOutcome(isTerminal(input.turn.status) ? input.turn.status : targetSessionStatus)
    const wakeOutcome = runFailed ? 'failed' : wakeRun?.decision_state_after === 'cancelled' ? 'cancelled' : turnOutcome
    const success = input.decisionState === 'done_candidate'
    const wakeDiagnostic = proactive && wakeOutcome === 'failed'
      ? proactiveFailureDetails(runError, input.errorJson, Boolean(wakeRun)) : {}
    if (proactive) await trx.updateTable('agent_session_pending_event')
      .set({ processed_at: input.completedAt, disposition: 'consumed',
        event_payload: sql`event_payload || ${JSON.stringify(wakeDiagnostic)}::jsonb || jsonb_build_object('outcome', ${wakeOutcome}::text, 'failure_code', ${wakeFailureCode}::text, 'completed_at', ${input.completedAt.toISOString()}::text, 'completed_run_id', ${input.runId}::text)` })
      .where('tenant_id', '=', input.tenantId).where('session_id', '=', proactive.settings.session_id)
      .where('event_type', '=', 'proactive.wakeup')
      .where(sql<boolean>`event_payload->>'chat_turn_id' = ${input.turn.id}`).execute()
    // A successful B wake supersedes earlier wake-failure bell entries: state change only, never delete.
    if (proactive && wakeOutcome === 'completed') {
      const wakeStart = proactiveWake?.event.created_at ?? input.completedAt
      await sql`UPDATE user_notification SET resolved_at=${input.completedAt}::timestamptz, updated_at=now(),
        metadata=metadata || jsonb_build_object('resolved_reason','auto_resolved_by_successful_wake','resolved_by_run_id',${input.runId}::text)
        WHERE tenant_id=${input.tenantId}::uuid AND user_id=${proactive.userId}::uuid
          AND entity_type='proactive_wake_failure' AND resolved_at IS NULL
          AND created_at < ${wakeStart}::timestamptz`.execute(trx)
    }
    const proactiveNextWake = proactive ? proactiveTerminalClock({ enabled: proactive.settings.enabled,
      current: lockedSession?.next_recheck_at ?? null, outcome: turnOutcome, completedAt: input.completedAt,
      slot: proactiveWake?.event.event_payload }) : null
    const pendingWake = lockedSession
      ? await loadOldestPendingSessionWakeCause({
          db: trx,
          tenantId: input.tenantId,
          sessionId: lockedSession.id,
        })
      : null

    let sessionUpdated = false
    if (input.sessionId) {
      const sessionPatch = retainPendingSessionWakeCauseInStatePatch(
        {
          status: proactiveNextWake && !success ? 'yielding' : targetSessionStatus,
          decision_state: input.decisionState,
          awaiting_input: false,
          lock_status: 'idle' as const,
          active_run_id: null,
          lock_acquired_at: null,
          lock_expires_at: null,
          next_recheck_at: proactiveNextWake,
          last_forced_yield_reason:
            input.decisionState === 'done_candidate' ? null : input.stopReason,
          // These legacy cumulative fields mirror the current run's usage checkpoint. Full
          // session totals come from the provider-attempt ledger in AgentSessionService.getUsageTree.
          // The existing current-run CAS below prevents an old run overwriting its successor.
          ...(input.syncSessionRunCounters && typeof input.runCounters?.promptTokens === 'number'
            ? { cumulative_prompt_tokens: input.runCounters.promptTokens }
            : {}),
          ...(input.syncSessionRunCounters && typeof input.runCounters?.completionTokens === 'number'
            ? { cumulative_completion_tokens: input.runCounters.completionTokens }
            : {}),
          updated_at: input.completedAt,
        },
        {
          targetStatus: targetSessionStatus,
          currentNextRecheckAt: lockedSession?.next_recheck_at ?? null,
          requestedNextRecheckAt: proactiveNextWake,
          pendingWakeAt: pendingWake?.availableAt ?? null,
        }
      )

      if (input.runId) {
        sessionUpdated = await updateAgentSessionForCurrentRun({
          db: trx,
          tenantId: input.tenantId,
          sessionId: input.sessionId,
          runId: input.runId,
          patch: sessionPatch,
        })
      } else {
        const updated = await withLifecycleRepositoryScope(trx, input.tenantId, scope => lifecycleAgentSessions.lifecycleSetIdleSessionState(scope, input.sessionId!, sessionPatch))
        sessionUpdated = Boolean(updated)
      }

      if (sessionUpdated) {
        await trx
          .updateTable('agent_session_pending_event')
          .set({ processed_at: input.completedAt, disposition: 'consumed' })
          .where('tenant_id', '=', input.tenantId)
          .where('session_id', '=', input.sessionId)
          .where('event_type', 'in', ['chat.message.created', 'toolbroker.background.ready'])
          .where('processed_at', 'is', null)
          .where(
            sql<boolean>`COALESCE(event_payload -> ${sql.lit(
              SESSION_WAKE_CAUSE_PAYLOAD_KEY
            )} ->> 'schema', '') <> ${SESSION_WAKE_CAUSE_SCHEMA}`
          )
          .where((eb) => eb('event_payload', '@>', JSON.stringify({ chat_turn_id: input.turn.id })))
          .execute()
      }
    }

    const threadPatch = {
      agent_status: input.threadStatus,
      agent_status_updated_at: input.completedAt,
      last_agent_session_id: input.sessionId,
      last_agent_run_id: input.runId,
      ...(proactiveWake ? {} : { last_processed_user_message_id: input.processedUserMessageId }),
      updated_at: input.completedAt,
    }
    if (input.runId) {
      await updateChatThreadForCurrentRun({
        db: trx,
        tenantId: input.tenantId,
        threadId: input.turn.thread_id,
        runId: input.runId,
        patch: threadPatch,
      })
    } else {
      await trx
        .updateTable('chat_threads')
        .set(threadPatch)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.turn.thread_id)
        .where('last_agent_run_id', 'is', null)
        .execute()
    }
  }
}

const chatTurnDatabase = getDatabase()
const chatTurnAtomicUnitSourceRegistration =
  createChatAtomicUnitSourceRegistrationService(chatTurnDatabase)
const chatTurnAtomicUnitMaterializationTrigger = createChatAtomicUnitMaterializationTrigger(
  chatTurnDatabase,
  chatTurnAtomicUnitSourceRegistration
)
export const chatTurnLifecycleService = new ChatTurnLifecycleService(
  chatTurnDatabase,
  // The live chat singleton has no shadow hook. Legacy shadow wiring remains
  // available to explicit historical fixtures and tests only.
  null,
  chatTurnAtomicUnitSourceRegistration,
  chatTurnAtomicUnitMaterializationTrigger
)

export const chatTurnLifecycleInternals = {
  isTerminal,
  isTurnQueueable,
  hasConflictingActiveOwner,
  isInvalidJsonInputError,
  isUuid,
  backgroundDependencyModelPayload,
  assistantReplyMessageParams,
  retainPendingWakeInTerminalSessionPatch: retainPendingSessionWakeCauseInStatePatch,
}
