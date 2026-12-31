import type { WorkPlannerRunStatus } from './types'

export const WORKPLANNER_RUNTIME_HEALTH_VERSION = 'sara.workplanner.runtime-health.v1'

export type WorkPlannerRuntimeClassification = 'active' | 'stale' | 'blocked' | 'terminal'
export type WorkPlannerLifecycleState = 'active' | 'blocked' | 'terminal'
export type WorkPlannerTechnicalLivenessState =
  | 'live'
  | 'stale'
  | 'unknown'
  | 'idle'
  | 'not_applicable'
export type WorkPlannerUpdatedAtState = 'fresh' | 'stale' | 'missing' | 'invalid' | 'not_applicable'
export type WorkPlannerLeaseState =
  | 'active'
  | 'expired'
  | 'absent'
  | 'incomplete'
  | 'not_applicable'
export type WorkPlannerSemanticFreshnessState =
  | 'fresh'
  | 'stale'
  | 'not_started'
  | 'paused'
  | 'unknown'
  | 'not_applicable'
export type WorkPlannerSemanticBaseline =
  | 'semantic_progress_at'
  | 'started_at'
  | 'created_at'
  | null
export type WorkPlannerBlocker = 'user_input' | 'background_dependency' | null

export type WorkPlannerRecoveryCode =
  | 'await_user_input'
  | 'monitor_background_dependency'
  | 'inspect_background_dependency'
  | 'await_cancellation_acknowledgement'
  | 'finalize_cancellation'
  | 'recover_lease'
  | 'requeue_run'
  | 'inspect_runtime_state'
  | 'inspect_semantic_stall'
  | 'inspect_progress_telemetry'

export interface WorkPlannerRuntimeHealthPolicy {
  technical_stale_after_ms: number
  semantic_stale_after_ms: number
  semantic_start_grace_ms: number
  clock_skew_tolerance_ms: number
}

export interface WorkPlannerRuntimeHealthInput {
  status: WorkPlannerRunStatus
  updated_at?: Date | string | number | null
  semantic_progress_at?: Date | string | number | null
  lease_owner?: string | null
  lease_until?: Date | string | number | null
  started_at?: Date | string | number | null
  created_at?: Date | string | number | null
  now?: Date | string | number
  policy?: Partial<WorkPlannerRuntimeHealthPolicy>
}

export interface WorkPlannerRecoveryRecommendation {
  code: WorkPlannerRecoveryCode
  priority: 'low' | 'medium' | 'high' | 'critical'
  safe_to_automate: boolean
  reason: string
}

export interface WorkPlannerRuntimeHealth {
  version: typeof WORKPLANNER_RUNTIME_HEALTH_VERSION
  status: WorkPlannerRunStatus
  classification: WorkPlannerRuntimeClassification
  lifecycle_state: WorkPlannerLifecycleState
  blocker: WorkPlannerBlocker
  stale: boolean
  technical_liveness: {
    state: WorkPlannerTechnicalLivenessState
    updated_at_state: WorkPlannerUpdatedAtState
    updated_at_age_ms: number | null
    lease_state: WorkPlannerLeaseState
    lease_remaining_ms: number | null
    reasons: string[]
  }
  semantic_progress: {
    state: WorkPlannerSemanticFreshnessState
    baseline: WorkPlannerSemanticBaseline
    baseline_at: string | null
    age_ms: number | null
    reasons: string[]
  }
  recovery_recommendations: WorkPlannerRecoveryRecommendation[]
}

export const DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY: Readonly<WorkPlannerRuntimeHealthPolicy> =
  Object.freeze({
    technical_stale_after_ms: 60_000,
    semantic_stale_after_ms: 120_000,
    semantic_start_grace_ms: 120_000,
    clock_skew_tolerance_ms: 5_000,
  })

const TERMINAL_STATUSES = new Set<WorkPlannerRunStatus>([
  'partial',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
])

