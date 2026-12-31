import { createHash } from 'node:crypto'

/**
 * Durable step contract recovery (spec C1, agent0826 WS2).
 *
 * Decides, for every step of a run that was interrupted, whether the step may be skipped, retried,
 * re-executed, reconciled against the action log first, or must stop and ask a human.
 *
 * This module is pure and injectable on purpose. It imports nothing from `loop.ts` and holds no
 * database handle: the loop will call the service, never the reverse. The one impure edge — "did
 * this write already land?" — is an injected port (`StepSideEffectReconciler`), so the decision
 * table is testable without a database.
 */

export const STEP_RECOVERY_SCHEMA = 'sara.step-recovery.v1' as const
export const SIDE_EFFECT_UNKNOWN_SCHEMA = 'sara.step-recovery.side-effect-unknown.v1' as const
export const STEP_CONTINUATION_UNAVAILABLE_SCHEMA =
  'sara.step-recovery.continuation-unavailable.v1' as const

/** Lifecycle of a step row, distinct from `result_status` (which describes the tool's answer). */
export type DurableStepStatus = 'running' | 'completed' | 'failed' | 'unknown'

export const DURABLE_STEP_STATUSES: readonly DurableStepStatus[] = [
  'running',
  'completed',
  'failed',
  'unknown',
]

/**
 * The subset of an `agent_session_step` row that recovery reads. Deliberately not the Kysely row
 * type: the service must stay usable from a test with a hand-built object and must not drag the
 * database schema into its signature.
 */
export interface DurableStepRecord {
  id: string
  runId: string
  stepIndex: number
  toolCallId: string
  toolKey: string
  attempt: number
  status: DurableStepStatus
  inputHash: string | null
  checkpointJson: Record<string, unknown> | null
  startedAt: Date | null
  completedAt: Date | null
  /** Persisted `error_json`; carries `runtime_retryable` from the canonical tool error envelope. */
  errorJson: Record<string, unknown> | null
  /** Persisted `result_json`, replayed into model history when a step is skipped. */
  resultJson?: unknown
  /**
   * Persisted `normalized_input_json`, the exact payload the tool was called with. The decision
   * table never reads it; a reconciler does, because the version tokens that prove a direct write
   * landed (`expected_task_updated_at` and friends) live in the payload and nowhere else.
   */
  normalizedInputJson?: Record<string, unknown> | null
  /** Persisted `action_log_id`, when the tool returned one before the run was interrupted. */
  actionLogId?: string | null
  /**
   * Exact CoreEngine idempotency identity computed by the same canonical helper as the executor.
   * Recovery never reconstructs journal identity from tenant + intent + an approximate time window.
   */
  coreEngineIdempotencyKey?: string | null
}

/**
 * How a side effect issued by this tool can be proven after a crash.
 *
 * `core_engine` — the mutation is routed through `coreEngine.execute`, so it lands as an
 *   `action_log` row and a journal lookup can decide it. `version_fenced` — the mutation is a
 *   direct database write guarded by an optimistic-concurrency token (the canonical task tools'
 *   `expected_task_updated_at` family): the write and the version bump commit in one transaction,
 *   so the current version plus an observable post-condition can decide it. `external` — the effect
 *   leaves the system (or leaves no decidable trace) and cannot be proven. `unknown` — not
 *   classified; treated exactly as `external`, because guessing wrong here means silently repeating
 *   a real-world side effect.
 *
 * The measured reason both reconcilable classes exist: only three canonical tool call sites route
 * through `coreEngine.execute` (`task_create`, its assignment repair, and `chat_message_create`).
 * Every other mutating canonical tool writes directly and is fenced by a version token instead, so
 * a journal-only reconciler would send almost every interrupted step to a human. Recorded as a
 * spec C1 amendment: "reconcile via the tool class's landing evidence".
 *
 * This is a separate axis from `CanonicalAgentToolMetadata` because that type carries no field that
 * discriminates it: side-effectful canonical tools declare `concurrency_class: 'mutation'` or,
 * when their writes are independent of each other, `'independent_write'`, so the existing metadata
 * cannot tell a CoreEngine-backed write from an external one. The caller
 * supplies the classification explicitly rather than having it inferred from a proxy that does not
 * actually mean what it would be read to mean.
 */
export type StepSideEffectReconciliation = 'core_engine' | 'version_fenced' | 'external' | 'unknown'

/** The tool facts the decision table consumes. */
export interface StepRecoveryToolMetadata {
  idempotent: boolean
  sideEffects: boolean
  reconciliation: StepSideEffectReconciliation
}

