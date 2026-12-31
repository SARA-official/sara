import type { SharedWorkRef, SharedWorkTaskSnapshot } from './contracts'

export const SHARED_WORK_RESPONSIBILITY_VERSION = 'shared_work_responsibility.v1' as const
export const TASK_LIVENESS_VERSION = 'task_liveness.v1' as const

const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const COORDINATION_REF = /^[a-z][a-z0-9_]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const SHARED_WORK_EVIDENCE_KINDS = new Set([
  'claim_dispatch',
  'monitor',
  'decision',
  'blocker',
  'deliberate_park',
  'recovery',
])

export interface SharedWorkResponsibilityMandate {
  readonly schemaVersion: typeof SHARED_WORK_RESPONSIBILITY_VERSION
  readonly tenantId: string
  readonly responsibilityRef: `responsibility:${string}`
  readonly responsibleEmployeeId: string
  readonly mandateVersion: number
  readonly scope: {
    readonly kind: 'task'
    readonly taskRef: SharedWorkRef
  }
}

export type SharedWorkLivenessEvidence =
  | {
      readonly kind: 'claim_dispatch' | 'monitor' | 'decision' | 'blocker' | 'recovery'
      readonly tenantId: string
      readonly taskRef: SharedWorkRef
      readonly responsibilityRef: `responsibility:${string}`
      readonly mandateVersion: number
      readonly ref: `${string}:${string}`
    }
  | {
      readonly kind: 'deliberate_park'
      readonly tenantId: string
      readonly taskRef: SharedWorkRef
      readonly responsibilityRef: `responsibility:${string}`
      readonly mandateVersion: number
      readonly ref: `${string}:${string}`
      readonly reasonRef: `${string}:${string}`
      readonly reevaluateAt: string
    }

export interface SharedWorkResponsibilityBinding {
  readonly mandate: SharedWorkResponsibilityMandate
  /** Version the caller resolved from the current shared-work authority. */
  readonly expectedMandateVersion: number
  readonly task: SharedWorkTaskSnapshot
  /** Current evidence from existing owners; this contract does not persist or schedule it. */
  readonly evidence: readonly SharedWorkLivenessEvidence[]
}

export type TaskLivenessEvidenceKind =
  | 'active_run'
  | 'durable_queue'
  | 'claim_dispatch'
  | 'typed_wait'
  | 'monitor'
  | 'decision'
  | 'blocker'
  | 'deliberate_park'
  | 'recovery'

export type TaskLivenessEvidence =
  | {
      readonly kind: Exclude<TaskLivenessEvidenceKind, 'deliberate_park'>
      readonly ref: `${string}:${string}`
      readonly reasonRef: null
      readonly reevaluateAt: null
    }
  | {
      readonly kind: 'deliberate_park'
      readonly ref: `${string}:${string}`
      readonly reasonRef: `${string}:${string}`
      readonly reevaluateAt: string
    }

export type TaskLivenessState = 'terminal' | 'live' | 'waiting' | 'blocked' | 'parked' | 'stranded'

export interface TaskLivenessProjection {
  readonly schemaVersion: typeof TASK_LIVENESS_VERSION
  readonly tenantId: string
  readonly taskRef: SharedWorkRef
  readonly responsibilityRef: `responsibility:${string}`
  readonly responsibleEmployeeId: string
  readonly mandateVersion: number
  readonly observedAt: string
  readonly terminal: boolean
  readonly state: TaskLivenessState
  readonly evidence: readonly TaskLivenessEvidence[]
}

export class SharedWorkResponsibilityError extends Error {
  constructor(
    readonly code:
      | 'RESPONSIBILITY_MANDATE_MISSING'
      | 'RESPONSIBILITY_VERSION_INVALID'
      | 'RESPONSIBILITY_VERSION_STALE'
      | 'RESPONSIBILITY_TENANT_MISMATCH'
      | 'RESPONSIBILITY_SCOPE_MISMATCH'
      | 'RESPONSIBILITY_REF_INVALID'
      | 'RESPONSIBILITY_EVIDENCE_INVALID',
    message: string
  ) {
    super(message)
    this.name = 'SharedWorkResponsibilityError'
  }
}

export function assertSharedWorkRuntimeId(value: string, field: string): void {
  if (!RUNTIME_ID.test(value)) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_REF_INVALID',
      `${field} must be a bounded runtime identifier.`
    )
  }
}

function assertCoordinationRef(value: string, field: string): void {
  if (!COORDINATION_REF.test(value)) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_REF_INVALID',
      `${field} must be a bounded coordination reference.`
    )
  }
}

