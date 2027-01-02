// Commit the canonical assistant action with its write-ahead step, original user message and lease.
import { randomUUID } from 'node:crypto'
import { detectCurrentMessageLanguage } from '../promptContext'
import type { ChatSourceOmission } from '../../../coreengine/types'
import type { MailCoverage } from '../runtime/mailCoverage'
import { chatReadNotes, unlinkedChatSourceNames } from '../../../services/chat/chatSemanticMessages'
import { readChatMailboxes } from '../../../services/chat/chatMailboxList'
import type { MailboxReadStatus } from '../../../services/read-adapters/ReadAdapter'
import { isTestMarker } from '../../../services/lagebild/semantics'
import { isTestThreadTitle } from '../../../services/retrieval/ChatReadGatewayService'
import { attachAutoSourcesToChatPayload, loadPriorChatCitations } from '../runtime/chatSourceAttachment'
import { createCanonicalAgentToolReferenceStore } from '../runtime/loopPromptCompaction'
import { beginStepRecord, hasExactAuthoritySettledStep, settleStepRecord } from '../runtime/stepRecovery'
import { enrichChatMessageCreatePayload } from '../runtime/tool-execution/payloadEnrichment'
import { chatMessageCreateExecutionSchema, replyFocusInputSchema } from '../tools/schemas'
import { executeCanonicalAgentTool } from '../tools/executor'
import { resolveCanonicalChatReplySources } from '../tools/executor/chatTools'
import type { CanonicalAgentExecutorInput, CanonicalAgentExecutorRuntime } from '../tools/executor/shared'
import { bindKnowledgeCitations, focusSourcesFromReceipts, 
  type CitationSelections } from './knowledgeCitations'
import { numberPerAnswer } from './answerNumbers'
import { ownChat, withoutRemovedRecords } from './removedRecords'
import type { ChatOwner } from './admission'
import { AnswerRefused } from './replacedEntries'
import { storedLinks } from './storedLinks'
import type { ChatSdkReadEvidence } from '../sdk/sdkHost'
import { recordLogolyticsValidationFailure, recordLogolyticsValidationSuccess } from '../../../observability/logolytics'

export interface AnswerOptions {
  /** Shown thinking of this run. It goes to the reply row only, never into a step, receipt or tool payload. */
  thinking?: string | null
  sources?: unknown[]
  citationSelections?: CitationSelections
  details?: string
  referenceStore?: CanonicalAgentExecutorInput['referenceStore']
  usage?: CanonicalAgentExecutorRuntime['providerTurnUsage']
  answerBy?: CanonicalAgentExecutorRuntime['answeredBy']
  stepIndex?: number
  beforeCommit?: () => Promise<void>
  toolCallId?: string
  responseChoices?: unknown[]
  language?: string
  focus?: unknown
  onboardingWebsiteDeclined?: boolean
  /** The options of a choice that cannot be shown as buttons, empty when none is readable. */
  missingChoices?: string[]
  requestText?: string
  mailboxStatuses?: readonly MailboxReadStatus[]
  /** Numbers that earlier answers stored for this very chat. */
  ownNumbers?: readonly number[]
  mailCoverage?: readonly MailCoverage[]
  /** Everything the answer may rest on. Stored with the text, so a recovery repeats the same check. */
  evidence?: ChatSdkReadEvidence
  /** The saves that wait for this answer. They run after its commit, before the run ends. */
  settleChatMemory?: CanonicalAgentExecutorRuntime['settleChatMemory']
  /** Ids of the calls submitted beside the answer. A recovery corrects any claim about one that did not succeed. */
  beside?: string[]
}

/** Store the finished answer in its write-ahead step before any check runs. Nothing is visible yet.
 * An error or a restart after this point is completed from the step, without another model call. */
