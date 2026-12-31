import { agentSessionScope, getReplyCommittedRunState, getReplyFailureRunState } from '../../../../db/repositories/agentSession'
import * as crypto from 'crypto'

import { getDatabase } from '../../../../config/database'
import { getWorkPlannerQueue } from '../../../../queues'
import { updateChatThreadForCurrentRun } from '../../../../services/chat/ChatRunStateFence'
import { chatTurnLifecycleService, type ChatTurnRecoveryReason } from '../../../../services/chat/ChatTurnLifecycleService'
import { WorkPlannerChatHandoffService } from '../../../../workplanner/WorkPlannerChatHandoffService'
import { WorkPlannerQueueOutboxService } from '../../../../workplanner/WorkPlannerQueueOutboxService'
import { CanonicalAgentUserCancelledError, emitChatWorkingStateEvent } from '../../runtime/loopLifecycle'
import { updateRunStopState, updateSessionState } from '../../runtime/run/sessionRunState'
import type { AgentLoopRunResult } from '../../../types'

/**
 * Closing a chat turn: after a visible reply, after a background handoff, or after a failure.
 *
 * ## Why this is its own module (L1, plan item 4.4)
 *
 * These three were closures inside `executeCanonicalAgentLoop`, reached from six call sites across
 * the single-tool, batch-tool and direct-text reply paths. They are one responsibility -- "the
 * chat turn is over; write the run, the session, the thread and the turn to match, in the order
 * the fences require" -- and they are the *only* chat-specific durable writes left in the generic
 * runtime, which `05-CURRENT-AGENT-FILE-MAP-AND-LOOP-REFACTOR.md` §6 names as the thing a finished
 * decomposition must not have.
 *
 * ## The ordering this module owns
 *
 * `completeChatRunAfterVisibleReply` closes the run with `finished_at` **after** the caller has
 * settled the `chat_message_create` step, never before: `settleStepRecord` fences on
 * `run.finished_at is null`, so closing first would leave the step stuck in `running` and the turn
 * without its result -- the TD-034 shape. That ordering was a comment in `loop.ts` and nothing
 * else; `replyFinalization.characterization.test.ts` groups A and C now hold it.
 *
 * ## What this module deliberately does not own
 *
 * `persistDirectChatTextReply` stays in `loop.ts`. It is not a finalization closure -- it is a
 * second, hand-maintained copy of the tool-execution pipeline (write-ahead, dispatch, settle, tool
 * events, working-state events) that happens to end in a call to this module. Its home is the
 * unified `runtime/tool-execution/` seam L3 opened, not here; moving it into a chat module would
 * carry that duplication across a folder boundary and make it harder, not easier, to retire.
 */

type Db = ReturnType<typeof getDatabase>

/** Handoff envelope shape as parsed by `parseToolBrokerBackgroundHandoff` in the loop. */
export interface ChatBackgroundHandoff {
  broker_run_id: string
  workplanner_run_id: string
  queue_intent_id?: string
}

export interface ChatTurnUsage {
  prompt_tokens?: number
  completion_tokens?: number
}

/**
 * The slice of the loop's mutable state this module reads. Declared here rather than importing
 * `LoopState` from `loop.ts` so the dependency runs one way only, and so the contract states what
 * a reply closure actually needs instead of the whole 27-field loop state.
 */
export interface ChatReplyFinalizationState {
  session: {
    id: string
    consecutive_failures: number
    compaction_generation: number
    last_compacted_at: Date | null
  }
  run: { id: string; lease_owner: string; lease_generation: number }
  systemPrompt: string
  toolCallsExecuted: number
  context: any
}

export interface ChatReplyFinalizationParams {
  db: Db
  tenantId: string
  sourceType: string
  /** The chat thread id. Always a string on the resolved source runtime, possibly empty. */
  sourceEntityId: string
  /** Null on the legacy path that predates canonical chat turns. */
  chatTurnId: string | null | undefined
  state: ChatReplyFinalizationState
  invokeHarnessHooks: (
    point: 'before_response_finalization' | 'after_response_finalization',
    payload: { toolName: string; outcome: 'success' }
  ) => Promise<unknown>
  /** Emits the run's terminal event and builds the loop result. Owned by the loop. */
  resultStatus: (status: AgentLoopRunResult['status']) => Promise<AgentLoopRunResult>
}

