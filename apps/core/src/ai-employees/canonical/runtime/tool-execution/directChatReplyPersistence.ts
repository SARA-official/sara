import type { ChatSourceOmission } from '../../../../coreengine/types'
import type { PreparedCanonicalAgentOperation } from './canonicalToolDispatch'
import * as crypto from 'crypto'

import { getDatabase } from '../../../../config/database'
import { describeChatToolActivity } from '../../../../services/ChatRuntimeToolDisplay'
import { unlinkedChatSourceNames, recordChatSourceOmission, rememberEarlyChatSourceOmissions } from '../../../../services/chat/chatSemanticMessages'
import { resolveModelChatLinks, type ModelReferenceScope, type ModelReferenceState } from '../../../../toolbroker/ModelReferenceBroker'
import type { CanonicalAgentVerifiedFactInput } from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { detectCurrentMessageLanguage } from '../../promptContext'
import { stripLeadingLegacySaraReplyHeader, stripTrailingHistoricalMetadataLine } from '../chatWireCuts'
import { emitChatWorkingStateEvent, recordTaskMutationRepair } from '../loopLifecycle'
import {
  isToolResultError,
  parseToolResultError,
  validateSelectedToolsBeforeVisibleReply,
} from '../loopToolSupport'
import {
  beginStepRecord,
  extractCoreEngineActionLogId,
  hasExactAuthoritySettledStep,
  settleStepRecord,
} from '../stepRecovery'
import { enforceRegisteredCanonicalAgentToolResultBudget, splitChatSourceOmissions } from '../toolResultBudget'
import { evidenceRef } from '../verifiedFacts'
import type { AgentLoopRunResult, AgentLoopSourceType } from '../../../types'
import { markStepTiming, timeStepAwait } from '../stepTimings'

/**
 * Persisting the model's direct-text chat reply: the "rescue" path that writes
 * `chat_message_create` on the model's behalf when the model answered with plain text instead of
 * calling the tool itself.
 *
 * ## Why this is here and not next to `completeChatRunAfterVisibleReply` (L1, plan item 4.4)
 *
 * `sources/chat/replyFinalization.ts` said it plainly at extraction time: this closure is "not a
 * finalization closure -- it is a second, hand-maintained copy of the tool-execution pipeline
 * (write-ahead, dispatch, settle, tool events, working-state events) that happens to end in a
 * call to [reply finalization]. Its home is the unified `runtime/tool-execution/` seam L3
 * opened." L3 (`tool-execution/payloadEnrichment.ts`) already unified the payload-preparation
 * half of that pipeline for the single-call, batch and this direct-text path; item 4.3 closed the
 * last surviving payload-preparation copy (
 * `toolCallPipelineDuplication.characterization.test.ts`). This module is the direct-text path's
 * other half -- write-ahead, dispatch, settlement, tool events -- moved beside payload
 * preparation instead of into the chat module, so a future editor retiring the duplication finds
 * both halves in one folder instead of two.
 *
 * ## What this module is not
 *
 * It is not a redesign of the duplication between this path and the single/batch tool-call paths
 * still in `loop.ts` -- unifying those remains open (plan doc §3.5, disposition `UNIFY`) and out
 * of scope here. This is a behaviour-preserving relocation: every dependency the original closure
 * captured from `executeCanonicalAgentLoop`'s scope is now an explicit parameter instead of a
 * closure capture, and the call sequence, event payloads and mutated state fields are unchanged.
 *
 * ## The `refused` outcome's diagnostic
 *
 * The original closure reported one specific refusal reason (an already-sent reply this wakeup)
 * through a `let` the caller reset before the call and read after it, alongside a bare `refused`
 * sentinel for every other refusal reason. That mutable side-channel cannot cross a module
 * boundary, so it is now the `diagnostic` field on the `refused` outcome instead -- `null` for
 * the reasons the caller already treated as non-diagnostic (not a chat turn, empty content, the
 * still-dead `validateSelectedToolsBeforeVisibleReply` stub), and the same message string as
 * before for a duplicate reply. The information carried across the call is identical; only the
 * mechanism changed from a shared mutable variable to a return value.
 */