const BLOCKED_STATUSES = new Map<WorkPlannerRunStatus, Exclude<WorkPlannerBlocker, null>>([
  ['waiting_for_user', 'user_input'],
  ['waiting_for_background', 'background_dependency'],
])

const PRIORITY_ORDER: Record<WorkPlannerRecoveryRecommendation['priority'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
}

interface ParsedTimestamp {
  state: 'valid' | 'missing' | 'invalid'
  value: Date | null
}

function parseTimestamp(value: Date | string | number | null | undefined): ParsedTimestamp {
  if (value === null || value === undefined || value === '') {
    return { state: 'missing', value: null }
  }
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (Number.isNaN(parsed.getTime())) return { state: 'invalid', value: null }
  return { state: 'valid', value: parsed }
}

function resolvePolicy(
  override: Partial<WorkPlannerRuntimeHealthPolicy> | undefined
): WorkPlannerRuntimeHealthPolicy {
  const policy = { ...DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY, ...override }
  for (const [key, value] of Object.entries(policy)) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `WorkPlanner runtime health policy ${key} must be a finite non-negative number.`
      )
    }
  }
  return policy
}

function ageMs(timestamp: Date, now: Date, clockSkewToleranceMs: number): number | null {
  const age = now.getTime() - timestamp.getTime()
  if (age < -clockSkewToleranceMs) return null
  return Math.max(age, 0)
}

function classifyLease(
  leaseOwner: string | null | undefined,
  leaseUntilInput: WorkPlannerRuntimeHealthInput['lease_until'],
  now: Date,
  clockSkewToleranceMs: number,
  terminal: boolean
): { state: WorkPlannerLeaseState; remainingMs: number | null; reasons: string[] } {
  if (terminal) {
    return { state: 'not_applicable', remainingMs: null, reasons: [] }
  }

  const ownerPresent = typeof leaseOwner === 'string' && leaseOwner.trim().length > 0
  const leaseUntil = parseTimestamp(leaseUntilInput)
  if (!ownerPresent && leaseUntil.state === 'missing') {
    return { state: 'absent', remainingMs: null, reasons: ['No worker lease is recorded.'] }
  }
  if (!ownerPresent || leaseUntil.state !== 'valid' || !leaseUntil.value) {
    return {
      state: 'incomplete',
      remainingMs: null,
      reasons: ['The worker lease is incomplete or invalid.'],
    }
  }

  const remainingMs = leaseUntil.value.getTime() - now.getTime()
  if (remainingMs >= -clockSkewToleranceMs) {
    return {
      state: 'active',
      remainingMs: Math.max(remainingMs, 0),
      reasons: ['A worker lease is active.'],
    }
  }
  return {
    state: 'expired',
    remainingMs,
    reasons: ['The worker lease has expired.'],
  }
}