export async function saveAnswer(owner: ChatOwner, content: string, options: AnswerOptions) {
  const { db, sessionId, runId, tenantId, userId, threadId, turnId, userMessageId } = owner
  const toolKey = 'chat_message_create'
  const toolCallId = options.toolCallId || randomUUID()
  const stepIndex = options.stepIndex ?? 1
  const inputJson = {
    content, ...(options.sources?.length ? { sources: options.sources } : {}),
    ...(options.details ? { details: options.details } : {}),
    ...(options.responseChoices ? { response_choices: options.responseChoices } : {}),
    ...(options.language ? { response_language: options.language } : {}),
    ...(options.onboardingWebsiteDeclined ? { onboarding_website_declined: true } : {}),
    ...(options.missingChoices ? { missing_choices: options.missingChoices } : {}),
    ...(options.focus ? { focus: options.focus } : {}),
  }
  const referenceStore = options.referenceStore ?? createCanonicalAgentToolReferenceStore()
  const language = () => options.language ?? detectCurrentMessageLanguage(content)
  const unlinked: ChatSourceOmission[] = []
  const stored = (text: string) => storedLinks(text, referenceStore, { tenantId, actorId: userId, sessionId, runId, turnId }, unlinked)
  // The submitted input is kept as it came. Only the stored answer carries working links, and no longer cites what this turn
  // deleted or the chat it stands in.
  const answer = withoutRemovedRecords({ content: stored(content), details: options.details && stored(options.details), sources: options.sources },
    referenceStore.removedRecords, options.citationSelections,
    ownChat(referenceStore, { tenantId, userId, runtime: { runId } }, threadId, options.ownNumbers))
  let payload = enrichChatMessageCreatePayload({
    payload: { ...inputJson, content: answer.content, ...(answer.sources?.length ? { sources: answer.sources } : {}), ...(options.details ? { details: answer.details } : {}) },
    hiddenFields: { thread_id: threadId }, pendingUserMessageIds: [userMessageId],
    chatTurnId: turnId, agentSessionId: sessionId, agentSessionRunId: runId,
  })
  if (unlinked.length) payload = { ...payload, source_omissions: unlinked,
    source_omission_names: unlinkedChatSourceNames(language(), { omissions: unlinked }) }
  if (answer.sources?.length) {
    const scope = { tenantId, userId, sessionId, threadId, turnId, runId }
    const proposed = bindKnowledgeCitations(answer.sources, referenceStore.currentTurnWorkspaceSources, options.citationSelections)
    const { sources } = resolveCanonicalChatReplySources({
      tenantId, userId, agentId: owner.input.agentId, toolName: toolKey, payload, referenceStore,
      runtime: { sessionId, runId, chatThreadId: threadId, chatTurnId: turnId },
    }, proposed, true)
    payload = { ...payload, sources }
    // A reference names a receipt. It cannot grant access or supply source metadata.
    const prior = await loadPriorChatCitations(db, payload, referenceStore, scope, owner.run.started_at)
      .catch(() => undefined)
    const refs = new Set(sources.flatMap(source => {
      if (!source || typeof source !== 'object' || !('ref' in source) || typeof source.ref !== 'string') return []
      return [source.ref]
    }))
    const requestsTestEvidence = [...referenceStore.currentTurnWorkspaceSources, ...(prior?.sources ?? [])]
      .some(source => source.entity_type === 'task' && isTestMarker(source.title) &&
        source.evidence_ids?.some(ref => refs.has(ref)))
    const thread = requestsTestEvidence ? await db.selectFrom('chat_threads').select('title')
      .where('id', '=', threadId).where('tenant_id', '=', tenantId).where('owner_user_id', '=', userId)
      .where('visibility', '=', 'private').executeTakeFirst() : null
    payload = attachAutoSourcesToChatPayload(payload, referenceStore, options.language,
      isTestThreadTitle(thread?.title ?? null), scope, prior)
    if (Array.isArray(payload.sources)) {
      payload = { ...payload, ...numberPerAnswer({ content: payload.content as string,
        ...(typeof payload.details === 'string' ? { details: payload.details } : {}), sources: payload.sources as unknown[] },
      options.citationSelections) }
    }
  }
  try {
    if (payload.focus !== undefined) {
      // Validate legacy aliases before replacing the compatibility metadata.
      const focus = replyFocusInputSchema.parse(payload.focus)
      payload = { ...payload, focus: { ...focus, sources: focusSourcesFromReceipts(payload.sources) } }
    }
    chatMessageCreateExecutionSchema.parse(payload)
    recordLogolyticsValidationSuccess()
  } catch (error) {
    // Record only the safe Zod code/path.
    recordLogolyticsValidationFailure(error)
    // A text of the wrong shape can be written again. Anything else is ours.
    if (!(error instanceof Error && error.name === 'ZodError')) throw error
    throw new AnswerRefused(error.message)
  }
  const identity = {
    db, sessionId, runId, tenantId, toolCallId, toolKey, stepIndex, inputJson,
    normalizedInputJson: payload, runLeaseOwner: owner.leaseOwner, runLeaseGeneration: owner.leaseGeneration,
  }
  // Beside the text, never in it. Recovery and normal delivery read the same stored notice.
  const boxes = options.mailboxStatuses?.some(status => status.inactive || status.sync_unavailable)
    // Without the list the notice still gives the counts.
    ? await readChatMailboxes(db, { tenantId, userId, threadId }).catch(() => []) : []
  const statusNotice = options.mailboxStatuses?.length || options.mailCoverage?.length ? chatReadNotes(
    { statuses: options.mailboxStatuses, coverage: options.mailCoverage, boxes, content: answer.content }, language()) : undefined
  const startedAt = new Date()
  const stepId = await beginStepRecord({ ...identity, checkpointJson: { chat_final_draft: {
    schema: 'sara.chat-final-draft.v1', quality: 'pending', source_status_notice: statusNotice ?? '',
    ...(options.evidence ? { read_evidence: options.evidence } : {}),
    ...(options.beside?.length ? { beside: options.beside } : {}),
  } } }, { startedAt })
  /** Close the unsent step. Its text stays stored, the recovery decides about it. */
  async function close(code: string) {
    await settleStepRecord({ ...identity, stepId, resultStatus: 'error', resultJson: {}, actionLogId: null,
      latencyMs: Date.now() - startedAt.getTime(), errorJson: { code } })
  }
  return { stepId, startedAt, identity, payload, referenceStore, statusNotice, close }
}