export interface ChatReplyFinalization {
  completeChatRunAfterVisibleReply: (usage?: ChatTurnUsage | null) => Promise<AgentLoopRunResult>
  completeSilentOwnerFeedback: () => Promise<AgentLoopRunResult | null>
  yieldCurrentChatTurnForBackground: (
    handoff: ChatBackgroundHandoff,
    usage?: ChatTurnUsage | null
  ) => Promise<AgentLoopRunResult>
  finalizeCurrentChatTurnFailure: (
    reason: ChatTurnRecoveryReason,
    message: string
  ) => Promise<void>
}

/** The two-MAIN closing writer is not the thirty-MAIN circuit breaker. */
export function chatLoopFailure(input: {
  closingDeliveryUsed: boolean; completedMainCalls: number; maxIterations: number;
  researchRequested: boolean; researchHandoffAttempted: boolean;
}): { reason: ChatTurnRecoveryReason; status: 'failed' | 'escalated'; decisionState: 'blocked' | 'escalate'; message: string; diagnostic: string } {
  if (!input.closingDeliveryUsed || input.completedMainCalls >= input.maxIterations) return {
    reason: 'max_iterations', status: 'escalated', decisionState: 'escalate', diagnostic: 'MAX_ITERATIONS reached',
    message: 'Ich konnte die Antwort in diesem Durchlauf nicht fertigstellen. Bereits erstellte Dateien bleiben im Chat erhalten; die noch offenen Teile sind nicht abgeschlossen.',
  }
  const research = input.researchRequested
    ? input.researchHandoffAttempted ? 'research_start_unconfirmed' : 'research_not_started' : null
  return {
    reason: research ?? 'closing_delivery_failed', status: 'failed', decisionState: 'blocked',
    diagnostic: 'Closing delivery failed before a final reply was persisted.',
    message: research === 'research_not_started'
      ? 'Die Recherche wurde nicht gestartet. Die bisherigen Quellenabrufe sind kein vollständiger Recherchebericht; ein Bericht wurde nicht geliefert. Bereits erstellte Dateien bleiben im Chat erhalten.'
      : research === 'research_start_unconfirmed'
        ? 'Der Start der Recherche wurde nicht bestätigt. Die bisherigen Quellenabrufe sind kein vollständiger Recherchebericht; ein Bericht wurde nicht geliefert. Bereits erstellte Dateien bleiben im Chat erhalten.'
        : 'Die abschließende Antwort wurde nicht fertiggestellt. Bereits erstellte Dateien bleiben im Chat erhalten; die noch offenen Teile sind nicht abgeschlossen.',
  }
}