function classifyTechnicalLiveness(input: {
  terminal: boolean
  intentionallyIdle: boolean
  updatedAt: ParsedTimestamp
  lease: ReturnType<typeof classifyLease>
  now: Date
  policy: WorkPlannerRuntimeHealthPolicy
}): WorkPlannerRuntimeHealth['technical_liveness'] {
  if (input.terminal) {
    return {
      state: 'not_applicable',
      updated_at_state: 'not_applicable',
      updated_at_age_ms: null,
      lease_state: 'not_applicable',
      lease_remaining_ms: null,
      reasons: ['Terminal runs do not require runtime liveness.'],
    }
  }

  let updatedAtState: WorkPlannerUpdatedAtState
  let updatedAtAgeMs: number | null = null
  if (input.updatedAt.state === 'missing') {
    updatedAtState = 'missing'
  } else if (input.updatedAt.state === 'invalid' || !input.updatedAt.value) {
    updatedAtState = 'invalid'
  } else {
    updatedAtAgeMs = ageMs(input.updatedAt.value, input.now, input.policy.clock_skew_tolerance_ms)
    updatedAtState =
      updatedAtAgeMs === null
        ? 'invalid'
        : updatedAtAgeMs <= input.policy.technical_stale_after_ms
          ? 'fresh'
          : 'stale'
  }

  const reasons = [...input.lease.reasons]
  if (input.intentionallyIdle) {
    reasons.push('The run is intentionally waiting and does not require an active worker lease.')
    return {
      state: 'idle',
      updated_at_state: updatedAtState,
      updated_at_age_ms: updatedAtAgeMs,
      lease_state: input.lease.state,
      lease_remaining_ms: input.lease.remainingMs,
      reasons,
    }
  }

  if (input.lease.state === 'active') {
    reasons.push('Technical liveness is proven by the active lease only.')
    return {
      state: 'live',
      updated_at_state: updatedAtState,
      updated_at_age_ms: updatedAtAgeMs,
      lease_state: input.lease.state,
      lease_remaining_ms: input.lease.remainingMs,
      reasons,
    }
  }
  if (input.lease.state === 'expired' || input.lease.state === 'incomplete') {
    reasons.push('The lease contract requires recovery before work can be trusted as active.')
    return {
      state: 'stale',
      updated_at_state: updatedAtState,
      updated_at_age_ms: updatedAtAgeMs,
      lease_state: input.lease.state,
      lease_remaining_ms: input.lease.remainingMs,
      reasons,
    }
  }
  if (updatedAtState === 'fresh') {
    reasons.push('Technical liveness is inferred from a recent runtime update.')
    return {
      state: 'live',
      updated_at_state: updatedAtState,
      updated_at_age_ms: updatedAtAgeMs,
      lease_state: input.lease.state,
      lease_remaining_ms: input.lease.remainingMs,
      reasons,
    }
  }
  if (updatedAtState === 'stale') {
    reasons.push('No active lease or recent runtime update proves liveness.')
    return {
      state: 'stale',
      updated_at_state: updatedAtState,
      updated_at_age_ms: updatedAtAgeMs,
      lease_state: input.lease.state,
      lease_remaining_ms: input.lease.remainingMs,
      reasons,
    }
  }
  reasons.push('Runtime liveness cannot be determined from the available telemetry.')
  return {
    state: 'unknown',
    updated_at_state: updatedAtState,
    updated_at_age_ms: updatedAtAgeMs,
    lease_state: input.lease.state,
    lease_remaining_ms: input.lease.remainingMs,
    reasons,
  }
}

