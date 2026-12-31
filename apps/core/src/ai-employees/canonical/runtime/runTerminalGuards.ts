import type { TenantScope } from '../../../db/base'
import { writeAgentRunToolScopeForGuard, writeAgentRunTerminalForGuard, getAgentRunTerminalRefusalState, getAgentRunCancellationState } from '../../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction, type Updateable } from 'kysely'

import type { Database } from '../../../config/database'
import { RunLeaseLostError } from './RunLeaseService'
import { redactSensitiveErrorMessage, redactSensitiveText } from '../../../services/logging/SensitiveLogRedaction'
import { chatRunTerminalStateKey, peekChatTurnSnapshot, writeChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'

/** A failed cleanup must retain the initiating failure, including its typed cause. */
export class RunFailureFinalizationError extends Error {
  readonly code = 'RUN_FAILURE_FINALIZATION_REFUSED'
  readonly originalError: unknown

  constructor(
    readonly runId: string,
    originalError: unknown,
    readonly finalizationError: unknown,
    readonly failureDetails: Record<string, unknown>
  ) {
    super('The original run failure could not be finalized.', { cause: originalError })
    this.name = 'RunFailureFinalizationError'
    this.originalError = originalError instanceof RunFailureFinalizationError
      ? originalError.originalError : originalError
    // BullMQ persists stack, not Error.cause. Keep the redacted first stack in that
    // existing receipt too, so a failed recovery write cannot erase it a second time.
    const original = failureDetails.original_error as Record<string, unknown> | undefined
    if (typeof original?.stack === 'string') {
      this.stack = `${this.stack ?? this.name}\nOriginal run failure:\n${original.stack}`
    }
  }
}

function failureIdentity(error: unknown, seen = new Set<unknown>()): Record<string, unknown> {
  try {
    if (seen.has(error)) return { cause_cycle: true }
    seen.add(error)
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null
    const cause = error instanceof Error && 'cause' in error ? error.cause : undefined
    return {
      name: error instanceof Error ? error.name : 'UnknownError',
      message: redactSensitiveErrorMessage(error),
      ...(typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? { code } : {}),
      ...(error instanceof Error && typeof error.stack === 'string'
        ? { stack: redactSensitiveText(error.stack) } : {}),
      ...(cause === undefined ? {} : { cause: failureIdentity(cause, seen) }),
      ...(error instanceof RunLeaseLostError && 'terminalFence' in error
        ? { terminal_fence: error.terminalFence } : {}),
    }
  } catch { return { name: 'UnknownError', message: 'Failure details could not be serialized.' } }
}

/** Private, credential-redacted diagnostics carried through the existing recovery writer. */
export function describeRunFailure(error: unknown, secondary?: unknown,
  runtimeTimings: Record<string, number> = {}, originalCode?: string | null): Record<string, unknown> {
  const previous = error instanceof RunFailureFinalizationError ? error.failureDetails : null
  const preparation = previous ?? (error && typeof error === 'object' && 'chatPreparationFailure' in error
    ? error.chatPreparationFailure : null)
  const preparationFields = preparation && typeof preparation === 'object' &&
    'preparation_phase' in preparation && preparation.preparation_phase === 'turn.bindings.capture'
    ? { preparation_phase: 'turn.bindings.capture',
        ...('preparation_elapsed_ms' in preparation && typeof preparation.preparation_elapsed_ms === 'number' &&
          Number.isFinite(preparation.preparation_elapsed_ms) && preparation.preparation_elapsed_ms >= 0
          ? { preparation_elapsed_ms: preparation.preparation_elapsed_ms } : {}) } : {}
  return {
    ...preparationFields,
    original_error: previous?.original_error ?? {
      ...failureIdentity(error), ...(originalCode ? { code: originalCode } : {}),
    },
    runtime_timings: previous?.runtime_timings ?? runtimeTimings,
    secondary_errors: [
      ...(Array.isArray(previous?.secondary_errors) ? previous.secondary_errors : []),
      ...(secondary === undefined ? [] : [failureIdentity(secondary)]),
    ],
  }
}

/**
 * The two run-state guards on `agent_session_run`.
 *
 * Both used to live inline in `loop.ts`, folded into conditions that also named
 * `lease_owner` / `lease_generation` / `lease_expires_at`. Those three columns were unapplied at the
 * time, so both statements raised `42703 column does not exist` before Postgres ever evaluated the
 * applied half. The guards were therefore inert — not wrong, just unreachable — and the applied half
 * was extracted into this module so it could run, and be driven directly in a unit lane rather than
 * through the loop's very large import graph.
 *
 * The applied half is unconditional: `finished_at is null` with its zero-row check, and the
 * row-not-found fail-fast. The lease half came back with E08 Phase B as an **optional** predicate
 * (`leaseFence`), because the columns are applied since the 2026-09-15 Schema-V1 cutover but the
 * activation flag is still off everywhere. The caller asks `isAgentRuntimeDurabilityReady` and
 * passes the fence or `null`; with `null` these two statements are byte-for-byte what they were
 * before the restore.
 */

type AnyDb = Kysely<Database> | Transaction<Database>

async function withRunGuardRepository<T>(tenantId: string, db: AnyDb,
  work: (scope: TenantScope) => Promise<T>,
): Promise<T> {
  if (!tenantId || tenantId !== tenantId.trim()) throw new Error('A normalized tenant ID is required')
  if (db.isTransaction) return work({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => work({ tenantId, trx }))
}

/**
 * Fixed log token for a refused second terminalization. It appears nowhere else in the codebase, so
 * `grep AGENT_RUN_DOUBLE_TERMINALIZATION_REFUSED` over a process log finds every occurrence without
 * the reader having to know this guard exists. The outage this branch ends produced no signature at
 * all for three days, which is a large part of why it survived; a prose sentence is findable only by
 * someone who already suspects the problem.
 */
export const DOUBLE_TERMINALIZATION_REFUSED_TOKEN =
  'AGENT_RUN_DOUBLE_TERMINALIZATION_REFUSED' as const

/**
 * A run may be terminalized exactly once. Raised when a second writer arrives for a run that
 * already has `finished_at` set, instead of letting it silently rewrite `stop_reason`,
 * `decision_state_after` and the cumulative token counters of a finished run.
 *
 * Deliberately NOT `RunLeaseLostError`: there is no lease on this path any more, so that name would
 * send a reader looking for a lease handover that cannot happen.
 */
export class RunAlreadyTerminalError extends Error {
  readonly code = 'RUN_ALREADY_TERMINAL'
  readonly retryable = false

  constructor(readonly runId: string) {
    super(
      `Run ${runId} is already terminal; refusing a second terminalization of the same run record.`
    )
    this.name = 'RunAlreadyTerminalError'
  }
}

/**
 * Raised when a statement that must operate on a specific run cannot see that run's row at all.
 * "Not found" must never be read as "nothing to worry about" by the cancellation poll: a run row
 * that has vanished or is invisible to this transaction means this worker is no longer the
 * authoritative writer for it.
 */
export class RunRecordMissingError extends Error {
  readonly code = 'RUN_RECORD_MISSING'
  readonly retryable = false

  constructor(readonly runId: string) {
    super(`Run ${runId} has no visible agent_session_run row.`)
    this.name = 'RunRecordMissingError'
  }
}

/**
 * The durable half of both guards below, restored by E08 Phase B.
 *
 * `null` means the caller's durability gate is closed, and then both guards behave exactly as they
 * did before the restore — applied columns only, no lease predicate. A non-null fence is the
 * generation fencing the withdrawal removed: it is what stops a second worker that took the run
 * over from terminalizing or continuing under a superseded generation.
 *
 * Deliberately resolved by the caller rather than here. These two functions run on the path every
 * turn takes; a readiness census inside them would put a database round trip on the hot loop for a
 * verdict the caller already had to compute for its other writes.
 */
export interface RunLeaseFencePredicate {
  owner: string
  generation: number
}

/**
 * Narrow a read of `agent_session_run` to the caller's unexpired lease generation.
 *
 * The same durable half as the two guards below, for a caller that keeps its own run read: the P09
 * command inbox locks the run at an iteration boundary and re-reads it before every consumption
 * write. With `null` the query is returned untouched, so a closed durability gate names no lease
 * column. `at` is the expiry instant; without one the lease must still be live at
 * `statement_timestamp()`, which is what makes the write-time re-read a commit fence for an
 * unchanged generation whose wall-clock lease ran out mid-boundary.
 */
export { whereRunLeaseHeld } from '../../../db/repositories/agentSession'

/** Refresh the exact live run's callable surface, using the same optional schema-ready lease fence. */
export async function writeRunToolScopeSnapshot(params: {
  db: AnyDb
  tenantId: string
  sessionId: string
  runId: string
  toolScopeHash: string
  toolScopeSnapshot: Record<string, unknown>
  leaseFence?: RunLeaseFencePredicate | null
}): Promise<boolean> {
  const fence = params.leaseFence ?? null
  return withRunGuardRepository(params.tenantId, params.db,
    scope => writeAgentRunToolScopeForGuard(scope, params, fence))
}

/**
 * Write the terminal state of a run, at most once.
 *
 * `finished_at is null` is the whole applied-column guard: it is what makes the update
 * idempotent-by-refusal rather than last-writer-wins. The zero-row check is the other half —
 * without it the predicate would silently swallow the second write instead of reporting it.
 *
 * With a `leaseFence` the statement additionally requires the exact owner and generation, and an
 * unexpired lease at statement time. The time fence matters separately from the generation fence:
 * it stops *this* worker from terminalizing after its own lease expired mid-iteration, which no
 * generation comparison can detect.
 */
export async function writeRunTerminalState(params: {
  tenantId: string
  db: AnyDb
  runId: string
  patch: Record<string, unknown>
  leaseFence?: RunLeaseFencePredicate | null
  /** Snapshot owned by this run's caller; absent for unrelated receipt/recovery runs. */
  runtimeTimings?: Record<string, number>
  /** Store the turn snapshot here when the run has no reply step. */
  persistTurnTimings?: boolean
}): Promise<void> {
  const fence = params.leaseFence ?? null
  const patch = { ...params.patch }
  const feedbackWait = params.runtimeTimings?.['turn.utility.feedback_wait_ms']
  const runtimeTimings = params.persistTurnTimings
    ? params.runtimeTimings
    : typeof feedbackWait === 'number' && Number.isFinite(feedbackWait) && feedbackWait >= 0
      ? { 'turn.utility.feedback_wait_ms': feedbackWait }
      : undefined
  if (runtimeTimings) {
    // Both loop stop and atomic reply finalization use this fenced write. Never persist a
    // fabricated zero for an unmeasured scope or borrow another run's ambient diagnostics.
    patch.tool_scope_snapshot_json = sql`jsonb_set(
      coalesce(tool_scope_snapshot_json, '{}'::jsonb), '{runtime_timings}',
      coalesce(tool_scope_snapshot_json -> 'runtime_timings', '{}'::jsonb) ||
        ${JSON.stringify(runtimeTimings)}::jsonb
    )`
  }
  const updated = await withRunGuardRepository(params.tenantId, params.db,
    scope => writeAgentRunTerminalForGuard(scope, params.runId, patch as Updateable<Database['agent_session_run']>, fence))
  if (updated) {
    // A terminal run row is immutable (a second write is refused); carry its state for the rest of
    // the phase instead of re-reading it from outside the turn.
    const decision = patch.decision_state_after
    const stop = patch.stop_reason
    if ((typeof decision === 'string' || decision === null) && (typeof stop === 'string' || stop === null)) {
      writeChatTurnSnapshot(chatRunTerminalStateKey(params.tenantId, params.runId), {
        decision_state_after: decision, stop_reason: stop,
      })
    }
    return
  }
  if (!fence) throw new RunAlreadyTerminalError(params.runId)

  // Two predicates can now produce zero rows, and they mean opposite things to an operator: a
  // finished run is this guard doing its job, a live run under a foreign lease is a takeover. Only
  // reached on the refusal path, so the extra read costs nothing in the normal case.
  const row = await withRunGuardRepository(params.tenantId, params.db,
    scope => getAgentRunTerminalRefusalState(scope, params.runId))
  if (row && row.finished_at === null) {
    const iso = (value: unknown) => value instanceof Date && Number.isFinite(value.getTime())
      ? value.toISOString() : null
    throw Object.assign(new RunLeaseLostError(params.runId), { terminalFence: {
      expected: { owner: fence.owner, generation: fence.generation },
      // This is a later observation, not proof of which predicate failed at UPDATE time.
      observed_after_refusal: { owner: row.lease_owner, generation: row.lease_generation,
        expires_at: iso(row.lease_expires_at), observed_at: iso(row.observed_at) },
    } })
  }
  throw new RunAlreadyTerminalError(params.runId)
}

/**
 * Read the run and, if requested, its session's stop state in one statement. Fail fast if the run
 * row is missing. An unreadable or missing session has the same effect as the previous separate read.
 *
 * With a `leaseFence` this is also the poll that notices a lost lease: it reads the three lease
 * columns and raises `RunLeaseLostError` when the row no longer carries this worker's unexpired
 * generation. Without one it reads the two applied columns and nothing else, as before.
 */
export async function readRunCancellationState(params: {
  tenantId: string
  db: AnyDb
  runId: string
  sessionId?: string
  leaseFence?: RunLeaseFencePredicate | null
  now?: () => number
  onSelect?: () => void
}): Promise<{
  decision_state_after: string | null
  stop_reason: string | null
  session_status?: string | null
  session_decision_state?: string | null
  /** Lease expiry (epoch ms) from this read; only present when a lease fence was applied. */
  leaseExpiresAtMs?: number
}> {
  const fence = params.leaseFence ?? null
  if (!fence && params.sessionId === undefined) {
    // Only a state this turn itself terminalized is safe to reuse: terminal rows never change, and
    // no lease/session observation is requested here. The abort check keeps its own fresh read.
    const carried = peekChatTurnSnapshot<{
      decision_state_after: string | null; stop_reason: string | null
    }>(chatRunTerminalStateKey(params.tenantId, params.runId))
    if (carried) {
      const value = await carried
      return { decision_state_after: value.decision_state_after, stop_reason: value.stop_reason }
    }
  }
  params.onSelect?.()
  const run = await getAgentRunCancellationState(
    params.db.isTransaction
      ? { tenantId: params.tenantId, trx: params.db as Transaction<Database> }
      : { tenantId: params.tenantId },
    params.runId,
    { sessionId: params.sessionId, includeLease: fence !== null, db: params.db })
  if (!run) throw new RunRecordMissingError(params.runId)
  if (fence) {
    const nowMs = (params.now ?? Date.now)()
    if (
      run.lease_owner !== fence.owner ||
      Number(run.lease_generation) !== fence.generation ||
      !run.lease_expires_at ||
      run.lease_expires_at.getTime() <= nowMs
    ) {
      throw new RunLeaseLostError(params.runId)
    }
  }
  const { decision_state_after, stop_reason, session_status, session_decision_state } = run
  return {
    decision_state_after,
    stop_reason,
    ...(params.sessionId === undefined ? {} : { session_status, session_decision_state }),
    ...(fence && run.lease_expires_at ? { leaseExpiresAtMs: run.lease_expires_at.getTime() } : {}),
  }
}

/**
 * Report a refused second terminalization, and swallow **only** that refusal.
 *
 * Used at the loop's two failure handlers, where the terminal write runs while an error is already
 * being handled. At that point the guard has done its whole job — the write was refused and the
 * finished run's `stop_reason` / `decision_state_after` / token counters were not overwritten — so
 * re-raising would convert a handled failure into an unhandled one, which is the exact class of
 * regression the guard exists to prevent. Every other error, including `RunRecordMissingError`,
 * still propagates untouched.
 */
export function reportRefusedDoubleTerminalization(
  error: unknown,
  context: { runId: string; site: string }
): void {
  if (!(error instanceof RunAlreadyTerminalError)) throw error
  console.error(`[Canonical agent runtime] ${DOUBLE_TERMINALIZATION_REFUSED_TOKEN}`, {
    event: DOUBLE_TERMINALIZATION_REFUSED_TOKEN,
    code: error.code,
    run_id: context.runId,
    site: context.site,
    detail: 'A terminal write arrived for an already-finished run; the write was refused.',
  })
}
