// Own the foreground lease across provider waits. Never hold a transaction during inference.
import { withIndependentDatabaseConnectionScope } from '../../../config/database-connection-scope'
import { AiEmployeeChatRunRecoveryService } from '../../../services/AiEmployeeChatRunRecoveryService'
import { RunLeaseLostError, RunLeaseService } from '../runtime/RunLeaseService'
import { CanonicalAgentRuntimeDeadlineError, throwIfRunStopped } from '../runtime/loopLifecycle'
import type { ChatOwner } from './admission'

export function watchLease(owner: ChatOwner) {
  const { db, leaseOwner, leaseGeneration, tenantId, sessionId, threadId, runId } = owner
  const stop = new AbortController()
  const service = new RunLeaseService(db)
  const recovery = new AiEmployeeChatRunRecoveryService(db)
  const fence = { owner: leaseOwner, generation: leaseGeneration }
  const deadlineAt = owner.input.runtimeDeadlineAt
  const deadline = deadlineAt ? Date.parse(deadlineAt) : NaN
  let closed = false
  let renewing = false

  const assertActive = async () => {
    stop.signal.throwIfAborted()
    if (closed || owner.inactive) throw new RunLeaseLostError(runId)
    await throwIfRunStopped({ db, tenantId, sessionId, runId, leaseOwner, leaseGeneration, deadlineAt })
    stop.signal.throwIfAborted()
  }

  const renew = async () => {
    if (closed || renewing || stop.signal.aborted) return
    renewing = true
    try {
      await withIndependentDatabaseConnectionScope(async () => {
        await assertActive()
        const state = await recovery.recoverStalledChatRun({ tenantId, threadId, sessionId, runId }, fence)
        if (state !== 'renew') throw new RunLeaseLostError(runId)
        if (closed) return
        const next = await service.renew({ ...fence, runId, expiresAt: owner.run.lease_expires_at }, new Date(), tenantId)
        owner.run.lease_expires_at = next.expiresAt
      })
    } catch (error) {
      if (!closed) stop.abort(error)
    } finally {
      renewing = false
    }
  }

  // Match the existing renewal cadence for a 60-second lease.
  const ticker = owner.inactive ? null : setInterval(renew, 20_000)
  ticker?.unref()
  const timer = !owner.inactive && Number.isFinite(deadline)
    ? setTimeout(() => stop.abort(new CanonicalAgentRuntimeDeadlineError()), Math.max(0, deadline - Date.now()))
    : null
  timer?.unref()
  return {
    signal: stop.signal, assertActive,
    close() {
      closed = true
      if (ticker) clearInterval(ticker)
      if (timer) clearTimeout(timer)
    },
  }
}
