import { agentSessionScope, lockSessionStateTransition, writeSessionStateTransition } from '../../../../db/repositories/agentSession'
import { getDatabase } from '../../../../config/database'
import { closeAsksOfEndedSessions } from '../../../../services/AgentSessionAskClosure'
import { updateAgentSessionForCurrentRun } from '../../../../services/chat/ChatRunStateFence'
import {
  loadOldestPendingSessionWakeCause,
  retainPendingSessionWakeCauseInStatePatch,
} from '../SessionWakeInbox'
import { writeRunTerminalState } from '../runTerminalGuards'
import { isAgentRuntimeDurabilityReady } from '../schemaReadiness'
import { currentStepTimingsSnapshot } from '../stepTimings'

/**
 * The two run/session terminal-state writers every path in `executeCanonicalAgentLoop` funnels
 * through.
 *
 * ## Why this is its own module (L1, plan item 4.4)
 *
 * Both were already standalone top-level functions inside `loop.ts` -- no closure capture,
 * fifteen-odd call sites between them, and the only reason they lived there was that nothing else
 * had been extracted yet. Moving them is what lets `sources/chat/replyFinalization.ts` exist at all: the
 * chat reply-closure sequence is defined by the *order* in which it calls these, and a module that
 * has to reach back into `loop.ts` for its own writers would be a rename, not a seam.
 *
 * Nothing about the bodies changed. `updateRunStopState` keeps the applied-column withdrawal note
 * and the `finished_at is null` fence in `runTerminalGuards.ts`; `updateSessionState` keeps the
 * run-identity fence that stops a stale writer from stamping a session it no longer owns.
 */

type Db = ReturnType<typeof getDatabase>

export async function updateRunStopState(params: {
  tenantId: string
  db: Db
  runId: string
  leaseOwner: string
  leaseGeneration: number
  stopReason: string
  decisionState: string
  errorJson?: Record<string, unknown> | null
  cumulativePromptTokens?: number
  cumulativeCompletionTokens?: number
  executedActionCount?: number
  persistTurnTimings?: boolean
}) {
  const patch: Record<string, unknown> = {
    decision_state_after: params.decisionState,
    stop_reason: params.stopReason,
    error_json: params.errorJson ?? null,
    finished_at: new Date(),
    updated_at: new Date(),
  }
  if (typeof params.cumulativePromptTokens === 'number') {
    patch.cumulative_prompt_tokens = params.cumulativePromptTokens
  }
  if (typeof params.cumulativeCompletionTokens === 'number') {
    patch.cumulative_completion_tokens = params.cumulativeCompletionTokens
  }
  if (typeof params.executedActionCount === 'number') {
    patch.executed_action_count = params.executedActionCount
  }
  // The `finished_at is null` fence and its zero-row check are unconditional: they guard against
  // double-terminalization on applied columns and were never part of the 2026-08-17 withdrawal.
  //
  // The lease predicate is conditional, and this is the only place that decides it for the terminal
  // write. Passing a fence while the three `lease_*` columns are unapplied raises 42703 on every
  // terminalization — the outage half of the withdrawal — so the gate answers first and the
  // statement is built from its verdict. See `runTerminalGuards.ts`.
  const durabilityReady = await isAgentRuntimeDurabilityReady({ db: params.db })
  await writeRunTerminalState({
    tenantId: params.tenantId,
    db: params.db,
    runId: params.runId,
    patch,
    runtimeTimings: currentStepTimingsSnapshot(),
    persistTurnTimings: params.persistTurnTimings,
    leaseFence: durabilityReady
      ? { owner: params.leaseOwner, generation: params.leaseGeneration }
      : null,
  })
}

export async function updateSessionState(params: {
  tenantId: string
  db: Db
  sessionId: string
  /** Current run identity used to fence stale terminal writers. */
  runId?: string
  status: string
  decisionState: string | null
  awaitingInput: boolean
  nextRecheckAt: Date | null
  lastForcedYieldReason: string | null
  promptHash: string | null
  lastTaskSnapshotHash: string | null
  lastTaskSnapshotAt: Date | null
  consecutiveFailures?: number
  failureFingerprint?: string | null
  compactionGeneration?: number
  lastCompactedAt?: Date | null
  cumulativePromptTokens?: number
  cumulativeCompletionTokens?: number
  activeRunId?: string | null
}) {
  const patch: Record<string, unknown> = {
    status: params.status,
    decision_state: params.decisionState,
    awaiting_input: params.awaitingInput,
    next_recheck_at: params.nextRecheckAt,
    last_forced_yield_reason: params.lastForcedYieldReason,
    last_prompt_hash: params.promptHash,
    last_task_snapshot_hash: params.lastTaskSnapshotHash,
    last_task_snapshot_at: params.lastTaskSnapshotAt,
    lock_status: params.awaitingInput ? 'yielding' : 'idle',
    updated_at: new Date(),
  }
  if (typeof params.compactionGeneration === 'number') {
    patch.compaction_generation = params.compactionGeneration
  }
  if (typeof params.consecutiveFailures === 'number') {
    patch.consecutive_failures = params.consecutiveFailures
  }
  if (params.failureFingerprint !== undefined) {
    patch.failure_fingerprint = params.failureFingerprint
  }
  if (params.lastCompactedAt !== undefined) {
    patch.last_compacted_at = params.lastCompactedAt
  }
  if (typeof params.cumulativePromptTokens === 'number') {
    patch.cumulative_prompt_tokens = params.cumulativePromptTokens
  }
  if (typeof params.cumulativeCompletionTokens === 'number') {
    patch.cumulative_completion_tokens = params.cumulativeCompletionTokens
  }
  if (params.activeRunId !== undefined) {
    patch.active_run_id = params.activeRunId
  }
  const expectedActiveRunId =
    params.runId ?? (typeof params.activeRunId === 'string' ? params.activeRunId : null)

  const update = async (db: Db): Promise<void> => {
    // Every canonical wake producer takes this row lock before inserting its marker. Taking the
    // same lock here makes "terminal write versus wake arrival" linearizable without a migration.
    const session = await lockSessionStateTransition(agentSessionScope(params.tenantId, db), params.sessionId)
    if (!session || (expectedActiveRunId && session.active_run_id !== expectedActiveRunId)) return

    const pendingWake = await loadOldestPendingSessionWakeCause({
      db,
      tenantId: session.tenant_id,
      sessionId: session.id,
    })
    const effectivePatch = retainPendingSessionWakeCauseInStatePatch(patch, {
      targetStatus: params.status,
      currentNextRecheckAt: session.next_recheck_at,
      requestedNextRecheckAt: params.nextRecheckAt,
      pendingWakeAt: pendingWake?.availableAt ?? null,
    })

    if (expectedActiveRunId) {
      const updated = await updateAgentSessionForCurrentRun({
        db,
        tenantId: params.tenantId,
        sessionId: params.sessionId,
        runId: expectedActiveRunId,
        patch: effectivePatch,
      })
      if (!updated) return
    } else {
      await writeSessionStateTransition(agentSessionScope(params.tenantId, db), params.sessionId, effectivePatch)
    }
    if (['cancelled', 'failed', 'completed', 'abandoned'].includes(String(effectivePatch.status))) {
      await closeAsksOfEndedSessions(db, {
        tenantId: session.tenant_id, sessionId: session.id, reason: 'session_terminal_state',
      })
    }
  }

  if (params.db.isTransaction) {
    await update(params.db)
    return
  }
  await params.db.transaction().execute(update)
}