export type SavedAnswer = Awaited<ReturnType<typeof saveAnswer>>

export async function commitAnswer(
  owner: ChatOwner, assertActive: () => Promise<void>, content: string, options: AnswerOptions,
  saved?: SavedAnswer,
) {
  const { stepId, startedAt, identity, payload, referenceStore, statusNotice, close } =
    saved ?? await saveAnswer(owner, content, options)
  const { db, sessionId, runId, tenantId, toolCallId, toolKey } = identity
  const { userId, threadId, turnId, userMessageId } = owner
  try {
    await options.beforeCommit?.()
    await assertActive()
  } catch (error) {
    // Revocation during the final proof check must not strand a write-ahead step.
    const code = error instanceof Error ? /^[A-Z][A-Z0-9_]+/.exec(error.message)?.[0] : undefined
    await close(code ?? 'CHAT_ANSWER_UNCHECKED').catch(() => undefined)
    throw error
  }
  const command: CanonicalAgentExecutorInput = {
    tenantId, agentId: owner.input.agentId, userId, toolName: toolKey, payload, referenceStore,
    runtime: {
      sessionId, runId, stepId, toolCallId, chatThreadId: threadId, chatTurnId: turnId,
      sourceMessageId: userMessageId, readSurface: 'chat', expectedSessionVersion: owner.sessionVersion,
      runLeaseOwner: owner.leaseOwner, runLeaseGeneration: owner.leaseGeneration,
      deadlineAt: owner.input.runtimeDeadlineAt, activeHatId: 'hatId' in owner.input && typeof owner.input.hatId === 'string' ? owner.input.hatId : null,
      providerTurnUsage: options.usage, answeredBy: options.answerBy, replyThinking: options.thinking,
      throwIfStopped: assertActive, chatReplyRequestText: options.requestText,
      settleChatMemory: options.settleChatMemory,
      ...(statusNotice === undefined ? {} : { chatReplySourceStatusNotice: statusNotice }),
    },
  }
  // The writer performs the final presentation and source checks. The SSE
  // route projects its committed message, including any coverage notices.
  let raw: string | undefined
  let code = 'CHAT_ANSWER_UNCOMMITTED'
  let actionLogId: string | null = null
  let refusal: string | undefined
  try {
    raw = await executeCanonicalAgentTool(command, db)
    const result = JSON.parse(raw)
    if (result?.status === 'success' && result.runtime_wait?.stepId === stepId &&
        result.runtime_wait.stepSettled === true && result.message?.id && result.action_log_id) {
      return { actionLogId: result.action_log_id as string, text: result.message.content as string }
    }
    if (typeof result?.error_code === 'string') code = result.error_code
    // Nothing was written and another text can pass.
    if (result?.planner_retryable === true && typeof result.message === 'string') refusal = result.message
    if (typeof result?.action_log_id === 'string') actionLogId = result.action_log_id
    throw Object.assign(new Error('The chat writer did not acknowledge the exact reply step.'), { code })
  } catch (error) {
    // Transport failure can occur after commit. Never replay the action or
    // overwrite a success. The error settlement itself is fenced against races.
    if (await hasExactAuthoritySettledStep({ db, tenantId, runId, stepId, toolCallId, toolResult: raw ?? '' })) {
      return { actionLogId: null, text: null }
    }
    await settleStepRecord({
      ...identity, stepId, resultStatus: 'error', resultJson: raw ? { tool_result: raw } : {},
      actionLogId, latencyMs: Date.now() - startedAt.getTime(), errorJson: { code },
    })
    if (refusal) throw new AnswerRefused(refusal)
    throw error
  }
}