function classifySemanticProgress(input: {
  terminal: boolean
  blocker: WorkPlannerBlocker
  semanticProgressAt: ParsedTimestamp
  startedAt: ParsedTimestamp
  createdAt: ParsedTimestamp
  now: Date
  policy: WorkPlannerRuntimeHealthPolicy
}): WorkPlannerRuntimeHealth['semantic_progress'] {
  if (input.terminal) {
    return {
      state: 'not_applicable',
      baseline: null,
      baseline_at: null,
      age_ms: null,
      reasons: ['Terminal runs do not require additional semantic progress.'],
    }
  }

  const semanticTimestamp = input.semanticProgressAt
  if (semanticTimestamp.state === 'invalid') {
    return {
      state: 'unknown',
      baseline: 'semantic_progress_at',
      baseline_at: null,
      age_ms: null,
      reasons: ['The semantic progress timestamp is invalid.'],
    }
  }

  if (semanticTimestamp.state === 'valid' && semanticTimestamp.value) {
    const age = ageMs(semanticTimestamp.value, input.now, input.policy.clock_skew_tolerance_ms)
    if (age === null) {
      return {
        state: 'unknown',
        baseline: 'semantic_progress_at',
        baseline_at: semanticTimestamp.value.toISOString(),
        age_ms: null,
        reasons: ['The semantic progress timestamp is beyond the allowed clock skew.'],
      }
    }
    if (input.blocker === 'user_input') {
      return {
        state: 'paused',
        baseline: 'semantic_progress_at',
        baseline_at: semanticTimestamp.value.toISOString(),
        age_ms: age,
        reasons: ['Semantic progress is intentionally paused while user input is required.'],
      }
    }
    return {
      state: age <= input.policy.semantic_stale_after_ms ? 'fresh' : 'stale',
      baseline: 'semantic_progress_at',
      baseline_at: semanticTimestamp.value.toISOString(),
      age_ms: age,
      reasons: [
        age <= input.policy.semantic_stale_after_ms
          ? 'A recent semantic progress event is recorded.'
          : 'No semantic progress event occurred within the configured freshness window.',
      ],
    }
  }

  const baseline =
    input.startedAt.state === 'valid' && input.startedAt.value
      ? ({ name: 'started_at', value: input.startedAt.value } as const)
      : input.createdAt.state === 'valid' && input.createdAt.value
        ? ({ name: 'created_at', value: input.createdAt.value } as const)
        : null

  if (input.blocker === 'user_input') {
    return {
      state: 'paused',
      baseline: baseline?.name ?? null,
      baseline_at: baseline?.value.toISOString() ?? null,
      age_ms: baseline
        ? ageMs(baseline.value, input.now, input.policy.clock_skew_tolerance_ms)
        : null,
      reasons: ['Semantic progress is intentionally paused while user input is required.'],
    }
  }
  if (!baseline) {
    return {
      state: 'unknown',
      baseline: null,
      baseline_at: null,
      age_ms: null,
      reasons: [
        'No semantic progress, start, or creation timestamp is available. Runtime updates and leases are not semantic progress.',
      ],
    }
  }

  const age = ageMs(baseline.value, input.now, input.policy.clock_skew_tolerance_ms)
  if (age === null) {
    return {
      state: 'unknown',
      baseline: baseline.name,
      baseline_at: baseline.value.toISOString(),
      age_ms: null,
      reasons: ['The semantic start baseline is beyond the allowed clock skew.'],
    }
  }
  return {
    state: age <= input.policy.semantic_start_grace_ms ? 'not_started' : 'stale',
    baseline: baseline.name,
    baseline_at: baseline.value.toISOString(),
    age_ms: age,
    reasons: [
      age <= input.policy.semantic_start_grace_ms
        ? 'No semantic progress is recorded yet, but the run remains within its start grace period.'
        : 'No semantic progress was recorded before the semantic start grace period expired.',
      'Runtime updates and lease activity were not used as semantic progress.',
    ],
  }
}

