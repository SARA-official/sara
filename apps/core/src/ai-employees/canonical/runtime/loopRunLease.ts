import { AiEmployeeChatRunRecoveryService } from '../../../services/AiEmployeeChatRunRecoveryService'
import type { Db } from './loopHelpers'
import { safeRuntimeFailureCode, safeRuntimeFailureName } from './loopHelpers'
import type { prepareLoopBootstrap } from './loopBootstrap'
import { CanonicalAgentRuntimeDeadlineError, hashText } from './loopLifecycle'
import type { resolveSourceRuntime } from './loopLifecycle'
import { RunLeaseLostError, RunLeaseService } from './RunLeaseService'
import { describeRunFailure } from './runTerminalGuards'
import { currentStepTimingsSnapshot, recordStepTiming } from './stepTimings'

type Bootstrap = Awaited<ReturnType<typeof prepareLoopBootstrap>>
type LoopRunLeaseContext = {
  db: Db
  normalizedInput: Bootstrap['normalizedInput']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  sessionBootstrap: Bootstrap['sessionBootstrap']
  run: Bootstrap['run']
  preparationComplete: boolean
  preparationFailure: (CanonicalAgentRuntimeDeadlineError & { code: string }) | null
  leaseFailure: Error | null
  preparationFinalization: Promise<void> | null
  runLeaseDurabilityReady: boolean
  lastChatPreparationPhase: 'turn.bindings.capture' | null
  heartbeatStopped: boolean
  runtimeHeartbeatTimer: NodeJS.Timeout | null
  runLeaseTimer: NodeJS.Timeout | null
  preparationTimer: ReturnType<typeof setTimeout> | null
  independentRunControl: <T>(work: () => Promise<T>) => Promise<T>
  stopRuntimeHeartbeat: () => void
}

export async function renewRuntimeLease(ctx: LoopRunLeaseContext): Promise<'renewed' | 'stop' | 'recovered'> {
  const tenantId = ctx.normalizedInput.tenantId
  const run = ctx.run
  const lease = { runId: run.id, owner: run.lease_owner, generation: run.lease_generation, expiresAt: run.lease_expires_at }
  if (ctx.sourceRuntime.sourceType === 'chat') {
    const outcome = await new AiEmployeeChatRunRecoveryService(ctx.db).recoverStalledChatRun({
      tenantId, threadId: ctx.sourceRuntime.sourceEntityId, sessionId: ctx.sessionBootstrap.session.id, runId: run.id,
    }, { owner: lease.owner, generation: lease.generation })
    if (outcome !== 'renew') return outcome
  }
  run.lease_expires_at = (await new RunLeaseService(ctx.db).renew(lease, new Date(), tenantId)).expiresAt
  return 'renewed'
}

export const expireChatPreparation = (ctx: LoopRunLeaseContext, cause?: unknown) => {
    if (ctx.preparationComplete || ctx.preparationFailure || ctx.leaseFailure instanceof RunLeaseLostError) return
    ctx.preparationFailure = Object.assign(new CanonicalAgentRuntimeDeadlineError(), {
      code: 'CHAT_PREPARATION_TIMEOUT', name: 'ChatPreparationTimeoutError',
      ...(cause === undefined ? {} : { cause }),
    })
    recordStepTiming('turn.preparation.timeout', 1)
    ctx.stopRuntimeHeartbeat()
    const failure = ctx.preparationFailure
    // The existing governed recovery writer owns the single terminal notice.
    // Exact IDs prevent a late preparation from releasing a subsequent turn.
    ctx.preparationFinalization = ctx.independentRunControl(async () => {
      // The existing renewal CAS proves current owner/generation before a timer may
      // invoke recovery. An old worker must never finalize its successor's turn.
      if (ctx.runLeaseDurabilityReady && (await renewRuntimeLease(ctx)) !== 'renewed') return
      await new AiEmployeeChatRunRecoveryService(ctx.db).finalizeChatRun({
        tenantId: ctx.normalizedInput.tenantId, threadId: ctx.sourceRuntime.sourceEntityId,
        turnId: ctx.normalizedInput.chatTurnId!, sessionId: ctx.sessionBootstrap.session.id, runId: ctx.run.id,
        reason: 'runtime_timeout',
        runtimeFailure: { ...describeRunFailure(failure, undefined, currentStepTimingsSnapshot(), failure.code),
          ...(ctx.lastChatPreparationPhase ? { preparation_phase: ctx.lastChatPreparationPhase,
            preparation_elapsed_ms: Math.max(0, Date.now() - ctx.run.started_at.getTime()) } : {}) },
      })
    }).catch(error => {
      if (error instanceof RunLeaseLostError) ctx.leaseFailure = error
      console.error('[Canonical chat preparation] Deadline finalization failed', {
        event: 'chat_preparation_timeout_finalization_failed', run_ref_hash: hashText(ctx.run.id),
        error_name: safeRuntimeFailureName(error), error_code: safeRuntimeFailureCode(error),
      })
    })
  }

export const stopRuntimeHeartbeat = (ctx: LoopRunLeaseContext) => {
    ctx.heartbeatStopped = true
    if (ctx.runtimeHeartbeatTimer) clearInterval(ctx.runtimeHeartbeatTimer)
    if (ctx.runLeaseTimer) clearInterval(ctx.runLeaseTimer)
    if (ctx.preparationTimer) clearTimeout(ctx.preparationTimer)
    ctx.runtimeHeartbeatTimer = null
    ctx.runLeaseTimer = null
    ctx.preparationTimer = null
  }
