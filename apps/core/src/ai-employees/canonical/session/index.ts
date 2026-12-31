// One foreground chat claim and one terminal outcome. Model rounds and tool selection live elsewhere.
import { countLoopSessionRuns, getFinalizedAgentChatReceipt } from '../../../db/repositories/agentSession'
import { explainSourceRefusal, refusalOf } from '../../../db/operations/sourceRefusal'
import type { AgentLoopRunResult } from '../../types'
import { AiEmployeeChatRunRecoveryService, isChatContextCapacityFailure } from '../../../services/AiEmployeeChatRunRecoveryService'
import { chatTurnLifecycleService } from '../../../services/chat/ChatTurnLifecycleService'
import { emitRuntimeEvents, runtimeEventDedupId } from '../runtime/emitRuntimeEvent'
import {
  CanonicalAgentRuntimeDeadlineError, CanonicalAgentUserCancelledError,
  assertChatRunCommitLease, finishChatProgress, trackChatRunProgress,
} from '../runtime/loopLifecycle'
import { CommittedTerminalRuntimeEventPersistenceError, createRunTerminalEventEmitter } from '../runtime/run/terminalEvents'
import { describeRunFailure } from '../runtime/runTerminalGuards'
import { RunLeaseLostError } from '../runtime/RunLeaseService'
import { admitChat, type ChatAdmission } from './admission'
import { commitAnswer, saveAnswer, type AnswerOptions, type SavedAnswer } from './delivery'
import { watchLease } from './lease'
import { AnswerNeedsRound } from './replacedEntries'