function assertCoordinationRefKind(value: string, kind: string, field: string): void {
  assertCoordinationRef(value, field)
  if (!value.startsWith(`${kind}:`)) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_REF_INVALID',
      `${field} must be a ${kind} reference.`
    )
  }
}

function assertPositiveVersion(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_VERSION_INVALID',
      `${field} must be a positive safe integer.`
    )
  }
}

/**
 * Validates one current responsibility binding before any runtime evidence is read.
 * The caller still owns authorization; this function only enforces correlation and freshness.
 */
export function assertSharedWorkResponsibilityBinding(
  binding: SharedWorkResponsibilityBinding,
  observedAt: Date
): void {
  if (Number.isNaN(observedAt.getTime())) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_EVIDENCE_INVALID',
      'Responsibility observation time must be valid.'
    )
  }
  const { mandate, task } = binding
  if (!mandate || mandate.schemaVersion !== SHARED_WORK_RESPONSIBILITY_VERSION) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_MANDATE_MISSING',
      'A versioned shared-work responsibility mandate is required.'
    )
  }
  assertSharedWorkRuntimeId(mandate.tenantId, 'mandate.tenantId')
  assertSharedWorkRuntimeId(mandate.responsibleEmployeeId, 'mandate.responsibleEmployeeId')
  assertCoordinationRefKind(
    mandate.responsibilityRef,
    'responsibility',
    'mandate.responsibilityRef'
  )
  assertCoordinationRefKind(mandate.scope?.taskRef ?? '', 'task', 'mandate.scope.taskRef')
  assertCoordinationRefKind(task?.taskRef ?? '', 'task', 'task.taskRef')
  assertPositiveVersion(mandate.mandateVersion, 'mandate.mandateVersion')
  assertPositiveVersion(binding.expectedMandateVersion, 'expectedMandateVersion')

  if (mandate.mandateVersion !== binding.expectedMandateVersion) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_VERSION_STALE',
      'The responsibility mandate is stale for the requested projection.'
    )
  }
  if (mandate.tenantId !== task.tenantId) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_TENANT_MISMATCH',
      'Responsibility mandate and task crossed tenants.'
    )
  }
  if (mandate.scope?.kind !== 'task' || mandate.scope.taskRef !== task.taskRef) {
    throw new SharedWorkResponsibilityError(
      'RESPONSIBILITY_SCOPE_MISMATCH',
      'Responsibility mandate does not cover the requested task.'
    )
  }

  for (const evidence of binding.evidence) {
    if (!SHARED_WORK_EVIDENCE_KINDS.has(evidence.kind)) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_EVIDENCE_INVALID',
        'Responsibility evidence has an unsupported kind.'
      )
    }
    assertCoordinationRef(evidence.ref, 'evidence.ref')
    if (
      evidence.tenantId !== mandate.tenantId ||
      evidence.taskRef !== mandate.scope.taskRef ||
      evidence.responsibilityRef !== mandate.responsibilityRef
    ) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_TENANT_MISMATCH',
        'Responsibility evidence crossed its tenant, task, or responsibility scope.'
      )
    }
    if (evidence.mandateVersion !== mandate.mandateVersion) {
      throw new SharedWorkResponsibilityError(
        'RESPONSIBILITY_VERSION_STALE',
        'Responsibility evidence was produced for a stale mandate version.'
      )
    }
    if (evidence.kind === 'deliberate_park') {
      assertCoordinationRef(evidence.reasonRef, 'evidence.reasonRef')
      const reevaluateAt = Date.parse(evidence.reevaluateAt)
      if (
        Number.isNaN(reevaluateAt) ||
        new Date(reevaluateAt).toISOString() !== evidence.reevaluateAt ||
        reevaluateAt <= observedAt.getTime()
      ) {
        throw new SharedWorkResponsibilityError(
          'RESPONSIBILITY_EVIDENCE_INVALID',
          'Deliberate park evidence requires a future canonical reevaluation timestamp.'
        )
      }
    }
  }
}

export function classifyTaskLiveness(
  terminal: boolean,
  evidence: readonly Pick<TaskLivenessEvidence, 'kind'>[]
): TaskLivenessState {
  if (terminal) return 'terminal'
  const kinds = new Set(evidence.map(({ kind }) => kind))
  if (
    kinds.has('active_run') ||
    kinds.has('durable_queue') ||
    kinds.has('claim_dispatch') ||
    kinds.has('recovery')
  ) {
    return 'live'
  }
  if (kinds.has('typed_wait') || kinds.has('monitor') || kinds.has('decision')) return 'waiting'
  if (kinds.has('blocker')) return 'blocked'
  if (kinds.has('deliberate_park')) return 'parked'
  return 'stranded'
}