type Db = ReturnType<typeof getDatabase>

/** Mirrors `ChatTurnUsage` in `sources/chat/replyFinalization.ts`, declared here rather than
 * imported so the dependency between the two extracted modules runs one way only (through
 * `loop.ts`, which wires both). */
export interface ChatTurnUsage {
  prompt_tokens?: number
  completion_tokens?: number
}

/**
 * The slice of the loop's mutable state this module reads and mutates. Declared here rather than
 * importing `LoopState` from `loop.ts` for the same reason `ChatReplyFinalizationState` is: the
 * dependency must run one way, and the contract should state what this closure actually touches
 * instead of the whole loop state.
 */
export interface DirectChatReplyPersistenceState {
  session: { id: string; consecutive_failures: number }
  run: { id: string; lease_owner: string; lease_generation: number }
  toolCallsExecuted: number
  chatMessagesCreated: number
  attemptedToolNames: string[]
  consecutiveNoopTurns: number
  successfulToolCallsExecuted: number
  successfulToolNames: string[]
  verifiedFactsBundle: CanonicalAgentVerifiedFactInput[]
  /** Only `context.task.id` is read here, for `recordTaskMutationRepair`'s `contextTaskId`. */
  context: any
  /** Thinking collected from the provider stream in this run; the lean path writes it like the tool path. */
  reasoningText?: string
}

export interface DirectChatReplyPersistenceParams {
  db: Db
  tenantId: string
  sourceType: AgentLoopSourceType
  /** The chat thread id, used only for the working-state events' `threadId`. */
  sourceEntityId: string
  selectedRequiredToolKeys: Set<string>
  state: DirectChatReplyPersistenceState
  /** The shared dispatcher prepares payload and binds execution before write-ahead. */
  prepareOperation: (
    toolName: string,
    normalizedPayload: Record<string, unknown>,
    preflightTaskUpdatedAt: Date | null,
    initialSourceOmissions?: ChatSourceOmission[],
  ) => Promise<PreparedCanonicalAgentOperation>
  invokeHarnessHooks: (
    point: 'before_tool_execution' | 'after_tool_execution',
    input: {
      toolName: string
      payload: Record<string, unknown>
      outcome?: 'success' | 'error' | null
    }
  ) => Promise<string | null>
  /** Dispatches the tool call. Tenant/agent/user/reference-store/executor-runtime context is
   * already bound by the dispatcher; this closure supplies the prepared operation and tool call id. */
  executeTool: (
    operation: PreparedCanonicalAgentOperation,
    toolCallId: string,
    providerTurnUsage?: ChatTurnUsage | null
  ) => Promise<string>
  emitToolStarted: (params: {
    stepId: string
    stepIndex: number
    toolCallId: string
    toolKey: string
    argumentKeys: string[]
  }) => Promise<void>
  emitToolFinished: (params: {
    stepId: string
    stepIndex: number
    toolCallId: string
    toolKey: string
    durationMs: number
    failed: boolean
    errorCode?: string | null
    retryable?: boolean
  }) => Promise<void>
  runtimeReferenceEntryForStep: () => Record<string, unknown>
  /** Owned by `sources/chat/replyFinalization.ts`; this closure ends by calling into it. */
  completeChatRunAfterVisibleReply: (usage?: ChatTurnUsage | null) => Promise<AgentLoopRunResult>
}

/**
 * TD-082: three outcomes the caller can act on separately, instead of a collapsed
 * `AgentLoopRunResult | null` where `null` used to mean six different things -- not a chat
 * source, empty content, an already-sent reply, a policy refusal, the dead
 * `validateSelectedToolsBeforeVisibleReply` stub, and *the reply write actually failing*. The
 * tool-call entry, which sees the typed tool result rather than a collapsed `null`, has always
 * failed that run (`chat_reply_persistence_failed`). Splitting `refused` from `failed` is what
 * lets this entry reach the same outcome; invariant I6 ("fail typed, never degrade silently") is
 * the rule the collapsed `null` broke.
 */