/**
 * Metadata for a tool key, or `null` when the tool is unknown to this runtime. A `null` lookup is
 * not an error: it is resolved to the safest row of the table (side-effectful, external).
 */
export type StepRecoveryToolMetadataLookup = (toolKey: string) => StepRecoveryToolMetadata | null

/** Result of asking the action log whether a step's write already landed. */
export type StepReconciliationOutcome =
  /**
   * `actionLogId` is null when the landing was proven without a journal row — the version-fenced
   * reconcilers prove it from the fence and an observable post-condition, and there is no journal
   * id to record. It is not an error, and it must not be rendered as one.
   */
  | { kind: 'landed'; actionLogId: string | null; resultJson?: unknown }
  | { kind: 'not_found' }
  | { kind: 'in_progress'; actionLogId: string }
  | { kind: 'unsupported'; reason?: string }

/**
 * Injected "did this write land?" port.
 *
 * The idempotency key is intentionally NOT computed here. Canonical tools derive their keys per
 * call site (content-addressed sha256 over the normalized business payload in `taskTools.ts` and
 * `chatTools.ts`), and the `action_log` uniqueness identity is the triple
 * `(tenant_id, source, idempotency_key)` whose `source` can be rewritten before insert. Key
 * derivation and source handling therefore belong to the adapter, which owns those details; this
 * service only consumes the verdict.
 */
export interface StepSideEffectReconciler {
  reconcile(input: {
    tenantId: string
    step: DurableStepRecord
  }): Promise<StepReconciliationOutcome>
}

/** Typed error handed to model history and to the ask-human flow when a side effect is unprovable. */
export interface SideEffectUnknownError {
  schema: typeof SIDE_EFFECT_UNKNOWN_SCHEMA
  error_code: 'SIDE_EFFECT_UNKNOWN'
  step_id: string
  tool_call_id: string
  tool_key: string
  attempt: number
  cause:
    | 'external_side_effect'
    | 'unclassified_side_effect'
    | 'reconciliation_unsupported'
    | 'reconciliation_in_progress'
    | 'reconciliation_failed'
  what_went_wrong: string
  corrective_action: string
  retryable_by_agent: false
  ask_human: {
    question: string
    options: readonly ['confirm_completed', 'confirm_not_executed']
  }
}

/**
 * A retry/re-execution verdict is not itself an executor. Until an owner can continue the exact
 * persisted run + tool_call_id, recovery must close the step visibly instead of starting a new run
 * and hoping the model recreates the same call.
 */
export interface StepContinuationUnavailableError {
  schema: typeof STEP_CONTINUATION_UNAVAILABLE_SCHEMA
  error_code: 'STEP_CONTINUATION_UNAVAILABLE'
  step_id: string
  tool_call_id: string
  tool_key: string
  attempt: number
  requested_action: 'retry' | 'reexecute'
  what_went_wrong: string
  corrective_action: string
  retryable_by_agent: false
}

export type StepSkipReason =
  | 'already_completed'
  | 'failed_not_retryable'
  | 'retry_budget_exhausted'
  | 'reconciled_landed'

/**
 * The six rows of the decision table, expressed as five verdicts.
 *
 * The "failed / not retryable → surface as typed error to model" row maps to `skip`: in execution
 * terms it is the same action as the completed row — do not run the tool, replay the recorded
 * outcome into model history — and differs only in which outcome is replayed. `skip` therefore
 * carries `surfacedError` so the caller can tell the two apart without a sixth verdict.
 */
export type StepRecoveryVerdict =
  | {
      kind: 'skip'
      reason: StepSkipReason
      /** Recorded tool error to replay into model history, when the skip is a failure. */
      surfacedError?: Record<string, unknown>
      /** Action log row proving the write landed, when the skip follows reconciliation. */
      actionLogId?: string
    }
  | { kind: 'retry'; nextAttempt: number }
  | { kind: 'reexecute'; nextAttempt: number; reuseIdempotencyKey: boolean }
  | { kind: 'reconcile_then'; onLanded: 'skip'; onMissing: 'reexecute' }
  | { kind: 'stop_side_effect_unknown'; error: SideEffectUnknownError }
  | { kind: 'stop_continuation_unavailable'; error: StepContinuationUnavailableError }

export interface StepRecoveryDecision {
  stepId: string
  stepIndex: number
  toolKey: string
  toolCallId: string
  verdict: StepRecoveryVerdict
}

export interface StepRecoveryOptions {
  /**
   * Total executions allowed per logical step, counting the first. `attempt` reaching this value
   * means the budget is spent, so a further `retry` or `reexecute` is refused.
   */
  maxAttempts: number
}

