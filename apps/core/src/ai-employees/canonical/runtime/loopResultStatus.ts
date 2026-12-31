import { checkCommittedChatReadCoverage } from '../../../services/chat/ChatReadCoveragePostcheck'
import { updateChatThreadAgentRuntimeState } from '../sources/chat/replyFinalization'
import { updateSessionState } from './run/sessionRunState'
import { CommittedTerminalRuntimeEventPersistenceError, type RunTerminalEventEmitter } from './run/terminalEvents'
import { acknowledgeSessionWakeCausesForDurableRunOutcome } from './SessionWakeInbox'
import { readCoverageFactsFromTrustedMessages } from './loopToolSupport'
import { createToolBrokerSessionTurnFinalizer, CommittedSessionWakeCauseAcknowledgementError, REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE, PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE, REPEATED_NON_RETRYABLE_TOOL_FAILURE_REASON, PRINCIPAL_MAIL_OUTPUT_BLOCKED_REASON, type Db, type ToolBrokerSessionTurnFinalizer } from './loopHelpers'
import { VERSION_ID, buildPromptHash, hashText, type resolveSourceRuntime } from './loopLifecycle'
import type { LoopState } from './loopPromptCompaction'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { AgentLoopRunResult } from '../../types'

type LoopResultStatusContext = {
  db: Db
  state: LoopState
  normalizedInput: Awaited<ReturnType<typeof prepareLoopBootstrap>>['normalizedInput']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  knowledgeSupplement: Awaited<ReturnType<typeof prepareLoopBootstrap>>['knowledgeSupplement']
  stagedSessionWakeCauseApplications: Map<string, number>
  finalizeUnlinkedToolBrokerSession: ToolBrokerSessionTurnFinalizer | null
  toolBrokerSessionBaselineRunId: string | null
  toolBrokerPreExecutionFailureObserved: boolean
  emitRunTerminal: RunTerminalEventEmitter['emitRunTerminal']
  coveragePostcheckStarted: boolean
}