function recommendations(input: {
  status: WorkPlannerRunStatus
  blocker: WorkPlannerBlocker
  technical: WorkPlannerRuntimeHealth['technical_liveness']
  semantic: WorkPlannerRuntimeHealth['semantic_progress']
}): WorkPlannerRecoveryRecommendation[] {
  if (TERMINAL_STATUSES.has(input.status)) return []

  const output: WorkPlannerRecoveryRecommendation[] = []
  const add = (recommendation: WorkPlannerRecoveryRecommendation) => {
    if (!output.some((item) => item.code === recommendation.code)) output.push(recommendation)
  }

  if (input.blocker === 'user_input') {
    add({
      code: 'await_user_input',
      priority: 'low',
      safe_to_automate: false,
      reason: 'Resume the durable run only after the requested user input is available.',
    })
  }

  if (input.blocker === 'background_dependency') {
    add(
      input.semantic.state === 'stale'
        ? {
            code: 'inspect_background_dependency',
            priority: 'high',
            safe_to_automate: false,
            reason:
              'The background dependency has not produced semantic progress within the configured window.',
          }
        : {
            code: 'monitor_background_dependency',
            priority: 'low',
            safe_to_automate: false,
            reason: 'The durable run is waiting for a declared background dependency.',
          }
    )
  }

  if (input.status === 'cancel_requested') {
    add(
      input.technical.state === 'stale' || input.semantic.state === 'stale'
        ? {
            code: 'finalize_cancellation',
            priority: 'critical',
            safe_to_automate: true,
            reason: 'Cancellation is pending and the run is no longer making reliable progress.',
          }
        : {
            code: 'await_cancellation_acknowledgement',
            priority: 'low',
            safe_to_automate: false,
            reason:
              'Cancellation has been requested and the active runtime may still acknowledge it.',
          }
    )
    return output
  }

  if (input.technical.lease_state === 'expired' || input.technical.lease_state === 'incomplete') {
    add({
      code: 'recover_lease',
      priority: 'high',
      safe_to_automate: true,
      reason: 'Clear or reclaim the invalid worker lease through the idempotent recovery path.',
    })
  } else if (input.technical.state === 'stale') {
    add({
      code: 'requeue_run',
      priority: 'high',
      safe_to_automate: true,
      reason: 'Requeue the durable run using its deterministic identity and persisted node state.',
    })
  } else if (input.technical.state === 'unknown') {
    add({
      code: 'inspect_runtime_state',
      priority: 'medium',
      safe_to_automate: false,
      reason: 'Runtime telemetry is insufficient to prove liveness or safely choose recovery.',
    })
  }

  if (input.semantic.state === 'stale' && input.blocker !== 'background_dependency') {
    add({
      code: 'inspect_semantic_stall',
      priority: 'high',
      safe_to_automate: false,
      reason:
        'Inspect the current node or dependency because technical liveness does not prove semantic progress.',
    })
  } else if (input.semantic.state === 'unknown') {
    add({
      code: 'inspect_progress_telemetry',
      priority: 'medium',
      safe_to_automate: false,
      reason: 'Semantic-progress telemetry is missing or invalid.',
    })
  }

  return output.sort(
    (left, right) => PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
  )
}

export function classifyWorkPlannerRuntimeHealth(
  input: WorkPlannerRuntimeHealthInput
): WorkPlannerRuntimeHealth {
  const policy = resolvePolicy(input.policy)
  const now = parseTimestamp(input.now ?? new Date())
  if (now.state !== 'valid' || !now.value) {
    throw new RangeError('WorkPlanner runtime health requires a valid current time.')
  }

  const terminal = TERMINAL_STATUSES.has(input.status)
  const blocker = BLOCKED_STATUSES.get(input.status) ?? null
  const intentionallyIdle = blocker !== null
  const lease = classifyLease(
    input.lease_owner,
    input.lease_until,
    now.value,
    policy.clock_skew_tolerance_ms,
    terminal
  )
  const technical = classifyTechnicalLiveness({
    terminal,
    intentionallyIdle,
    updatedAt: parseTimestamp(input.updated_at),
    lease,
    now: now.value,
    policy,
  })
  const semantic = classifySemanticProgress({
    terminal,
    blocker,
    semanticProgressAt: parseTimestamp(input.semantic_progress_at),
    startedAt: parseTimestamp(input.started_at),
    createdAt: parseTimestamp(input.created_at),
    now: now.value,
    policy,
  })
  const stale = technical.state === 'stale' || semantic.state === 'stale'
  const lifecycleState: WorkPlannerLifecycleState = terminal
    ? 'terminal'
    : blocker
      ? 'blocked'
      : 'active'
  const classification: WorkPlannerRuntimeClassification = terminal
    ? 'terminal'
    : stale
      ? 'stale'
      : blocker
        ? 'blocked'
        : 'active'

  return {
    version: WORKPLANNER_RUNTIME_HEALTH_VERSION,
    status: input.status,
    classification,
    lifecycle_state: lifecycleState,
    blocker,
    stale,
    technical_liveness: technical,
    semantic_progress: semantic,
    recovery_recommendations: recommendations({
      status: input.status,
      blocker,
      technical,
      semantic,
    }),
  }
}