export const DEFAULT_STEP_RECOVERY_OPTIONS: StepRecoveryOptions = {
  maxAttempts: 3,
}

/** Safest metadata: side-effectful, non-idempotent, unprovable. Used when a tool is unknown. */
export const SAFEST_STEP_RECOVERY_TOOL_METADATA: StepRecoveryToolMetadata = {
  idempotent: false,
  sideEffects: true,
  reconciliation: 'unknown',
}

/**
 * Builds the recovery view of a canonical tool's metadata.
 *
 * `coreEngineBackedToolKeys` must be supplied by the caller; it cannot be derived, per the note on
 * `StepSideEffectReconciliation`. Anything side-effectful and not named there stays `unknown`, and
 * `unknown` is handled as `external` — so forgetting a tool costs an unnecessary human question,
 * never a silently repeated write.
 */
export function deriveStepRecoveryToolMetadata(
  metadata: { idempotent: boolean; side_effects: boolean } | null | undefined,
  options: {
    coreEngineBackedToolKeys?: ReadonlySet<string>
    versionFencedToolKeys?: ReadonlySet<string>
    toolKey: string
  }
): StepRecoveryToolMetadata {
  if (!metadata) return SAFEST_STEP_RECOVERY_TOOL_METADATA
  if (!metadata.side_effects) {
    return { idempotent: metadata.idempotent, sideEffects: false, reconciliation: 'core_engine' }
  }
  const reconciliation: StepSideEffectReconciliation = options.coreEngineBackedToolKeys?.has(
    options.toolKey
  )
    ? 'core_engine'
    : options.versionFencedToolKeys?.has(options.toolKey)
      ? 'version_fenced'
      : 'unknown'
  return { idempotent: metadata.idempotent, sideEffects: true, reconciliation }
}

/**
 * Identity of a step's input across attempts. Key order is normalized so that two structurally
 * equal payloads hash equally regardless of how they were built.
 */