export const resultStatus = async (ctx: LoopResultStatusContext, status: AgentLoopRunResult['status'], errorCode?: string | null, pausedForDecision = false): Promise<AgentLoopRunResult> => {
    if (ctx.sourceRuntime.sourceType === 'chat') {
      if (ctx.state.toolBrokerSessionId && !ctx.finalizeUnlinkedToolBrokerSession) {
        ctx.finalizeUnlinkedToolBrokerSession = createToolBrokerSessionTurnFinalizer({
          db: ctx.db,
          tenantId: ctx.normalizedInput.tenantId,
          sessionId: ctx.state.toolBrokerSessionId,
          agentSessionRunId: ctx.state.run.id,
          baselineBrokerRunId: ctx.toolBrokerSessionBaselineRunId,
          shouldFinalize: () => ctx.toolBrokerPreExecutionFailureObserved,
        })
      }
      await ctx.finalizeUnlinkedToolBrokerSession?.()
    }
    if (ctx.sourceRuntime.sourceType === 'chat' && !ctx.normalizedInput.chatTurnId) {
      const chatStatus =
        status === 'completed' ? 'idle' : status === 'yielded' ? 'yielding' : 'escalated'
      await updateChatThreadAgentRuntimeState({
        db: ctx.db,
        tenantId: ctx.normalizedInput.tenantId,
        threadId: ctx.sourceRuntime.sourceEntityId,
        status: chatStatus,
        sessionId: ctx.state.session.id,
        runId: ctx.state.run.id,
      })
    }

    if (
      (status === 'completed' ||
        status === 'yielded' ||
        (status === 'failed' &&
          (errorCode === REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE ||
            errorCode === PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE))) &&
      ctx.stagedSessionWakeCauseApplications.size > 0
    ) {
      let acknowledged: Awaited<ReturnType<typeof acknowledgeSessionWakeCausesForDurableRunOutcome>>
      try {
        acknowledged = await acknowledgeSessionWakeCausesForDurableRunOutcome({
          db: ctx.db,
          tenantId: ctx.normalizedInput.tenantId,
          sessionId: ctx.state.session.id,
          runId: ctx.state.run.id,
          applications: [...ctx.stagedSessionWakeCauseApplications].map(([causeId, iteration]) => ({
            causeId,
            iteration,
          })),
        })
      } catch (acknowledgementError) {
        // A Task's completed run/session pair has already committed before resultStatus. Preserve
        // that winner if the subsequent wake-cause transaction throws; never translate the
        // uncertain acknowledgement into a successful return or generic loop failure.
        if (ctx.sourceRuntime.sourceType === 'task' && status === 'completed') {
          throw new CommittedSessionWakeCauseAcknowledgementError(
            status,
            'write_failed',
            acknowledgementError
          )
        }
        throw acknowledgementError
      }
      if (acknowledged.outcome === 'acknowledged') {
        ctx.stagedSessionWakeCauseApplications.clear()
        if (
          status === 'failed' &&
          (errorCode === REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE ||
            errorCode === PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE)
        ) {
          // The terminal write above may have retained the already-presented wake cause as a
          // successor. Once that cause is durably consumed, restore the circuit's timer-free
          // blocked state. updateSessionState rechecks the same row-locked wake fence, so a new
          // human wake that races this write is retained instead of being lost.
          const principalMailBlocked = errorCode === PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE
          await updateSessionState({ tenantId: ctx.normalizedInput.tenantId,
            db: ctx.db,
            sessionId: ctx.state.session.id,
            runId: ctx.state.run.id,
            status: 'failed',
            decisionState: 'blocked',
            awaitingInput: principalMailBlocked,
            nextRecheckAt: null,
            lastForcedYieldReason: principalMailBlocked
              ? PRINCIPAL_MAIL_OUTPUT_BLOCKED_REASON
              : REPEATED_NON_RETRYABLE_TOOL_FAILURE_REASON,
            promptHash: buildPromptHash(ctx.state.systemPrompt),
            lastTaskSnapshotHash: hashText(
              JSON.stringify({
                task: ctx.state.context.task.id,
                updated_at: ctx.state.context.task.updated_at.toISOString(),
                subtasks: ctx.state.context.subtasks.map((item) => item.id),
                comments: ctx.state.context.comments.map((item) => item.id),
                results: ctx.state.context.results.map((item) => item.id),
              })
            ),
            lastTaskSnapshotAt: ctx.state.context.task.updated_at,
            consecutiveFailures: ctx.state.session.consecutive_failures,
            failureFingerprint: ctx.state.session.failure_fingerprint ?? null,
            compactionGeneration: ctx.state.session.compaction_generation,
            lastCompactedAt: ctx.state.session.last_compacted_at,
            activeRunId: ctx.state.run.id,
          })
        }
      } else {
        throw new CommittedSessionWakeCauseAcknowledgementError(status, acknowledged.outcome)
      }
    }

    try {
      if (!pausedForDecision) await ctx.emitRunTerminal(status, errorCode)
    } catch (error) {
      throw error instanceof CommittedTerminalRuntimeEventPersistenceError
        ? error
        : new CommittedTerminalRuntimeEventPersistenceError(status, error)
    }

    await ctx.knowledgeSupplement?.finish(status)
    if (!ctx.coveragePostcheckStarted && status === 'completed' && ctx.sourceRuntime.sourceType === 'chat' &&
        ctx.normalizedInput.chatTurnId && ctx.normalizedInput.requestedByUserId && ctx.normalizedInput.chatSourceMessageId) {
      ctx.coveragePostcheckStarted = true
      const facts = readCoverageFactsFromTrustedMessages(ctx.state.messages.filter(message =>
        ctx.state.messageCompactionMetadata.get(message)?.provenance === 'structured_tool_result'))
      // The actual reply and terminal outcome are already committed. This best-effort safety
      // net has no reply write, retry, queue or awaited dependency on answer delivery.
      void checkCommittedChatReadCoverage(ctx.db, {
        tenantId: ctx.normalizedInput.tenantId, threadId: ctx.sourceRuntime.sourceEntityId,
        turnId: ctx.normalizedInput.chatTurnId, userMessageId: ctx.normalizedInput.chatSourceMessageId,
        userId: ctx.normalizedInput.requestedByUserId, agentId: ctx.normalizedInput.agentId,
        sessionId: ctx.state.session.id, runId: ctx.state.run.id, facts: structuredClone(facts),
      }).catch(error => console.warn('[Chat read coverage]', {
        event: 'postcheck_unavailable', run_id: ctx.state.run.id,
        error_code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'POSTCHECK_FAILED',
      }))
    }
    return {
      sessionId: ctx.state.session.id,
      runId: ctx.state.run.id,
      versionId: VERSION_ID,
      status,
      actionLogId: null,
    }
  }