function hashText(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function buildPromptHash(systemPrompt: string): string {
  return hashText(systemPrompt)
}

function taskSnapshotHash(context: any): string {
  return hashText(
    JSON.stringify({
      task: context.task.id,
      updated_at: context.task.updated_at.toISOString(),
      subtasks: context.subtasks.map((item: any) => item.id),
      comments: context.comments.map((item: any) => item.id),
      results: context.results.map((item: any) => item.id),
    })
  )
}

/**
 * Mirrors the run's agent status onto the chat thread row. Exported because the loop's own
 * `resultStatus` and its outer failure handler write it too, on paths that never reach a reply.
 */
export async function updateChatThreadAgentRuntimeState(params: {
  db: Db
  tenantId: string
  threadId: string | null | undefined
  status: 'idle' | 'processing' | 'yielding' | 'escalated'
  sessionId: string
  runId: string
  processedUserMessageId?: string | null
}): Promise<void> {
  if (!params.threadId) return
  const now = new Date()
  const patch: Record<string, unknown> = {
    agent_status: params.status,
    agent_status_updated_at: now,
    last_agent_session_id: params.sessionId,
    last_agent_run_id: params.runId,
    updated_at: now,
  }
  if (params.processedUserMessageId) {
    patch.last_processed_user_message_id = params.processedUserMessageId
  }
  await updateChatThreadForCurrentRun({
    db: params.db,
    tenantId: params.tenantId,
    threadId: params.threadId,
    runId: params.runId,
    patch,
  })
}

export function createChatReplyFinalization(
  params: ChatReplyFinalizationParams
): ChatReplyFinalization {
  const { db, tenantId, sourceType, sourceEntityId, chatTurnId, state } = params

  const finalizeCurrentChatTurnFailure = async (
    reason: ChatTurnRecoveryReason,
    message: string
  ): Promise<void> => {
    if (sourceType !== 'chat') return
    if (!chatTurnId) {
      // Scheduled result delivery has no originating user turn. Its failed reply still ends
      // the owned run and releases the conversation for queued user messages.
      const run = await getReplyFailureRunState(agentSessionScope(tenantId, db), { sessionId: state.session.id, runId: state.run.id })
      if (!run) throw new Error('CHAT_FAILURE_RUN_MISSING')
      if (!run.finished_at) await updateRunStopState({ tenantId,
        db,
        runId: state.run.id,
        leaseOwner: state.run.lease_owner,
        leaseGeneration: state.run.lease_generation,
        stopReason: reason,
        decisionState: 'blocked',
        persistTurnTimings: state.chatMessagesCreated === 0,
        errorJson: { message },
      })
      await updateSessionState({ tenantId,
        db,
        sessionId: state.session.id,
        runId: state.run.id,
        status: 'failed',
        decisionState: reason,
        awaitingInput: false,
        nextRecheckAt: null,
        lastForcedYieldReason: reason,
        promptHash: buildPromptHash(state.systemPrompt),
        lastTaskSnapshotHash: taskSnapshotHash(state.context),
        lastTaskSnapshotAt: state.context.task.updated_at,
        activeRunId: null,
      })
      await updateChatThreadAgentRuntimeState({
        db, tenantId, threadId: sourceEntityId, status: 'idle',
        sessionId: state.session.id, runId: state.run.id,
      })
      await chatTurnLifecycleService.dispatchNext({
        tenantId, threadId: sourceEntityId, sessionId: state.session.id,
      })
      return
    }
    const finalized = await chatTurnLifecycleService.finalizeFailure({
      tenantId,
      threadId: sourceEntityId,
      turnId: chatTurnId,
      sessionId: state.session.id,
      runId: state.run.id,
      reason,
      message,
    })
    if (finalized?.turn?.agent_session_id && finalized.kind !== 'cancelled') {
      await chatTurnLifecycleService.dispatchNext({
        tenantId,
        threadId: sourceEntityId,
        sessionId: finalized.turn.agent_session_id,
      })
    }
  }

  const emitReplyDeliveredEvent = async (): Promise<void> => {
    await emitChatWorkingStateEvent({
      db,
      tenantId,
      sessionId: state.session.id,
      runId: state.run.id,
      threadId: sourceEntityId,
      stepIndex: state.toolCallsExecuted,
      toolName: 'chat_reply_delivered',
      presentationScope: 'primary',
      phase: 'completed',
      status: 'complete',
      detail: 'The assistant reply is persisted and visible.',
    })
  }

  const yieldCurrentChatTurnForBackground = async (
    handoff: ChatBackgroundHandoff,
    usage?: ChatTurnUsage | null
  ): Promise<AgentLoopRunResult> => {
    if (sourceType !== 'chat' || !chatTurnId) {
      throw new Error('Background chat handoff requires a canonical chat turn.')
    }
    await chatTurnLifecycleService.markBackgroundDependency({
      tenantId,
      turnId: chatTurnId,
      sessionId: state.session.id,
      originRunId: state.run.id,
      dependencyType: 'workplanner',
      dependencyRunId: handoff.workplanner_run_id,
      brokerRunId: handoff.broker_run_id,
    })
    await updateRunStopState({ tenantId,
      db,
      runId: state.run.id,
      leaseOwner: state.run.lease_owner,
      leaseGeneration: state.run.lease_generation,
      stopReason: 'background_tool_handoff',
      decisionState: 'waiting_for_ai',
      persistTurnTimings: state.chatMessagesCreated === 0,
      cumulativePromptTokens: usage?.prompt_tokens ?? 0,
      cumulativeCompletionTokens: usage?.completion_tokens ?? 0,
      executedActionCount: state.toolCallsExecuted,
    })
    await updateSessionState({ tenantId,
      db,
      sessionId: state.session.id,
      runId: state.run.id,
      status: 'yielding',
      decisionState: 'waiting_for_ai',
      awaitingInput: false,
      nextRecheckAt: null,
      lastForcedYieldReason: 'background_tool_handoff',
      promptHash: buildPromptHash(state.systemPrompt),
      lastTaskSnapshotHash: taskSnapshotHash(state.context),
      lastTaskSnapshotAt: state.context.task.updated_at,
      consecutiveFailures: state.session.consecutive_failures,
      compactionGeneration: state.session.compaction_generation,
      lastCompactedAt: state.session.last_compacted_at,
      cumulativePromptTokens: usage?.prompt_tokens ?? 0,
      cumulativeCompletionTokens: usage?.completion_tokens ?? 0,
      activeRunId: state.run.id,
    })
    if (handoff.queue_intent_id) {
      const queueOutbox = new WorkPlannerQueueOutboxService(getWorkPlannerQueue(), db as any)
      await queueOutbox
        .activateIntent({ tenantId, intentId: handoff.queue_intent_id })
        .catch(() => undefined)
      await queueOutbox
        .deliverIntent({ tenantId, intentId: handoff.queue_intent_id })
        .catch(() => undefined)
    }

    // The queue normally delivers this later. This immediate idempotent check
    // closes the race where a very short WorkPlanner run terminalized before
    // the chat worker persisted its background state.
    await new WorkPlannerChatHandoffService(db as any)
      .deliverForRun({ tenantId, runId: handoff.workplanner_run_id })
      .catch(() => undefined)
    return params.resultStatus('yielded')
  }

  /**
   * The one primary event that says the turn produced an answer.
   *
   * Every path to a visible reply runs through here -- the model calling `chat_message_create`,
   * and the rescue that persists direct text when it does not. Both are silent on the user-facing
   * timeline, because `canonicalChatToolPresentationScope` classifies `chat_message_create` as
   * `debug` on purpose (loopToolSupport.ts): the mechanical admission/persistence lifecycle of the
   * reply is operational detail, not progress. That decision is kept; what was missing is the
   * *outcome*.
   *
   * Without it the primary timeline of a completed turn ends at the last read tool -- literally
   * "Kalender und E-Mails werden gelesen · Abgeschlossen" while the answer is already on screen --
   * and the only primary terminal signal was a synthetic frame the live stream emits (`stream.ts`),
   * which exists only while the request is still attached and whose `step_index` falls back to `0`
   * when it is not. The client orders by sequence, so a 0 loses "latest" to a read at step 1.
   *
   * Emitting here removes that dependency instead of papering over it: the closure is durable,
   * carries the reply's own step index, and reaches a reader that reconnects or refetches. The
   * synthetic frame stays as the live-path fast path; it is no longer the only way a turn can be
   * seen to end.
   *
   * `state.toolCallsExecuted` IS the reply step index at this point, on every path -- each caller
   * increments it while executing the reply step and before reaching this closure. Deliberately
   * the same index as the reply step it reports, not one past it: two indices on one step is the
   * defect `stream.ts` already documents.
   */
  const completeChatRunAfterVisibleReply = async (
    usage?: ChatTurnUsage | null
  ): Promise<AgentLoopRunResult> => {
    await params.invokeHarnessHooks('before_response_finalization', {
      toolName: 'chat_message_create',
      outcome: 'success',
    })
    if (sourceType === 'chat' && chatTurnId) {
      const committedRun = await getReplyCommittedRunState(agentSessionScope(tenantId, db), { runId: state.run.id })
      const atomicReplyCommit = Boolean(
        committedRun?.finished_at &&
        committedRun.stop_reason === 'chat_message_create' &&
        committedRun.decision_state_after === 'done_candidate'
      )
      // The canonical CoreEngine finalizer committed this event with the reply and usage. Legacy
      // direct callers still need the existing post-step event before their finish write.
      if (!atomicReplyCommit) await emitReplyDeliveredEvent()
      await chatTurnLifecycleService.updateReplyUsage({
        tenantId,
        runId: state.run.id,
        promptTokens: usage?.prompt_tokens,
        completionTokens: usage?.completion_tokens,
        executedActionCount: state.toolCallsExecuted,
        // Closes the run. The reply finalization left `finished_at` null on purpose so that
        // `settleStepRecord` — which fences on `run.finished_at is null` — could close the still-open
        // `chat_message_create` step first. See ChatTurnLifecycleService.updateReplyUsage.
        finishedAt: new Date(),
      })
      await chatTurnLifecycleService.dispatchNext({
        tenantId,
        threadId: sourceEntityId,
        sessionId: state.session.id,
      })
      await params.invokeHarnessHooks('after_response_finalization', {
        toolName: 'chat_message_create',
        outcome: 'success',
      })
      return params.resultStatus('completed')
    }
    await updateRunStopState({ tenantId,
      db,
      runId: state.run.id,
      leaseOwner: state.run.lease_owner,
      leaseGeneration: state.run.lease_generation,
      stopReason: 'chat_message_create',
      decisionState: 'done_candidate',
      persistTurnTimings: state.chatMessagesCreated === 0,
      cumulativePromptTokens: usage?.prompt_tokens ?? 0,
      cumulativeCompletionTokens: usage?.completion_tokens ?? 0,
      executedActionCount: state.toolCallsExecuted,
    })
    // A scheduled Chat run acknowledges its wake causes in resultStatus. Finish that durable
    // outcome before releasing ownership, so a waiting turn cannot claim the session first.
    const completedChatResult =
      sourceType === 'chat' ? await params.resultStatus('completed') : null
    await updateSessionState({ tenantId,
      db,
      sessionId: state.session.id,
      runId: state.run.id,
      status: 'completed',
      decisionState: 'done_candidate',
      awaitingInput: false,
      nextRecheckAt: null,
      lastForcedYieldReason: null,
      promptHash: buildPromptHash(state.systemPrompt),
      lastTaskSnapshotHash: taskSnapshotHash(state.context),
      lastTaskSnapshotAt: state.context.task.updated_at,
      consecutiveFailures: 0,
      compactionGeneration: state.session.compaction_generation,
      lastCompactedAt: state.session.last_compacted_at,
      cumulativePromptTokens: usage?.prompt_tokens ?? 0,
      cumulativeCompletionTokens: usage?.completion_tokens ?? 0,
      // Automatic Chat replies have no originating turn to release this pointer for them.
      activeRunId: sourceType === 'chat' ? null : state.run.id,
    })
    if (sourceType === 'chat') {
      const pendingUserMessageIds = Array.isArray(state.context.pending_user_message_ids)
        ? state.context.pending_user_message_ids
        : []
      await updateChatThreadAgentRuntimeState({
        db,
        tenantId,
        threadId: sourceEntityId,
        status: 'idle',
        sessionId: state.session.id,
        runId: state.run.id,
        processedUserMessageId:
          pendingUserMessageIds.length > 0
            ? pendingUserMessageIds[pendingUserMessageIds.length - 1]
            : null,
      })
      await chatTurnLifecycleService.dispatchNext({
        tenantId,
        threadId: sourceEntityId,
        sessionId: state.session.id,
      })
    }
    await params.invokeHarnessHooks('after_response_finalization', {
      toolName: 'chat_message_create',
      outcome: 'success',
    })
    return completedChatResult ?? params.resultStatus('completed')
  }

  const completeSilentOwnerFeedback = async () => {
    if (sourceType !== 'chat' || !chatTurnId) return null
    const status = await chatTurnLifecycleService.finalizeOwnerFeedbackWithoutReply({
      tenantId, threadId: sourceEntityId, turnId: chatTurnId, sessionId: state.session.id,
      runId: state.run.id, leaseOwner: state.run.lease_owner, leaseGeneration: state.run.lease_generation,
    })
    if (status === 'interjected') return null
    if (status === 'cancelled') throw new CanonicalAgentUserCancelledError()
    if (status === 'stale') throw new Error('CHAT_OWNER_FEEDBACK_FINALIZATION_FENCED')
    return resultStatus(status)
  }

  return {
    completeChatRunAfterVisibleReply,
    completeSilentOwnerFeedback,
    yieldCurrentChatTurnForBackground,
    finalizeCurrentChatTurnFailure,
  }
}