export function computeStepInputHash(normalizedInput: unknown): string {
  return createHash('sha256').update(stableStringify(normalizedInput)).digest('hex')
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

function isRuntimeRetryable(errorJson: Record<string, unknown> | null): boolean {
  return errorJson?.runtime_retryable === true
}

function budgetSpent(step: DurableStepRecord, options: StepRecoveryOptions): boolean {
  return step.attempt >= options.maxAttempts
}

export function sideEffectUnknownError(
  step: DurableStepRecord,
  cause: SideEffectUnknownError['cause']
): SideEffectUnknownError {
  const whatWentWrong: Record<SideEffectUnknownError['cause'], string> = {
    external_side_effect: `Step ${step.stepIndex} called ${step.toolKey}, which causes an effect outside this system, and the run stopped before the outcome was recorded.`,
    unclassified_side_effect: `Step ${step.stepIndex} called ${step.toolKey}, whose side effect has no known way to be proven, and the run stopped before the outcome was recorded.`,
    reconciliation_unsupported: `Step ${step.stepIndex} called ${step.toolKey}, and the action log cannot answer whether its write landed.`,
    reconciliation_in_progress: `Step ${step.stepIndex} called ${step.toolKey}, and its write is still recorded as in progress, so it can be neither confirmed nor ruled out.`,
    reconciliation_failed: `Step ${step.stepIndex} called ${step.toolKey}, and the attempt to check whether its write landed did not succeed.`,
  }
  return {
    schema: SIDE_EFFECT_UNKNOWN_SCHEMA,
    error_code: 'SIDE_EFFECT_UNKNOWN',
    step_id: step.id,
    tool_call_id: step.toolCallId,
    tool_key: step.toolKey,
    attempt: step.attempt,
    cause,
    what_went_wrong: whatWentWrong[cause],
    corrective_action:
      'Do not repeat this call. Ask the human to confirm whether it already took effect, then continue from their answer.',
    retryable_by_agent: false,
    ask_human: {
      question: `Did "${step.toolKey}" already take effect before the run was interrupted?`,
      options: ['confirm_completed', 'confirm_not_executed'],
    },
  }
}

/**
 * The decision table itself: pure, synchronous, total.
 *
 * Row order is load-bearing. `completed` is checked before everything, and `idempotent: true` is
 * checked before the side-effectful rows — six canonical tools declare both `idempotent: true` and
 * `side_effects: true`, and for those the idempotent row wins, because a same-key re-execution of an
 * idempotent tool is by definition safe.
 */
export function decideStepRecovery(
  step: DurableStepRecord,
  metadata: StepRecoveryToolMetadata | null,
  options: StepRecoveryOptions = DEFAULT_STEP_RECOVERY_OPTIONS
): StepRecoveryVerdict {
  const tool = metadata ?? SAFEST_STEP_RECOVERY_TOOL_METADATA

  // Row 1 — completed / any: skip, never re-execute.
  if (step.status === 'completed') {
    return { kind: 'skip', reason: 'already_completed' }
  }

  // Rows 2 and 3 — failed.
  if (step.status === 'failed') {
    if (!isRuntimeRetryable(step.errorJson)) {
      // Row 3 — not retryable: surface the recorded error to the model instead of re-running.
      return {
        kind: 'skip',
        reason: 'failed_not_retryable',
        surfacedError: step.errorJson ?? undefined,
      }
    }
    // Row 2 — runtime_retryable: retry, bounded.
    if (budgetSpent(step, options)) {
      return {
        kind: 'skip',
        reason: 'retry_budget_exhausted',
        surfacedError: step.errorJson ?? undefined,
      }
    }
    return { kind: 'retry', nextAttempt: step.attempt + 1 }
  }

  // Rows 4 to 6 — running / unknown.
  // Row 4 — idempotent: re-execute under the same idempotency key.
  if (tool.idempotent) {
    if (budgetSpent(step, options)) {
      return {
        kind: 'skip',
        reason: 'retry_budget_exhausted',
        surfacedError: step.errorJson ?? undefined,
      }
    }
    return { kind: 'reexecute', nextAttempt: step.attempt + 1, reuseIdempotencyKey: true }
  }

  // A non-idempotent step with no side effects has nothing to prove; re-running only costs work.
  if (!tool.sideEffects) {
    if (budgetSpent(step, options)) {
      return {
        kind: 'skip',
        reason: 'retry_budget_exhausted',
        surfacedError: step.errorJson ?? undefined,
      }
    }
    return { kind: 'reexecute', nextAttempt: step.attempt + 1, reuseIdempotencyKey: true }
  }

  // Row 5 — side-effectful with decidable landing evidence (CoreEngine journal, or a version fence
  // committed with the write): reconcile, then skip or re-execute per result.
  if (tool.reconciliation === 'core_engine' || tool.reconciliation === 'version_fenced') {
    return { kind: 'reconcile_then', onLanded: 'skip', onMissing: 'reexecute' }
  }

  // Row 6 — side-effectful, external or unclassified: stop and ask. Never blind-retry.
  return {
    kind: 'stop_side_effect_unknown',
    error: sideEffectUnknownError(
      step,
      tool.reconciliation === 'external' ? 'external_side_effect' : 'unclassified_side_effect'
    ),
  }
}

export interface StepRecoveryPlan {
  schema: typeof STEP_RECOVERY_SCHEMA
  runId: string
  decisions: StepRecoveryDecision[]
  /** True when at least one step needs a human before the run may continue. */
  blocked: boolean
  sideEffectUnknownErrors: SideEffectUnknownError[]
  continuationUnavailableErrors: StepContinuationUnavailableError[]
}

export function stepContinuationUnavailableError(
  step: DurableStepRecord,
  requestedAction: StepContinuationUnavailableError['requested_action']
): StepContinuationUnavailableError {
  return {
    schema: STEP_CONTINUATION_UNAVAILABLE_SCHEMA,
    error_code: 'STEP_CONTINUATION_UNAVAILABLE',
    step_id: step.id,
    tool_call_id: step.toolCallId,
    tool_key: step.toolKey,
    attempt: step.attempt,
    requested_action: requestedAction,
    what_went_wrong: `Recovery decided that ${step.toolKey} should ${requestedAction}, but this runtime has no executor that can continue the exact persisted run and tool_call_id.`,
    corrective_action:
      'Keep this run terminal. Add an exact-run continuation owner before enabling automatic step retry or re-execution.',
    retryable_by_agent: false,
  }
}

export interface StepRecoveryServiceDependencies {
  toolMetadata: StepRecoveryToolMetadataLookup
  reconciler: StepSideEffectReconciler
  options?: Partial<StepRecoveryOptions>
}

export class StepRecoveryService {
  private readonly options: StepRecoveryOptions

  constructor(private readonly dependencies: StepRecoveryServiceDependencies) {
    this.options = { ...DEFAULT_STEP_RECOVERY_OPTIONS, ...dependencies.options }
    if (!Number.isSafeInteger(this.options.maxAttempts) || this.options.maxAttempts < 1) {
      throw new Error('Step recovery maxAttempts must be a positive integer.')
    }
  }

  /** Applies the decision table without consulting the action log. */
  decide(step: DurableStepRecord): StepRecoveryVerdict {
    return decideStepRecovery(step, this.dependencies.toolMetadata(step.toolKey), this.options)
  }

  /**
   * Applies the decision table and resolves a `reconcile_then` verdict into its final form by
   * asking the action log. A reconciler that cannot answer — unsupported, still in progress, or
   * throwing — yields `stop_side_effect_unknown`, never a blind retry.
   */
  async resolve(input: {
    tenantId: string
    step: DurableStepRecord
  }): Promise<StepRecoveryVerdict> {
    const verdict = this.decide(input.step)
    if (verdict.kind !== 'reconcile_then') return verdict

    let outcome: StepReconciliationOutcome
    try {
      outcome = await this.dependencies.reconciler.reconcile(input)
    } catch {
      return {
        kind: 'stop_side_effect_unknown',
        error: sideEffectUnknownError(input.step, 'reconciliation_failed'),
      }
    }

    switch (outcome.kind) {
      case 'landed':
        // The write is proven. Skipping here must NOT increment attempt: nothing re-executed.
        return {
          kind: 'skip',
          reason: 'reconciled_landed',
          ...(outcome.actionLogId ? { actionLogId: outcome.actionLogId } : {}),
        }
      case 'not_found':
        if (budgetSpent(input.step, this.options)) {
          return {
            kind: 'skip',
            reason: 'retry_budget_exhausted',
            surfacedError: input.step.errorJson ?? undefined,
          }
        }
        return {
          kind: 'reexecute',
          nextAttempt: input.step.attempt + 1,
          reuseIdempotencyKey: true,
        }
      case 'in_progress':
        return {
          kind: 'stop_side_effect_unknown',
          error: sideEffectUnknownError(input.step, 'reconciliation_in_progress'),
        }
      case 'unsupported':
      default:
        return {
          kind: 'stop_side_effect_unknown',
          error: sideEffectUnknownError(input.step, 'reconciliation_unsupported'),
        }
    }
  }

  /** Resolves every step of an interrupted run, in step order. */
  async plan(input: {
    tenantId: string
    runId: string
    steps: readonly DurableStepRecord[]
  }): Promise<StepRecoveryPlan> {
    const ordered = [...input.steps].sort(
      (left, right) => left.stepIndex - right.stepIndex || left.id.localeCompare(right.id)
    )
    const decisions: StepRecoveryDecision[] = []
    const sideEffectUnknownErrors: SideEffectUnknownError[] = []
    const continuationUnavailableErrors: StepContinuationUnavailableError[] = []
    for (const step of ordered) {
      const resolvedVerdict = await this.resolve({ tenantId: input.tenantId, step })
      const verdict: StepRecoveryVerdict =
        resolvedVerdict.kind === 'retry' || resolvedVerdict.kind === 'reexecute'
          ? {
              kind: 'stop_continuation_unavailable',
              error: stepContinuationUnavailableError(step, resolvedVerdict.kind),
            }
          : resolvedVerdict
      if (verdict.kind === 'stop_side_effect_unknown') {
        sideEffectUnknownErrors.push(verdict.error)
      }
      if (verdict.kind === 'stop_continuation_unavailable') {
        continuationUnavailableErrors.push(verdict.error)
      }
      decisions.push({
        stepId: step.id,
        stepIndex: step.stepIndex,
        toolKey: step.toolKey,
        toolCallId: step.toolCallId,
        verdict,
      })
    }
    return {
      schema: STEP_RECOVERY_SCHEMA,
      runId: input.runId,
      decisions,
      blocked: sideEffectUnknownErrors.length > 0 || continuationUnavailableErrors.length > 0,
      sideEffectUnknownErrors,
      continuationUnavailableErrors,
    }
  }
}

/**
 * Bounded model-context rendering of a blocked recovery, for injection into model history next to
 * the ask-human turn.
 */
export function compactSideEffectUnknownForModel(
  errors: readonly SideEffectUnknownError[]
): string | null {
  if (errors.length === 0) return null
  return [
    `Recovery stopped (${SIDE_EFFECT_UNKNOWN_SCHEMA}):`,
    ...errors.map(
      (error) => `- ${error.tool_key} (step ${error.step_id}): ${error.what_went_wrong}`
    ),
    'Do not repeat these calls. Confirm with the human whether they already took effect.',
  ]
    .join('\n')
    .slice(0, 4_000)
}