export async function openChatRun(params: ChatAdmission) {
  const owner = await admitChat(params)
  const { db, sessionId, tenantId, threadId, turnId, runId, userId } = owner
  const identity = { sessionId, runId, versionId: 'canonical' as const }
  const scope = { tenantId, threadId, turnId, sessionId, runId }
  const lease = watchLease(owner)
  const release = trackChatRunProgress(scope, () => undefined)
  const close = () => {
    lease.close()
    release()
  }
  const events = createRunTerminalEventEmitter({
    ...scope, sourceType: 'chat', readSessionStatus: async () => null,
    writeTerminalRuntimeEvents: async drafts => { await emitRuntimeEvents(drafts, { db }) },
  })
  let outcome: AgentLoopRunResult | undefined = owner.inactive
  let delivery: Promise<AgentLoopRunResult> | undefined
  let saved: SavedAnswer | undefined

  let replyStepIndex = 1

  async function finishReply(actionLogId: string | null, resultText?: string | null) {
    // The writer settled the turn, run, message and exact step in one transaction.
    // The same closure applies when the durable receipt survives a lost ACK.
    if (outcome) return outcome
    outcome = { ...identity, status: 'completed', actionLogId, resultText }
    lease.close()
    await finishChatProgress({ db, ...scope, stepIndex: replyStepIndex })
    await events.emitRunTerminal('completed')
    return outcome
  }

  async function commit(text: string, options: AnswerOptions) {
    replyStepIndex = options.stepIndex ?? 1
    await started
    const result = await commitAnswer(owner, assertActive, text, options, saved)
    return finishReply(result.actionLogId, result.text)
  }

  /** `evidenceRefused` is stored with the failed run in one transaction and withholds its stored thinking. */
  async function finalizeFailure(error: unknown, evidenceRefused = false): Promise<AgentLoopRunResult> {
    // The writer already committed. Surface the exhausted terminal-event retry
    // to the job owner without running recovery or rewriting the answer.
    if (error instanceof CommittedTerminalRuntimeEventPersistenceError) throw error
    if (outcome) return outcome
    const cause = lease.signal.aborted ? lease.signal.reason : error
    const stopped = { ...identity, status: 'failed' as const, actionLogId: null }
    // A disconnected finalizer can lose the commit receipt. Never issue a second terminal action.
    const turn = await chatTurnLifecycleService.get(tenantId, turnId)
    if (turn?.final_message_id && turn.status === 'completed') {
      // A replacement worker may have finished the turn under a different run.
      const receipt = await getFinalizedAgentChatReceipt({ tenantId }, sessionId, runId, turn.final_message_id)
      if (receipt?.id === turnId) return finishReply(null)
      return outcome = stopped
    }
    if (cause instanceof RunLeaseLostError || cause instanceof CanonicalAgentUserCancelledError ||
        turn?.active_run_id !== runId || turn.agent_session_id !== sessionId || turn.status === 'cancelled') {
      return outcome = stopped
    }
    try {
      await assertChatRunCommitLease(db, owner)
    } catch (lost) {
      if (lost instanceof RunLeaseLostError) return outcome = stopped
      throw lost
    }
    // Kept with the failure: without it nobody can tell later whether a source was replaced or blocked.
    const refusal = refusalOf(cause), why = refusal && await explainSourceRefusal(db, { tenantId, userId }, refusal)
      .catch(() => ({ gate: refusal.gate, reason: 'unknown' }))
    const final = await new AiEmployeeChatRunRecoveryService(db).finalizeChatRun({
      ...scope, reason: cause instanceof CanonicalAgentRuntimeDeadlineError ? 'runtime_timeout' : 'worker_failed',
      ...(isChatContextCapacityFailure(cause) ? { semanticFailureReason: 'context_capacity' as const } : {}),
      runtimeFailure: { ...describeRunFailure(cause, undefined), ...(evidenceRefused ? { evidence_refused: true } : {}),
        ...(why ? { evidence_refusal: why } : {}) },
    })
    outcome = stopped
    if (final) await events.emitRunTerminal('failed')
    return outcome
  }

  // The start event owns the first ordinal. Overlap its independent transaction with
  // request preparation, but never let transport or a later event overtake its commit.
  async function recordStart() {
    const ordinal = await countLoopSessionRuns({ tenantId }, sessionId)
    await emitRuntimeEvents([{
      event_id: runtimeEventDedupId('run', runId, 'started'), type: 'run.started',
      tenant_id: tenantId, session_id: sessionId, run_id: runId,
      payload_json: { status_key: 'running', run_index: Number(ordinal?.count ?? 1), ...(params.modelId ? { model_id: params.modelId } : {}) },
    }], { db })
  }
  const started = owner.inactive ? Promise.resolve() : recordStart()
  // An attachment or the gateway can fail before the first lease check.
  void started.catch(() => undefined)
  if (owner.inactive) close()
  async function fail(error: unknown, evidenceRefused = false) {
    try {
      await started
    } catch (startError) {
      // Preserve the admission error contract: finalize the failed run and reject the job.
      await finalizeFailure(startError)
      throw startError
    }
    return finalizeFailure(error, evidenceRefused)
  }
  const assertActive = async () => {
    await started
    await lease.assertActive()
  }

  return {
    ...owner, assertActive, signal: lease.signal, close, fail,
    /** A thumbs up that asks for nothing ends without a reply. */
    async endWithoutReply(): Promise<AgentLoopRunResult> {
      await started
      const status = await chatTurnLifecycleService.finalizeOwnerFeedbackWithoutReply({
        ...scope, leaseOwner: owner.leaseOwner, leaseGeneration: owner.leaseGeneration,
      })
      if (status === 'cancelled') return outcome = { ...identity, status: 'failed', actionLogId: null }
      if (status !== 'completed') throw new Error('CHAT_OWNER_FEEDBACK_FINALIZATION_FENCED')
      outcome = { ...identity, status: 'completed', actionLogId: null }
      lease.close()
      await finishChatProgress({ db, ...scope, stepIndex: replyStepIndex })
      await events.emitRunTerminal('completed')
      return outcome
    },
    /** Keep a finished answer while the calls submitted beside it still run. */
    async save(text: string, options: AnswerOptions) {
      await started
      if (!outcome) saved = await saveAnswer(owner, text, options)
    },
    /** One of those calls failed. The model answers again, so this text is not the reply. */
    async discard() {
      await saved?.close('CHAT_REPLY_PENDING')
      saved = undefined
    },
    complete(text: string, options: AnswerOptions = {}) {
      return delivery ??= outcome ? Promise.resolve(outcome) : commit(text, options).catch(error => {
        // Stopped before the first write. The next round delivers.
        if (error instanceof AnswerNeedsRound) delivery = saved = undefined
        throw error
      })
    },
  }
}

export type ChatRun = Awaited<ReturnType<typeof openChatRun>>
export type { AnswerOptions }