export type DirectChatTextReplyOutcome =
  | { kind: 'persisted'; result: AgentLoopRunResult }
  | { kind: 'refused'; diagnostic: string | null }
  | { kind: 'failed'; toolResult: string }

interface DirectChatTextReplyOptions {
  /** Canonically parsed chat_message_create fields; routing remains server-owned. */
  modelPayload?: Readonly<Record<string, unknown>>
  modelReferences?: { store: ModelReferenceState; scope: ModelReferenceScope }
  fallbackReason?: string
  progressDetail?: string
  deferProgressUntilCommitted?: boolean
  onCommitted?: () => void
}

export interface DirectChatReplyPersistence {
  persistDirectChatTextReply: (
    content: string,
    usage: ChatTurnUsage | null | undefined,
    options?: DirectChatTextReplyOptions
  ) => Promise<DirectChatTextReplyOutcome>
}

export function createDirectChatReplyPersistence(
  params: DirectChatReplyPersistenceParams
): DirectChatReplyPersistence {
  const {
    db,
    tenantId,
    sourceType,
    sourceEntityId,
    selectedRequiredToolKeys,
    state,
    prepareOperation,
    invokeHarnessHooks,
    executeTool,
    emitToolStarted,
    emitToolFinished,
    runtimeReferenceEntryForStep,
    completeChatRunAfterVisibleReply,
  } = params

  const refused = (diagnostic: string | null): DirectChatTextReplyOutcome => ({
    kind: 'refused',
    diagnostic,
  })

  const persistDirectChatTextReply = async (
    content: string,
    usage: ChatTurnUsage | null | undefined,
    options: DirectChatTextReplyOptions = {}
  ): Promise<DirectChatTextReplyOutcome> => {
    markStepTiming('writer.delivery.direct_entered_offset_ms')
    if (sourceType !== 'chat') return refused(null)
    const trimmedContent = stripTrailingHistoricalMetadataLine(
      content.trim())
    if (!stripLeadingLegacySaraReplyHeader(trimmedContent).trim()) return refused(null)
    if (state.chatMessagesCreated > 0) {
      return refused(
        '[SYSTEM DIAGNOSTIC]: You already sent a visible chat reply for this wakeup (chat_message_create). ' +
          'Do not send another plain-text reply or tool call for the same user message. Stop your turn now.'
      )
    }
    // Defect 1 (task brief): this used to also reject any plain-text reply whenever no tool
    // call had yet succeeded this session, discarding a finished, valid model answer and then
    // telling the model — falsely — that it "didn't call a tool". Owner ruling: plain text is
    // valid model output; a tool is required only when the model's own plan/intent or the evidence
    // contract demands one. The gate is removed, not merely made honest — see
    // `progressOnlyPolicy.characterization.test.ts` (the "DS-15 nine-shape regression pack") for
    // the pinned regression pack.
    const fallbackReason = options.fallbackReason ?? 'direct_assistant_text_after_successful_tools'
    if (
      validateSelectedToolsBeforeVisibleReply({
        sourceType,
        toolName: 'chat_message_create',
        requiredToolKeys: selectedRequiredToolKeys,
        attemptedToolNames: state.attemptedToolNames,
      })
    ) {
      return refused(null)
    }

    let replyContent = trimmedContent
    let sourceOmissionNames: string[] | undefined
    const initialSourceOmissions: ChatSourceOmission[] = []
    if (options.modelReferences) {
      const { store, scope } = options.modelReferences
      const { text, omissionCount } = resolveModelChatLinks(trimmedContent, store, scope, href => {
        initialSourceOmissions.push(recordChatSourceOmission('url', 'link_not_issued', href))
      })
      const profileLanguage = state.context?.user_language?.primary_language
      if (omissionCount) sourceOmissionNames = unlinkedChatSourceNames(
        detectCurrentMessageLanguage(trimmedContent) ?? (typeof profileLanguage === 'string' ? profileLanguage : undefined),
        { omissions: initialSourceOmissions })
      replyContent = text
    }
    const normalizedPayload: Record<string, unknown> = {
      // Same source as the tool path: thinking collected from the stream fills the field when the
      // lean writer produced no model-authored reasoning. A model value inside modelPayload wins.
      reasoning_content: state.reasoningText?.trim() ? state.reasoningText : null,
      used_snippets: [],
      sources: [],
      ...options.modelPayload,
      content: replyContent,
    }
    rememberEarlyChatSourceOmissions(normalizedPayload, initialSourceOmissions, sourceOmissionNames)
    // Route rescue delivery through the same payload owner as model-issued single and batch calls.
    // For chat_message_create the OCC stage is a shallow copy, so the visible text and hidden
    // persistence/routing fields remain the exact contract this path already delivered.
    const operation = await timeStepAwait('writer.delivery.payload_prepare_ms', () => prepareOperation(
      'chat_message_create',
      normalizedPayload,
      null,
      initialSourceOmissions.length ? initialSourceOmissions : undefined,
    ))
    const executionPayload = operation.payload

    // Assistant wording is owned by the primary model (and the Evidence Research reviewer where
    // applicable). Nothing between the finished text and its delivery classifies that prose: the
    // reply the model wrote is the reply the user receives.

    const toolCallId = crypto.randomUUID()
    const startedAt = Date.now()
    const stepIndex = state.toolCallsExecuted + 1
    const progressDisplay = describeChatToolActivity('chat_message_create', executionPayload)
    const beforeToolHookError = await timeStepAwait('writer.delivery.before_tool_hook_ms', () => invokeHarnessHooks('before_tool_execution', {
      toolName: 'chat_message_create',
      payload: executionPayload,
    }))
    // Write-ahead (spec C1): the step must be durable BEFORE the tool runs, so a crash inside
    // executeTool leaves the `running` crash signature rather than no row at all.
    const stepIdentity = {
      db,
      sessionId: state.session.id,
      tenantId,
      runId: state.run.id,
      runLeaseOwner: state.run.lease_owner,
      runLeaseGeneration: state.run.lease_generation,
      stepIndex,
      toolCallId,
      toolKey: 'chat_message_create',
      inputJson: normalizedPayload,
      normalizedInputJson: executionPayload,
      ...(operation.answerCoreReviewed ? { checkpointJson: { answer_core_reviewed: true } } : {}),
    }
    const stepId = await timeStepAwait('writer.delivery.writeahead_ms', () =>
      beginStepRecord(stepIdentity, { startedAt: new Date(startedAt) }))
    const publishStartedProgress = async () => {
      await emitToolStarted({
        stepId,
        stepIndex,
        toolCallId,
        toolKey: 'chat_message_create',
        argumentKeys: Object.keys(executionPayload),
      })
      await emitChatWorkingStateEvent({
        db,
        tenantId,
        sessionId: state.session.id,
        runId: state.run.id,
        threadId: sourceEntityId,
        stepIndex,
        toolName: 'chat_message_create',
        presentationScope: 'debug',
        phase: 'started',
        status: 'running',
        label: progressDisplay.label,
        detail:
          options.progressDetail ??
          'Persisting the final answer after the model produced direct text instead of the chat reply tool.',
        progressKey: progressDisplay.progressKey,
      })
    }
    if (!options.deferProgressUntilCommitted) await publishStartedProgress()
    try {
      const rawToolResult = beforeToolHookError
        ? beforeToolHookError
        : await executeTool(operation, toolCallId, usage)
      // For the already-written Lean answer, debug progress must not postpone the message commit.
      if (options.deferProgressUntilCommitted) await publishStartedProgress()
      const { result, source_omissions } = splitChatSourceOmissions('chat_message_create', rawToolResult)
      const toolResult = enforceRegisteredCanonicalAgentToolResultBudget('chat_message_create', result)
      const latencyMs = Date.now() - startedAt
      await invokeHarnessHooks('after_tool_execution', {
        toolName: 'chat_message_create',
        payload: executionPayload,
        outcome: isToolResultError(toolResult) ? 'error' : 'success',
      })
      const parsedToolError = parseToolResultError(toolResult)
      const toolResultIsError = isToolResultError(toolResult)

      state.toolCallsExecuted += 1
      state.attemptedToolNames.push('chat_message_create')
      state.consecutiveNoopTurns = 0
      if (!toolResultIsError) {
        state.session.consecutive_failures = 0
        state.successfulToolCallsExecuted += 1
        state.successfulToolNames.push('chat_message_create')
        state.chatMessagesCreated += 1
      }

      const authoritySettledStep =
        (!toolResultIsError || Boolean(options.onCommitted)) &&
        (await hasExactAuthoritySettledStep({
          db,
          tenantId,
          runId: state.run.id,
          stepId,
          toolCallId,
          toolResult,
        }))
      if (authoritySettledStep) {
        options.onCommitted?.()
        if (toolResultIsError && options.onCommitted) {
          // The exact durable commit outranks a failed executor/journal-tail envelope.
          // Its attributed message already owns the final slot; never settle or write it again.
          state.session.consecutive_failures = 0
          state.successfulToolCallsExecuted += 1
          state.successfulToolNames.push('chat_message_create')
          state.chatMessagesCreated += 1
          return { kind: 'persisted', result: await completeChatRunAfterVisibleReply(usage) }
        }
      }
      if (!authoritySettledStep) {
        await settleStepRecord({
          db,
          tenantId,
          runId: state.run.id,
          runLeaseOwner: state.run.lease_owner,
          runLeaseGeneration: state.run.lease_generation,
          stepId,
          toolKey: 'chat_message_create',
          resultStatus: toolResultIsError ? 'error' : 'success',
          resultJson: {
            tool_result: toolResult,
            ...(source_omissions ? { source_omissions } : {}),
            runtime_references: runtimeReferenceEntryForStep(),
            fallback_reason: fallbackReason,
          },
          latencyMs,
          actionLogId: extractCoreEngineActionLogId('chat_message_create', toolResult),
          errorJson: toolResultIsError ? { message: toolResult } : null,
        })
      }
      await emitToolFinished({
        stepId,
        stepIndex,
        toolCallId,
        toolKey: 'chat_message_create',
        durationMs: latencyMs,
        failed: toolResultIsError,
        errorCode: parsedToolError?.error_code,
        retryable: parsedToolError?.runtime_retryable ?? parsedToolError?.planner_retryable ?? false,
      })

      if (toolResultIsError) {
        await recordTaskMutationRepair({
          db,
          sourceType,
          tenantId,
          sessionId: state.session.id,
          runId: state.run.id,
          stepId,
          toolCallId,
          toolName: 'chat_message_create',
          inputJson: normalizedPayload,
          normalizedInputJson: executionPayload,
          toolResult,
          parsedToolError,
          contextTaskId: (state.context as any)?.task?.id ?? null,
        })
      }

      if (!toolResultIsError) {
        state.verifiedFactsBundle.push({ content: toolResult, ref: evidenceRef(toolCallId) })
      }
      await emitChatWorkingStateEvent({
        db,
        tenantId,
        sessionId: state.session.id,
        runId: state.run.id,
        threadId: sourceEntityId,
        stepIndex,
        toolName: 'chat_message_create',
        presentationScope: toolResultIsError ? 'primary' : 'debug',
        phase: toolResultIsError ? 'errored' : 'completed',
        status: toolResultIsError ? 'error' : 'complete',
        label: progressDisplay.label,
        detail: progressDisplay.detail,
        progressKey: progressDisplay.progressKey,
        error: toolResultIsError ? toolResult : null,
      })

      // TD-082: the reply write failed. Report that as its own outcome instead of collapsing it
      // into the same `null` a policy refusal produces -- the caller cannot fail a turn it cannot
      // see failing, and the turn is the only place the lost answer is recorded.
      if (toolResultIsError) return { kind: 'failed', toolResult }
      return { kind: 'persisted', result: await completeChatRunAfterVisibleReply(usage) }
    } catch (error) {
      // A canonical atomic commit can outlive a failing notification/harness/journal tail.
      // Reuse the exact existing durable proof; a generic completed row is never sufficient.
      if (options.onCommitted && await hasExactAuthoritySettledStep({
        db, tenantId, runId: state.run.id, stepId, toolCallId, toolResult: '',
      })) options.onCommitted()
      throw error
    }
  }

  return { persistDirectChatTextReply }
}
