import { createHash, randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  SHARED_WORK_CLAIM_ACTION,
  SHARED_WORK_CLAIM_INTENT,
  SHARED_WORK_RELEASE_ACTION,
  SHARED_WORK_RELEASE_INTENT,
  discoverSharedWorkCandidate,
  evaluateSharedWorkClaim,
  evaluateSharedWorkRelease,
  planSharedWorkRecovery,
  type ActiveTeamMembershipInput,
  type SharedWorkBlockingReason,
  type SharedWorkClaimSelection,
  type SharedWorkDiscoverCandidate,
  type SharedWorkRecoveryPlan,
  type SharedWorkReleaseSelection,
  type SharedWorkTaskSnapshot,
} from '../coordination/shared-work'
import type {
  SharedWorkActiveTeamRepositoryPort,
  SharedWorkLockedTaskRepositoryPort,
} from '../coordination/shared-work/ports'

export interface CoreEngineSharedWorkRuntimeCommand {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  subprocessId: string | null
}

export interface CoreEngineSharedWorkDiscoverCommand extends CoreEngineSharedWorkRuntimeCommand {
  limit: number
}

export interface CoreEngineSharedWorkClaimCommand extends CoreEngineSharedWorkRuntimeCommand {
  selection: SharedWorkClaimSelection
}

export interface CoreEngineSharedWorkReleaseCommand extends CoreEngineSharedWorkRuntimeCommand {
  selection: SharedWorkReleaseSelection
}

export interface CoreEngineSharedWorkClaimIntent {
  type: typeof SHARED_WORK_CLAIM_INTENT
  command: CoreEngineSharedWorkClaimCommand
}

export interface CoreEngineSharedWorkReleaseIntent {
  type: typeof SHARED_WORK_RELEASE_INTENT
  command: CoreEngineSharedWorkReleaseCommand
}

export interface CoreEngineSharedWorkOriginSnapshot {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  runLeaseExpiresAt: string
  runFinishedAt: string | null
  stepId: string
  toolCallId: string
  subprocessId: string | null
  agentLoopVersion: 'canonical'
}

export interface CoreEngineSharedWorkSourceUnavailable {
  status: 'source_unavailable'
  code: 'SOURCE_TYPE_UNAVAILABLE'
  message: 'source type not available'
}

export interface CoreEngineSharedWorkDiscoverySnapshot {
  origin: CoreEngineSharedWorkOriginSnapshot
  membership: ActiveTeamMembershipInput | null
  /** The adapter bounds rows to team_queue work or the actor's exact assigned delegation. */
  tasks: readonly SharedWorkTaskSnapshot[]
}

export interface CoreEngineSharedWorkDiscoveryPort {
  loadBoundedSnapshot(
    command: CoreEngineSharedWorkDiscoverCommand
  ): Promise<CoreEngineSharedWorkDiscoverySnapshot | null>
}

export interface CoreEngineSharedWorkCanonicalSession {
  tenantId: string
  employeeId: string
  taskRef: `task:${string}`
  sessionId: string
  disposition: 'created' | 'existing'
  agentLoopVersion: 'canonical'
}

export interface CoreEngineSharedWorkPendingEvent {
  eventId: string
  sessionId: string
  eventType: 'team.work.claimed' | 'team.work.released'
  dedupeKey: string
  taskRef: `task:${string}`
}

export interface CoreEngineSharedWorkPolicyEvidence {
  decision: 'allow'
  policy_key: 'core.agent_coordination.work.claim.v1' | 'core.agent_coordination.work.release.v1'
  authority: 'coreengine'
  actor_employee_id: string
  team_config_id: string
  team_config_version: number
  team_config_hash: string
  active_work_count: number
  maximum_active_work: number | null
  eligibility_reasons: readonly string[]
}

export interface CoreEngineSharedWorkExecutionFence {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
}

export type CoreEngineSharedWorkClaimAction =
  | {
      type: typeof SHARED_WORK_CLAIM_ACTION
      claimKind: 'team_queue'
      intentType: typeof SHARED_WORK_CLAIM_INTENT
      actionLogId: string
      idempotencyKey: string
      correlationId: string
      executionFence: CoreEngineSharedWorkExecutionFence
      taskTransition: {
        taskRef: `task:${string}`
        expectedUpdatedAt: string
        expectedVersion: number
        nextVersion: number
        previousAssignedEmployeeId: null
        assignedEmployeeId: string
        assignmentSource: 'self_claim'
      }
      canonicalSession: CoreEngineSharedWorkCanonicalSession
      pendingEvent: CoreEngineSharedWorkPendingEvent & { eventType: 'team.work.claimed' }
      policyEvidence: CoreEngineSharedWorkPolicyEvidence
    }
  | {
      type: typeof SHARED_WORK_CLAIM_ACTION
      claimKind: 'delegated_accept'
      delegationId: string
      intentType: typeof SHARED_WORK_CLAIM_INTENT
      actionLogId: string
      idempotencyKey: string
      correlationId: string
      executionFence: CoreEngineSharedWorkExecutionFence
      taskTransition: {
        taskRef: `task:${string}`
        expectedUpdatedAt: string
        expectedVersion: number
        /** Acceptance records intent; it deliberately does not change assignment or Task version. */
        nextVersion: number
        previousAssignedEmployeeId: string
        assignedEmployeeId: string
        assignmentSource: 'explicit' | 'delegated' | 'self_claim'
      }
      canonicalSession: CoreEngineSharedWorkCanonicalSession
      pendingEvent: CoreEngineSharedWorkPendingEvent & { eventType: 'team.work.claimed' }
      policyEvidence: CoreEngineSharedWorkPolicyEvidence
    }
export type CoreEngineSharedWorkAction =
  | CoreEngineSharedWorkClaimAction
  | {
      type: typeof SHARED_WORK_RELEASE_ACTION
      intentType: typeof SHARED_WORK_RELEASE_INTENT
      actionLogId: string
      idempotencyKey: string
      correlationId: string
      executionFence: CoreEngineSharedWorkExecutionFence
      taskTransition: {
        taskRef: `task:${string}`
        expectedUpdatedAt: string
        expectedVersion: number
        nextVersion: number
        previousAssignedEmployeeId: string
        assignedEmployeeId: null
        previousAssignmentSource: 'self_claim'
        assignmentSource: 'explicit'
        reasonRef: `${string}:${string}`
        preservedPartialRefs: readonly `${string}:${string}`[]
      }
      canonicalSession: CoreEngineSharedWorkCanonicalSession
      pendingEvent: CoreEngineSharedWorkPendingEvent & { eventType: 'team.work.released' }
      policyEvidence: CoreEngineSharedWorkPolicyEvidence
    }

export interface PersistedCoreEngineSharedWorkAction {
  actionLogId: string
  /** Parsed defensively on replay; journal JSON is never trusted through a TypeScript cast. */
  action: unknown
}

/**
 * The real adapter must run this interface in one serializable database transaction. The exact
 * task is row-locked through `tasks.lockTaskForAssignment` before eligibility is evaluated. The
 * source session, source run, existing destination session, then task are locked in that order.
 * Queue claim/release recheck the exact unfinished lease owner/generation and
 * `lease_expires_at > statement_timestamp()` in the same SQL assignment mutation. Delegated
 * acceptance leaves assignment/version untouched and applies the same runtime fence plus exact
 * task/delegation/version predicate to its action-log insert. Claim creates its destination
 * session before this commit; release uses the exact already-locked canonical session and never
 * resets its scheduling state. They return no partial success: any mismatch rolls the full unit
 * back.
 */
export interface CoreEngineSharedWorkTransaction {
  /** Policy can lock Task rows here; all writes remain in the fenced commit methods below. */
  readonly tasks: Pick<SharedWorkLockedTaskRepositoryPort, 'lockTaskForAssignment'>
  readonly team: SharedWorkActiveTeamRepositoryPort
  findPersistedAction(input: {
    tenantId: string
    actorEmployeeId: string
    idempotencyKey: string
  }): Promise<PersistedCoreEngineSharedWorkAction | null>
  lockOriginForMutation(
    command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand
  ): Promise<CoreEngineSharedWorkOriginSnapshot | CoreEngineSharedWorkSourceUnavailable | null>
  loadCanonicalTaskSession(input: {
    tenantId: string
    employeeId: string
    taskRef: `task:${string}`
  }): Promise<CoreEngineSharedWorkCanonicalSession | null>
  ensureCanonicalTaskSession(input: {
    tenantId: string
    employeeId: string
    taskRef: `task:${string}`
    reason: 'team.work.claimed'
  }): Promise<CoreEngineSharedWorkCanonicalSession>
  commitClaimWithRuntimeFenceAndOcc(input: {
    intent: CoreEngineSharedWorkClaimIntent
    action: Extract<CoreEngineSharedWorkAction, { type: 'work.claim' }>
    origin: CoreEngineSharedWorkOriginSnapshot
    task: SharedWorkTaskSnapshot
    membership: ActiveTeamMembershipInput
  }): Promise<'persisted' | 'claim_conflict' | 'runtime_fence_mismatch'>
  commitReleaseWithRuntimeFenceAndOcc(input: {
    intent: CoreEngineSharedWorkReleaseIntent
    action: Extract<CoreEngineSharedWorkAction, { type: 'work.release' }>
    origin: CoreEngineSharedWorkOriginSnapshot
    task: SharedWorkTaskSnapshot
    membership: ActiveTeamMembershipInput
  }): Promise<'persisted' | 'release_conflict' | 'runtime_fence_mismatch'>
}

export interface CoreEngineSharedWorkTransactionPort {
  transaction<T>(operation: (trx: CoreEngineSharedWorkTransaction) => Promise<T>): Promise<T>
}

export type CoreEngineSharedWorkDiscoverResult =
  | {
      status: 'accepted'
      candidates: readonly SharedWorkDiscoverCandidate[]
      evaluatedTeamConfigVersion: number
      teamConfig: { id: string; version: number; hash: string }
      capacity: { available: boolean; activeWorkCount: number; maximumActiveWork: number | null }
    }
  | {
      status: 'rejected'
      code:
        | 'DISCOVERY_CONTRACT_INVALID'
        | 'DISCOVERY_FEATURE_DISABLED'
        | 'DISCOVERY_PRINCIPAL_FORBIDDEN'
        | 'DISCOVERY_RUNTIME_FENCE_MISMATCH'
        | 'DISCOVERY_POLICY_DENIED'
        | 'DISCOVERY_SNAPSHOT_INVALID'
      message: string
    }

export type CoreEngineSharedWorkClaimResult =
  | {
      status: 'accepted' | 'duplicate'
      code: 'CLAIMED'
      claimKind: 'team_queue' | 'delegated_accept'
      delegationId?: string
      actionLogId: string
      taskRef: `task:${string}`
      assignedEmployeeId: string
      canonicalSessionId: string
      idempotencyKey: string
      correlationId: string
    }
  | {
      status: 'rejected'
      code:
        | 'CLAIM_CONTRACT_INVALID'
        | 'CLAIM_FEATURE_DISABLED'
        | 'CLAIM_IDEMPOTENCY_MISMATCH'
        | 'CLAIM_RUNTIME_FENCE_MISMATCH'
        | 'SOURCE_TYPE_UNAVAILABLE'
        | 'CLAIM_CONFLICT'
        | 'CLAIM_INELIGIBLE'
        | 'CLAIM_FORBIDDEN'
      message: string
      taskRef: `task:${string}`
      blockingReasons: readonly SharedWorkBlockingReason[]
      idempotencyKey: string
      correlationId: string
    }

export type CoreEngineSharedWorkReleaseResult =
  | {
      status: 'accepted' | 'duplicate'
      code: 'RELEASED'
      actionLogId: string
      taskRef: `task:${string}`
      preservedPartialRefs: readonly `${string}:${string}`[]
      idempotencyKey: string
      correlationId: string
    }
  | {
      status: 'rejected'
      code:
        | 'RELEASE_CONTRACT_INVALID'
        | 'RELEASE_FEATURE_DISABLED'
        | 'RELEASE_IDEMPOTENCY_MISMATCH'
        | 'RELEASE_RUNTIME_FENCE_MISMATCH'
        | 'SOURCE_TYPE_UNAVAILABLE'
        | 'RELEASE_CONFLICT'
        | 'RELEASE_FORBIDDEN'
      message: string
      taskRef: `task:${string}`
      blockingReasons: readonly SharedWorkBlockingReason[]
      idempotencyKey: string
      correlationId: string
    }

export interface CoreEngineSharedWorkAuthorityOptions {
  /** Read-only discovery still requires an integrated bounded canonical read adapter. */
  discoveryReady: boolean
  /** True only when the real serializable task/session/action/event transaction adapter is wired. */
  mutationReady: boolean
  /** Reserved P08 event names are not producer evidence; each real transactional producer is required. */
  claimEventProducerReady: boolean
  releaseEventProducerReady: boolean
  discoveryPort?: CoreEngineSharedWorkDiscoveryPort
  transactionPort?: CoreEngineSharedWorkTransactionPort
  now?: () => Date
  idFactory?: () => string
}

/** Expected OCC/lease outcomes after an earlier session write must abort the enclosing TX. */
class SharedWorkMutationAbort extends Error {
  constructor(
    readonly operation: 'claim' | 'release',
    readonly result: CoreEngineSharedWorkClaimResult | CoreEngineSharedWorkReleaseResult
  ) {
    super(`COREENGINE_SHARED_WORK_${operation.toUpperCase()}_ABORT`)
    this.name = 'SharedWorkMutationAbort'
  }
}

const uuid = z.string().uuid()
const exactTrimmedString = (minimum: number, maximum: number) =>
  z
    .string()
    .min(minimum)
    .max(maximum)
    .refine((value) => value === value.trim(), 'value must be trim-canonical')
const taskRef = z
  .string()
  .regex(/^task:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
const objectRef = z
  .string()
  .min(3)
  .max(768)
  .regex(/^[a-z][a-z0-9_]*:\S+$/)
  .refine((value) => value === value.trim(), 'object ref must be trim-canonical')
const runtimeFields = {
  tenantId: uuid,
  actorEmployeeId: uuid,
  activeHatId: uuid,
  sessionId: uuid,
  expectedSessionVersion: z.number().int().nonnegative(),
  runId: uuid,
  runLeaseOwner: exactTrimmedString(1, 256),
  runLeaseGeneration: z.number().int().positive(),
  stepId: uuid,
  toolCallId: exactTrimmedString(1, 256),
  subprocessId: uuid.nullable(),
} as const
const discoverCommandSchema = z
  .object({ ...runtimeFields, limit: z.number().int().min(1).max(25) })
  .strict()
const claimSelectionSchema = z
  .object({
    intent: z.literal(SHARED_WORK_CLAIM_INTENT),
    action: z.literal(SHARED_WORK_CLAIM_ACTION),
    taskRef,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    expectedVersion: z.number().int().nonnegative(),
    expectedTeamConfigVersion: z.number().int().nonnegative(),
    candidateDelegationId: uuid.optional(),
  })
  .strict()
const releaseSelectionSchema = z
  .object({
    intent: z.literal(SHARED_WORK_RELEASE_INTENT),
    action: z.literal(SHARED_WORK_RELEASE_ACTION),
    taskRef,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    expectedVersion: z.number().int().nonnegative(),
    expectedTeamConfigVersion: z.number().int().nonnegative(),
    reasonRef: objectRef,
    preservedPartialRefs: z.array(objectRef).max(128),
  })
  .strict()
  .superRefine((selection, context) => {
    if (new Set(selection.preservedPartialRefs).size !== selection.preservedPartialRefs.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'preserved refs must be unique' })
    }
  })
const claimCommandSchema = z.object({ ...runtimeFields, selection: claimSelectionSchema }).strict()
const releaseCommandSchema = z
  .object({ ...runtimeFields, selection: releaseSelectionSchema })
  .strict()
const canonicalRoutingKey = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value === value.trim(), 'routing keys must be trim-canonical')
const canonicalRoutingKeys = z
  .array(canonicalRoutingKey)
  .max(32)
  .refine((keys) => new Set(keys).size === keys.length, 'routing keys must be unique')
const membershipSchema = z
  .object({
    source: z.literal('authoritative_team_registry'),
    tenantId: uuid,
    employeeId: uuid,
    agentStatus: z.enum(['active', 'disabled', 'archived']),
    membershipEnabled: z.boolean(),
    teamConfigId: uuid,
    teamConfigVersion: z.number().int().nonnegative(),
    teamConfigHash: exactTrimmedString(1, 256),
    capacity: z
      .object({
        available: z.boolean(),
        activeWorkCount: z.number().int().nonnegative(),
        maximumActiveWork: z.number().int().positive().nullable(),
      })
      .strict(),
    mandate: z
      .object({
        routingKeys: canonicalRoutingKeys,
        canDiscoverTeamWork: z.boolean(),
        canClaimTeamWork: z.boolean(),
        canReleaseTeamWork: z.boolean(),
      })
      .strict(),
  })
  .strict()
const taskSnapshotSchema = z
  .object({
    tenantId: uuid,
    taskRef,
    assignmentMode: z.enum(['explicit', 'team_queue']),
    assignedEmployeeId: uuid.nullable(),
    assignedUserProfileId: uuid.nullable().optional(),
    assignmentSource: z.enum(['explicit', 'delegated', 'self_claim']),
    delegationId: uuid.nullable().optional(),
    delegationResponsibleEmployeeId: uuid.nullable().optional(),
    state: z.enum(['active', 'completed', 'cancelled']),
    blocked: z.boolean(),
    routingKeys: canonicalRoutingKeys,
    priority: z.number().finite(),
    dueAt: z.string().datetime({ offset: true }).nullable(),
    updatedAt: z.string().datetime({ offset: true }),
    version: z.number().int().nonnegative(),
    reviewerEmployeeId: uuid.nullable(),
  })
  .strict()
const executionFenceSchema = z
  .object({
    tenantId: uuid,
    actorEmployeeId: uuid,
    activeHatId: uuid,
    sessionId: uuid,
    sessionVersion: z.number().int().nonnegative(),
    runId: uuid,
    runLeaseOwner: exactTrimmedString(1, 256),
    runLeaseGeneration: z.number().int().positive(),
    stepId: uuid,
    toolCallId: exactTrimmedString(1, 256),
  })
  .strict()
const canonicalSessionSchema = z
  .object({
    tenantId: uuid,
    employeeId: uuid,
    taskRef,
    sessionId: uuid,
    disposition: z.enum(['created', 'existing']),
    agentLoopVersion: z.literal('canonical'),
  })
  .strict()
const policyEvidenceSchema = z
  .object({
    decision: z.literal('allow'),
    policy_key: z.enum([
      'core.agent_coordination.work.claim.v1',
      'core.agent_coordination.work.release.v1',
    ]),
    authority: z.literal('coreengine'),
    actor_employee_id: uuid,
    team_config_id: uuid,
    team_config_version: z.number().int().nonnegative(),
    team_config_hash: exactTrimmedString(1, 256),
    active_work_count: z.number().int().nonnegative(),
    maximum_active_work: z.number().int().positive().nullable(),
    eligibility_reasons: z.array(exactTrimmedString(1, 128)).max(16),
  })
  .strict()
const pendingEventFields = {
  eventId: uuid,
  sessionId: uuid,
  dedupeKey: exactTrimmedString(1, 1024),
  taskRef,
} as const
const claimActionCommonShape = {
  type: z.literal(SHARED_WORK_CLAIM_ACTION),
  intentType: z.literal(SHARED_WORK_CLAIM_INTENT),
  actionLogId: uuid,
  idempotencyKey: z.string().length(64),
  correlationId: exactTrimmedString(1, 1024),
  executionFence: executionFenceSchema,
  canonicalSession: canonicalSessionSchema,
  pendingEvent: z
    .object({ ...pendingEventFields, eventType: z.literal('team.work.claimed') })
    .strict(),
  policyEvidence: policyEvidenceSchema,
} as const
const claimActionSchema = z.discriminatedUnion('claimKind', [
  z
    .object({
      ...claimActionCommonShape,
      claimKind: z.literal('team_queue'),
      taskTransition: z
        .object({
          taskRef,
          expectedUpdatedAt: z.string().datetime({ offset: true }),
          expectedVersion: z.number().int().nonnegative(),
          nextVersion: z.number().int().positive(),
          previousAssignedEmployeeId: z.null(),
          assignedEmployeeId: uuid,
          assignmentSource: z.literal('self_claim'),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...claimActionCommonShape,
      claimKind: z.literal('delegated_accept'),
      delegationId: uuid,
      taskTransition: z
        .object({
          taskRef,
          expectedUpdatedAt: z.string().datetime({ offset: true }),
          expectedVersion: z.number().int().nonnegative(),
          nextVersion: z.number().int().nonnegative(),
          previousAssignedEmployeeId: uuid,
          assignedEmployeeId: uuid,
          assignmentSource: z.enum(['explicit', 'delegated', 'self_claim']),
        })
        .strict(),
    })
    .strict(),
])
const releaseActionSchema = z
  .object({
    type: z.literal(SHARED_WORK_RELEASE_ACTION),
    intentType: z.literal(SHARED_WORK_RELEASE_INTENT),
    actionLogId: uuid,
    idempotencyKey: z.string().length(64),
    correlationId: exactTrimmedString(1, 1024),
    executionFence: executionFenceSchema,
    taskTransition: z
      .object({
        taskRef,
        expectedUpdatedAt: z.string().datetime({ offset: true }),
        expectedVersion: z.number().int().nonnegative(),
        nextVersion: z.number().int().positive(),
        previousAssignedEmployeeId: uuid,
        assignedEmployeeId: z.null(),
        previousAssignmentSource: z.literal('self_claim'),
        assignmentSource: z.literal('explicit'),
        reasonRef: objectRef,
        preservedPartialRefs: z.array(objectRef).max(128),
      })
      .strict(),
    canonicalSession: canonicalSessionSchema,
    pendingEvent: z
      .object({ ...pendingEventFields, eventType: z.literal('team.work.released') })
      .strict(),
    policyEvidence: policyEvidenceSchema,
  })
  .strict()

const INVALID_CLAIM_IDEMPOTENCY_KEY = createHash('sha256')
  .update('coreengine.agent_coordination.work.claim.v1:invalid-contract')
  .digest('hex')
const INVALID_RELEASE_IDEMPOTENCY_KEY = createHash('sha256')
  .update('coreengine.agent_coordination.work.release.v1:invalid-contract')
  .digest('hex')
const INVALID_TASK_REF = 'task:00000000-0000-4000-8000-000000000000' as const

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [key, canonicalJsonValue((value as Record<string, unknown>)[key])])
    )
  }
  return value
}

export function canonicalSharedWorkJson(value: unknown): string {
  const encoded = JSON.stringify(canonicalJsonValue(value))
  if (encoded === undefined) throw new Error('SHARED_WORK_CONTRACT_INVALID')
  return encoded
}

export function coreEngineSharedWorkIdempotencyKey(input: {
  operation: 'claim' | 'release'
  command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand
}): string {
  if (
    input.operation === 'claim' &&
    'candidateDelegationId' in input.command.selection &&
    input.command.selection.candidateDelegationId
  ) {
    return createHash('sha256')
      .update(
        canonicalSharedWorkJson({
          authority: 'coreengine.agent_coordination.work.delegated_accept.v1',
          tenantId: input.command.tenantId,
          actorEmployeeId: input.command.actorEmployeeId,
          taskRef: input.command.selection.taskRef,
          delegationId: input.command.selection.candidateDelegationId,
        })
      )
      .digest('hex')
  }
  return createHash('sha256')
    .update(
      canonicalSharedWorkJson({
        authority: `coreengine.agent_coordination.work.${input.operation}.v1`,
        command: input.command,
      })
    )
    .digest('hex')
}

export function coreEngineSharedWorkCorrelationId(
  command: CoreEngineSharedWorkRuntimeCommand
): string {
  return `${command.runId}:${command.stepId}:${command.toolCallId}`
}

function validateRuntimeFence(
  command: CoreEngineSharedWorkRuntimeCommand,
  snapshot: CoreEngineSharedWorkOriginSnapshot,
  now: Date
): string | null {
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.actorEmployeeId !== command.actorEmployeeId ||
    snapshot.activeHatId !== command.activeHatId ||
    snapshot.sessionId !== command.sessionId ||
    snapshot.sessionVersion !== command.expectedSessionVersion ||
    snapshot.runId !== command.runId ||
    snapshot.runLeaseOwner !== command.runLeaseOwner ||
    snapshot.runLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.stepId !== command.stepId ||
    snapshot.toolCallId !== command.toolCallId ||
    snapshot.subprocessId !== command.subprocessId
  ) {
    return 'tenant, employee, hat, session, run lease, step, and tool call must match exactly'
  }
  if (snapshot.agentLoopVersion !== 'canonical' || snapshot.subprocessId !== null) {
    return 'shared-work tools require the canonical employee loop and forbid subprocess execution'
  }
  const leaseExpiresAt = Date.parse(snapshot.runLeaseExpiresAt)
  if (
    snapshot.runFinishedAt !== null ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= now.getTime()
  ) {
    return 'origin run must be unfinished and its exact generation lease must be unexpired'
  }
  return null
}

function executionFence(
  command: CoreEngineSharedWorkRuntimeCommand
): CoreEngineSharedWorkExecutionFence {
  return {
    tenantId: command.tenantId,
    actorEmployeeId: command.actorEmployeeId,
    activeHatId: command.activeHatId,
    sessionId: command.sessionId,
    sessionVersion: command.expectedSessionVersion,
    runId: command.runId,
    runLeaseOwner: command.runLeaseOwner,
    runLeaseGeneration: command.runLeaseGeneration,
    stepId: command.stepId,
    toolCallId: command.toolCallId,
  }
}

function policyEvidence(input: {
  operation: 'claim' | 'release'
  employeeId: string
  membership: ActiveTeamMembershipInput
  eligibilityReasons: readonly string[]
}): CoreEngineSharedWorkPolicyEvidence {
  return {
    decision: 'allow',
    policy_key: `core.agent_coordination.work.${input.operation}.v1`,
    authority: 'coreengine',
    actor_employee_id: input.employeeId,
    team_config_id: input.membership.teamConfigId,
    team_config_version: input.membership.teamConfigVersion,
    team_config_hash: input.membership.teamConfigHash,
    active_work_count: input.membership.capacity.activeWorkCount,
    maximum_active_work: input.membership.capacity.maximumActiveWork,
    eligibility_reasons: [...input.eligibilityReasons],
  }
}

function exactSession(input: {
  session: CoreEngineSharedWorkCanonicalSession
  tenantId: string
  employeeId: string
  taskRef: `task:${string}`
}): boolean {
  return (
    input.session.tenantId === input.tenantId &&
    input.session.employeeId === input.employeeId &&
    input.session.taskRef === input.taskRef &&
    input.session.agentLoopVersion === 'canonical'
  )
}

function logSharedWorkSourceUnavailable(operation: 'claim' | 'release'): void {
  console.warn('[CoreEngine] Shared-work source type unavailable', {
    event: 'shared_work_source_type_unavailable',
    error_code: 'SOURCE_TYPE_UNAVAILABLE',
    operation,
    source_type: 'chore',
  })
}

function exactReplay(input: {
  persisted: PersistedCoreEngineSharedWorkAction
  operation: 'claim' | 'release'
  command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand
  idempotencyKey: string
}): CoreEngineSharedWorkAction | null {
  const persistedClaimAction =
    input.operation === 'claim' &&
    input.persisted.action &&
    typeof input.persisted.action === 'object' &&
    !Array.isArray(input.persisted.action) &&
    !('claimKind' in input.persisted.action)
      ? { ...input.persisted.action, claimKind: 'team_queue' }
      : input.persisted.action
  const parsed =
    input.operation === 'claim'
      ? claimActionSchema.safeParse(persistedClaimAction)
      : releaseActionSchema.safeParse(input.persisted.action)
  if (!parsed.success) return null
  const action = parsed.data as CoreEngineSharedWorkAction
  if (
    input.operation === 'claim' &&
    action.type === SHARED_WORK_CLAIM_ACTION &&
    action.claimKind === 'delegated_accept'
  ) {
    const command = input.command as CoreEngineSharedWorkClaimCommand
    const expectedDedupe = `team.work.claimed:${command.selection.taskRef}:delegation:${action.delegationId}`
    const sameEligibilityReasons =
      action.policyEvidence.eligibility_reasons.length === 4 &&
      ['TEAM_MEMBER', 'CAPACITY_AVAILABLE', 'MANDATE_MATCH', 'REVIEW_SEPARATION_CLEAR'].every(
        (reason) => action.policyEvidence.eligibility_reasons.includes(reason)
      )
    return input.persisted.actionLogId === action.actionLogId &&
      action.idempotencyKey === input.idempotencyKey &&
      command.selection.candidateDelegationId === action.delegationId &&
      action.intentType === SHARED_WORK_CLAIM_INTENT &&
      action.executionFence.tenantId === command.tenantId &&
      action.executionFence.actorEmployeeId === command.actorEmployeeId &&
      action.taskTransition.taskRef === command.selection.taskRef &&
      action.taskTransition.previousAssignedEmployeeId === command.actorEmployeeId &&
      action.taskTransition.assignedEmployeeId === command.actorEmployeeId &&
      action.taskTransition.nextVersion === action.taskTransition.expectedVersion &&
      action.canonicalSession.tenantId === command.tenantId &&
      action.canonicalSession.employeeId === command.actorEmployeeId &&
      action.canonicalSession.taskRef === command.selection.taskRef &&
      action.pendingEvent.sessionId === action.canonicalSession.sessionId &&
      action.pendingEvent.taskRef === command.selection.taskRef &&
      action.pendingEvent.eventType === 'team.work.claimed' &&
      action.pendingEvent.dedupeKey === expectedDedupe &&
      action.policyEvidence.actor_employee_id === command.actorEmployeeId &&
      action.policyEvidence.policy_key === 'core.agent_coordination.work.claim.v1' &&
      sameEligibilityReasons &&
      (action.policyEvidence.maximum_active_work === null ||
        action.policyEvidence.active_work_count < action.policyEvidence.maximum_active_work)
      ? action
      : null
  }
  const sameEligibilityReasons = (expected: readonly string[]) =>
    action.policyEvidence.eligibility_reasons.length === expected.length &&
    action.policyEvidence.eligibility_reasons.every((reason, index) => reason === expected[index])
  const commonExact =
    input.persisted.actionLogId === action.actionLogId &&
    action.type ===
      (input.operation === 'claim' ? SHARED_WORK_CLAIM_ACTION : SHARED_WORK_RELEASE_ACTION) &&
    action.idempotencyKey === input.idempotencyKey &&
    action.correlationId === coreEngineSharedWorkCorrelationId(input.command) &&
    action.executionFence.tenantId === input.command.tenantId &&
    action.executionFence.actorEmployeeId === input.command.actorEmployeeId &&
    action.executionFence.activeHatId === input.command.activeHatId &&
    action.executionFence.sessionId === input.command.sessionId &&
    action.executionFence.sessionVersion === input.command.expectedSessionVersion &&
    action.executionFence.runId === input.command.runId &&
    action.executionFence.runLeaseOwner === input.command.runLeaseOwner &&
    action.executionFence.runLeaseGeneration === input.command.runLeaseGeneration &&
    action.executionFence.stepId === input.command.stepId &&
    action.executionFence.toolCallId === input.command.toolCallId &&
    action.taskTransition.taskRef === input.command.selection.taskRef &&
    action.taskTransition.expectedUpdatedAt === input.command.selection.expectedUpdatedAt &&
    action.taskTransition.expectedVersion === input.command.selection.expectedVersion &&
    action.taskTransition.nextVersion === input.command.selection.expectedVersion + 1 &&
    action.canonicalSession.tenantId === input.command.tenantId &&
    action.canonicalSession.employeeId === input.command.actorEmployeeId &&
    action.canonicalSession.taskRef === input.command.selection.taskRef &&
    action.pendingEvent.sessionId === action.canonicalSession.sessionId &&
    action.pendingEvent.taskRef === input.command.selection.taskRef &&
    action.policyEvidence.actor_employee_id === input.command.actorEmployeeId &&
    action.policyEvidence.team_config_version ===
      input.command.selection.expectedTeamConfigVersion &&
    (action.policyEvidence.maximum_active_work === null ||
      action.policyEvidence.active_work_count <= action.policyEvidence.maximum_active_work)
  if (!commonExact) return null

  if (
    input.operation === 'claim' &&
    action.type === SHARED_WORK_CLAIM_ACTION &&
    action.claimKind === 'team_queue' &&
    input.command.selection.intent === SHARED_WORK_CLAIM_INTENT
  ) {
    const expectedDedupe = `team.work.claimed:${input.command.selection.taskRef}:${input.command.selection.expectedVersion + 1}`
    return action.intentType === SHARED_WORK_CLAIM_INTENT &&
      action.taskTransition.assignedEmployeeId === input.command.actorEmployeeId &&
      action.policyEvidence.policy_key === 'core.agent_coordination.work.claim.v1' &&
      (action.policyEvidence.maximum_active_work === null ||
        action.policyEvidence.active_work_count < action.policyEvidence.maximum_active_work) &&
      sameEligibilityReasons([
        'TEAM_MEMBER',
        'CAPACITY_AVAILABLE',
        'MANDATE_MATCH',
        'REVIEW_SEPARATION_CLEAR',
      ]) &&
      action.pendingEvent.eventType === 'team.work.claimed' &&
      action.pendingEvent.dedupeKey === expectedDedupe
      ? action
      : null
  }
  if (
    input.operation === 'release' &&
    action.type === SHARED_WORK_RELEASE_ACTION &&
    input.command.selection.intent === SHARED_WORK_RELEASE_INTENT
  ) {
    const command = input.command as CoreEngineSharedWorkReleaseCommand
    const expectedDedupe = `team.work.released:${command.selection.taskRef}:${command.selection.expectedVersion + 1}`
    const sameRefs =
      action.taskTransition.preservedPartialRefs.length ===
        command.selection.preservedPartialRefs.length &&
      action.taskTransition.preservedPartialRefs.every(
        (ref, index) => ref === command.selection.preservedPartialRefs[index]
      )
    return action.intentType === SHARED_WORK_RELEASE_INTENT &&
      action.taskTransition.previousAssignedEmployeeId === command.actorEmployeeId &&
      action.taskTransition.reasonRef === command.selection.reasonRef &&
      sameRefs &&
      action.policyEvidence.policy_key === 'core.agent_coordination.work.release.v1' &&
      sameEligibilityReasons(['TEAM_MEMBER']) &&
      action.pendingEvent.eventType === 'team.work.released' &&
      action.pendingEvent.dedupeKey === expectedDedupe
      ? action
      : null
  }
  return null
}

export function compareSharedWorkCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sortedCandidates(
  candidates: readonly SharedWorkDiscoverCandidate[]
): SharedWorkDiscoverCandidate[] {
  return [...candidates].sort(
    (left, right) =>
      right.priority - left.priority ||
      (left.dueAt === right.dueAt
        ? compareSharedWorkCodeUnits(left.taskRef, right.taskRef)
        : left.dueAt === null
          ? 1
          : right.dueAt === null
            ? -1
            : compareSharedWorkCodeUnits(left.dueAt, right.dueAt))
  )
}

function releaseMembershipBlockers(input: {
  command: CoreEngineSharedWorkReleaseCommand
  membership: ActiveTeamMembershipInput | null
}): SharedWorkBlockingReason[] {
  const blockers: SharedWorkBlockingReason[] = []
  const membership = input.membership
  if (
    !membership ||
    membership.source !== 'authoritative_team_registry' ||
    membership.tenantId !== input.command.tenantId ||
    membership.employeeId !== input.command.actorEmployeeId ||
    membership.agentStatus !== 'active' ||
    !membership.membershipEnabled
  ) {
    blockers.push('TEAM_MEMBERSHIP_INACTIVE')
  }
  if (
    membership &&
    membership.teamConfigVersion !== input.command.selection.expectedTeamConfigVersion
  ) {
    blockers.push('TEAM_VERSION_STALE')
  }
  if (!membership?.mandate.canReleaseTeamWork) blockers.push('RELEASE_NOT_AUTHORIZED')
  return [...new Set(blockers)].sort()
}

function claimMembershipBlockers(input: {
  command: CoreEngineSharedWorkClaimCommand
  membership: ActiveTeamMembershipInput
}): SharedWorkBlockingReason[] {
  const blockers: SharedWorkBlockingReason[] = []
  if (
    input.membership.source !== 'authoritative_team_registry' ||
    input.membership.tenantId !== input.command.tenantId
  ) {
    blockers.push('TENANT_MISMATCH')
  }
  if (
    input.membership.employeeId !== input.command.actorEmployeeId ||
    input.membership.agentStatus !== 'active' ||
    !input.membership.membershipEnabled
  ) {
    blockers.push('TEAM_MEMBERSHIP_INACTIVE')
  }
  if (input.membership.teamConfigVersion !== input.command.selection.expectedTeamConfigVersion) {
    blockers.push('TEAM_VERSION_STALE')
  }
  if (!input.membership.mandate.canClaimTeamWork) blockers.push('CLAIM_NOT_AUTHORIZED')
  if (
    !input.membership.capacity.available ||
    (input.membership.capacity.maximumActiveWork !== null &&
      input.membership.capacity.activeWorkCount >= input.membership.capacity.maximumActiveWork)
  ) {
    blockers.push('CAPACITY_UNAVAILABLE')
  }
  return [...new Set(blockers)].sort()
}

/** CoreEngine authority for bounded discovery plus model-selected atomic claim/release. */
export class CoreEngineSharedWorkAuthority {
  constructor(private readonly options: CoreEngineSharedWorkAuthorityOptions) {}

  async discover(
    candidate: CoreEngineSharedWorkDiscoverCommand
  ): Promise<CoreEngineSharedWorkDiscoverResult> {
    const parsed = discoverCommandSchema.safeParse(candidate)
    if (!parsed.success) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_CONTRACT_INVALID',
        message: parsed.error.issues[0]?.message ?? 'invalid shared-work discovery command',
      }
    }
    const command = parsed.data
    if (command.subprocessId !== null) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_PRINCIPAL_FORBIDDEN',
        message: 'subprocess principals cannot discover organizational team work',
      }
    }
    if (!this.options.discoveryReady || !this.options.discoveryPort) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_FEATURE_DISABLED',
        message:
          'shared-work discovery is disabled until the canonical bounded read adapter is integrated',
      }
    }
    const snapshot = await this.options.discoveryPort.loadBoundedSnapshot(command)
    if (!snapshot) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_RUNTIME_FENCE_MISMATCH',
        message: 'authoritative employee runtime and Team Registry state is unavailable',
      }
    }
    const fenceError = validateRuntimeFence(
      command,
      snapshot.origin,
      this.options.now?.() ?? new Date()
    )
    if (fenceError) {
      return { status: 'rejected', code: 'DISCOVERY_RUNTIME_FENCE_MISMATCH', message: fenceError }
    }
    if (snapshot.tasks.length > command.limit) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_SNAPSHOT_INVALID',
        message: 'the discovery adapter exceeded the exact requested row bound',
      }
    }
    const parsedMembership = membershipSchema.safeParse(snapshot.membership)
    const parsedTasks = z.array(taskSnapshotSchema).max(command.limit).safeParse(snapshot.tasks)
    if (!parsedMembership.success || !parsedTasks.success) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_SNAPSHOT_INVALID',
        message: 'the discovery adapter returned a malformed membership or task snapshot',
      }
    }
    const membership = parsedMembership.data as ActiveTeamMembershipInput
    if (
      membership.tenantId !== command.tenantId ||
      membership.employeeId !== command.actorEmployeeId ||
      membership.source !== 'authoritative_team_registry'
    ) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_POLICY_DENIED',
        message: 'active authoritative Team Registry membership is required',
      }
    }
    const taskRefs = parsedTasks.data.map((task) => task.taskRef)
    if (
      new Set(taskRefs).size !== taskRefs.length ||
      parsedTasks.data.some((task) => task.tenantId !== command.tenantId)
    ) {
      return {
        status: 'rejected',
        code: 'DISCOVERY_SNAPSHOT_INVALID',
        message: 'the discovery adapter returned duplicate or cross-tenant task identities',
      }
    }
    const candidates = parsedTasks.data.flatMap((parsedTask) => {
      const task = parsedTask as SharedWorkTaskSnapshot
      const discovered = discoverSharedWorkCandidate({
        context: {
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
          principalType: 'agent',
          subprocessId: command.subprocessId,
        },
        membership,
        task,
        operation: 'discover',
        expectedTeamConfigVersion: membership.teamConfigVersion,
        expectedTaskUpdatedAt: task.updatedAt,
        expectedTaskVersion: task.version,
      })
      return discovered ? [discovered] : []
    })
    return {
      status: 'accepted',
      candidates: sortedCandidates(candidates),
      evaluatedTeamConfigVersion: membership.teamConfigVersion,
      teamConfig: {
        id: membership.teamConfigId,
        version: membership.teamConfigVersion,
        hash: membership.teamConfigHash,
      },
      capacity: { ...membership.capacity },
    }
  }

  async claim(
    candidate: CoreEngineSharedWorkClaimIntent
  ): Promise<CoreEngineSharedWorkClaimResult> {
    if (candidate.type !== SHARED_WORK_CLAIM_INTENT) {
      throw new Error('COREENGINE_SHARED_WORK_CLAIM_INTENT_UNSUPPORTED')
    }
    const parsed = claimCommandSchema.safeParse(candidate.command)
    if (!parsed.success) {
      return {
        status: 'rejected',
        code: 'CLAIM_CONTRACT_INVALID',
        message: parsed.error.issues[0]?.message ?? 'invalid shared-work claim command',
        taskRef: INVALID_TASK_REF,
        blockingReasons: [],
        idempotencyKey: INVALID_CLAIM_IDEMPOTENCY_KEY,
        correlationId: 'invalid-shared-work-claim',
      }
    }
    const command = parsed.data as CoreEngineSharedWorkClaimCommand
    const idempotencyKey = coreEngineSharedWorkIdempotencyKey({ operation: 'claim', command })
    const correlationId = coreEngineSharedWorkCorrelationId(command)
    if (command.subprocessId !== null) {
      return {
        status: 'rejected',
        code: 'CLAIM_FORBIDDEN',
        message: 'subprocess principals cannot claim organizational team work',
        taskRef: command.selection.taskRef,
        blockingReasons: ['SUBPROCESS_PROHIBITED'],
        idempotencyKey,
        correlationId,
      }
    }
    if (
      !this.options.mutationReady ||
      !this.options.claimEventProducerReady ||
      !this.options.transactionPort
    ) {
      return {
        status: 'rejected',
        code: 'CLAIM_FEATURE_DISABLED',
        message:
          'shared-work claim is disabled until schema, canonical transaction, and claimed-event producer evidence exist',
        taskRef: command.selection.taskRef,
        blockingReasons: [],
        idempotencyKey,
        correlationId,
      }
    }
    const idFactory = this.options.idFactory ?? randomUUID
    return this.options.transactionPort
      .transaction(async (trx) => {
        const existing = await trx.findPersistedAction({
          tenantId: command.tenantId,
          actorEmployeeId: command.actorEmployeeId,
          idempotencyKey,
        })
        if (existing) {
          const replay = exactReplay({
            persisted: existing,
            operation: 'claim',
            command,
            idempotencyKey,
          })
          if (!replay || replay.type !== SHARED_WORK_CLAIM_ACTION) {
            return {
              status: 'rejected',
              code: 'CLAIM_IDEMPOTENCY_MISMATCH',
              message: 'persisted claim does not match the exact CoreEngine request identity',
              taskRef: command.selection.taskRef,
              blockingReasons: [],
              idempotencyKey,
              correlationId,
            }
          }
          if (replay.claimKind === 'delegated_accept') {
            // A journal proves the historical acceptance, not that the delegation is still
            // currently bound to this employee. Recheck through the existing tenant-scoped,
            // row-locking Task owner before reporting a delegated acceptance duplicate.
            const currentTask = await trx.tasks.lockTaskForAssignment({
              tenantId: command.tenantId,
              taskRef: command.selection.taskRef,
            })
            const parsedCurrentTask = taskSnapshotSchema.safeParse(currentTask)
            if (
              !parsedCurrentTask.success ||
              parsedCurrentTask.data.tenantId !== command.tenantId ||
              parsedCurrentTask.data.taskRef !== command.selection.taskRef ||
              parsedCurrentTask.data.assignmentMode !== 'explicit' ||
              parsedCurrentTask.data.assignedEmployeeId !== command.actorEmployeeId ||
              (parsedCurrentTask.data.assignedUserProfileId ?? null) !== null ||
              parsedCurrentTask.data.delegationId !== replay.delegationId ||
              parsedCurrentTask.data.delegationResponsibleEmployeeId !== command.actorEmployeeId
            ) {
              return {
                status: 'rejected',
                code: 'CLAIM_CONFLICT',
                message: 'the accepted delegation is no longer bound to this employee and Task',
                taskRef: command.selection.taskRef,
                blockingReasons: ['DELEGATION_NOT_OWNED'],
                idempotencyKey,
                correlationId,
              }
            }
          }
          return {
            status: 'duplicate',
            code: 'CLAIMED',
            claimKind: replay.claimKind,
            ...(replay.claimKind === 'delegated_accept'
              ? { delegationId: replay.delegationId }
              : {}),
            actionLogId: existing.actionLogId,
            taskRef: replay.taskTransition.taskRef,
            assignedEmployeeId: replay.taskTransition.assignedEmployeeId,
            canonicalSessionId: replay.canonicalSession.sessionId,
            idempotencyKey,
            correlationId: replay.correlationId,
          }
        }
        const origin = await trx.lockOriginForMutation(command)
        if (origin && 'status' in origin && origin.status === 'source_unavailable') {
          logSharedWorkSourceUnavailable('claim')
          return {
            status: 'rejected',
            code: origin.code,
            message: origin.message,
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        if (!origin) {
          return {
            status: 'rejected',
            code: 'CLAIM_RUNTIME_FENCE_MISMATCH',
            message: 'authoritative employee runtime state is unavailable',
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        const fenceError = validateRuntimeFence(command, origin, this.options.now?.() ?? new Date())
        if (fenceError) {
          return {
            status: 'rejected',
            code: 'CLAIM_RUNTIME_FENCE_MISMATCH',
            message: fenceError,
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        // Keep destination-session locking before the task row, matching the runtime's normal
        // session -> run -> task order. If absent, the canonical session owner inserts it only after
        // the locked task passes eligibility.
        const prelockedTaskSession = await trx.loadCanonicalTaskSession({
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
          taskRef: command.selection.taskRef,
        })
        const lockedTask = await trx.tasks.lockTaskForAssignment({
          tenantId: command.tenantId,
          taskRef: command.selection.taskRef,
        })
        if (!lockedTask) {
          return {
            status: 'rejected',
            code: 'CLAIM_CONFLICT',
            message: 'the exact tenant-scoped task does not exist',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TASK_REF_MISMATCH'],
            idempotencyKey,
            correlationId,
          }
        }
        const parsedTask = taskSnapshotSchema.safeParse(lockedTask)
        if (!parsedTask.success || parsedTask.data.tenantId !== command.tenantId) {
          return {
            status: 'rejected',
            code: 'CLAIM_CONFLICT',
            message: 'the locked task snapshot is malformed or cross-tenant',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TENANT_MISMATCH'],
            idempotencyKey,
            correlationId,
          }
        }
        const task = parsedTask.data as SharedWorkTaskSnapshot
        const loadedMembership = await trx.team.loadActiveMembership({
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
        })
        const parsedMembership = membershipSchema.safeParse(loadedMembership)
        if (!parsedMembership.success) {
          return {
            status: 'rejected',
            code: 'CLAIM_INELIGIBLE',
            message: 'active authoritative Team Registry membership is required',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TEAM_MEMBERSHIP_INACTIVE'],
            idempotencyKey,
            correlationId,
          }
        }
        const membership = parsedMembership.data as ActiveTeamMembershipInput
        const membershipBlockers = claimMembershipBlockers({ command, membership })
        if (membershipBlockers.length > 0) {
          return {
            status: 'rejected',
            code: membershipBlockers.some((reason) =>
              ['TENANT_MISMATCH', 'CLAIM_NOT_AUTHORIZED'].includes(reason)
            )
              ? 'CLAIM_FORBIDDEN'
              : 'CLAIM_INELIGIBLE',
            message:
              'the exact Team Registry membership, policy, capacity, or version rejected the claim',
            taskRef: command.selection.taskRef,
            blockingReasons: membershipBlockers,
            idempotencyKey,
            correlationId,
          }
        }
        const evaluation = evaluateSharedWorkClaim({
          selection: command.selection,
          eligibility: {
            context: {
              tenantId: command.tenantId,
              employeeId: command.actorEmployeeId,
              principalType: 'agent',
              subprocessId: command.subprocessId,
            },
            membership,
            task,
            expectedTeamConfigVersion: command.selection.expectedTeamConfigVersion,
            expectedTaskUpdatedAt: command.selection.expectedUpdatedAt,
            expectedTaskVersion: command.selection.expectedVersion,
          },
        })
        if (evaluation.outcome === 'rejected') {
          return {
            status: 'rejected',
            code: evaluation.code,
            message: 'the locked task or authoritative eligibility snapshot rejected the claim',
            taskRef: command.selection.taskRef,
            blockingReasons: evaluation.blockingReasons,
            idempotencyKey,
            correlationId,
          }
        }
        const session = await trx.ensureCanonicalTaskSession({
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
          taskRef: command.selection.taskRef,
          reason: 'team.work.claimed',
        })
        if (prelockedTaskSession && prelockedTaskSession.sessionId !== session.sessionId) {
          throw new Error('COREENGINE_SHARED_WORK_SESSION_CHANGED')
        }
        if (
          !exactSession({
            session,
            tenantId: command.tenantId,
            employeeId: command.actorEmployeeId,
            taskRef: command.selection.taskRef,
          })
        ) {
          throw new Error('COREENGINE_SHARED_WORK_SESSION_MISMATCH')
        }
        const actionLogId = idFactory()
        const action: Extract<CoreEngineSharedWorkAction, { type: 'work.claim' }> =
          evaluation.outcome === 'delegation_accepted'
            ? {
                type: SHARED_WORK_CLAIM_ACTION,
                claimKind: 'delegated_accept',
                delegationId: evaluation.delegationId,
                intentType: SHARED_WORK_CLAIM_INTENT,
                actionLogId,
                idempotencyKey,
                correlationId,
                executionFence: executionFence(command),
                taskTransition: {
                  taskRef: command.selection.taskRef,
                  expectedUpdatedAt: command.selection.expectedUpdatedAt,
                  expectedVersion: command.selection.expectedVersion,
                  nextVersion: command.selection.expectedVersion,
                  previousAssignedEmployeeId: command.actorEmployeeId,
                  assignedEmployeeId: command.actorEmployeeId,
                  assignmentSource: task.assignmentSource,
                },
                canonicalSession: session,
                pendingEvent: {
                  eventId: idFactory(),
                  sessionId: session.sessionId,
                  eventType: 'team.work.claimed',
                  dedupeKey: `team.work.claimed:${command.selection.taskRef}:delegation:${evaluation.delegationId}`,
                  taskRef: command.selection.taskRef,
                },
                policyEvidence: policyEvidence({
                  operation: 'claim',
                  employeeId: command.actorEmployeeId,
                  membership,
                  eligibilityReasons: [
                    'TEAM_MEMBER',
                    'CAPACITY_AVAILABLE',
                    'MANDATE_MATCH',
                    'REVIEW_SEPARATION_CLEAR',
                  ],
                }),
              }
            : {
                type: SHARED_WORK_CLAIM_ACTION,
                claimKind: 'team_queue',
                intentType: SHARED_WORK_CLAIM_INTENT,
                actionLogId,
                idempotencyKey,
                correlationId,
                executionFence: executionFence(command),
                taskTransition: {
                  taskRef: command.selection.taskRef,
                  expectedUpdatedAt: command.selection.expectedUpdatedAt,
                  expectedVersion: command.selection.expectedVersion,
                  nextVersion: command.selection.expectedVersion + 1,
                  previousAssignedEmployeeId: null,
                  assignedEmployeeId: command.actorEmployeeId,
                  assignmentSource: 'self_claim',
                },
                canonicalSession: session,
                pendingEvent: {
                  eventId: idFactory(),
                  sessionId: session.sessionId,
                  eventType: 'team.work.claimed',
                  dedupeKey: `team.work.claimed:${command.selection.taskRef}:${command.selection.expectedVersion + 1}`,
                  taskRef: command.selection.taskRef,
                },
                policyEvidence: policyEvidence({
                  operation: 'claim',
                  employeeId: command.actorEmployeeId,
                  membership,
                  eligibilityReasons: [
                    'TEAM_MEMBER',
                    'CAPACITY_AVAILABLE',
                    'MANDATE_MATCH',
                    'REVIEW_SEPARATION_CLEAR',
                  ],
                }),
              }
        const committed = await trx.commitClaimWithRuntimeFenceAndOcc({
          intent: { type: SHARED_WORK_CLAIM_INTENT, command },
          action,
          origin,
          task,
          membership,
        })
        if (committed === 'runtime_fence_mismatch') {
          throw new SharedWorkMutationAbort('claim', {
            status: 'rejected',
            code: 'CLAIM_RUNTIME_FENCE_MISMATCH',
            message: 'the exact runtime lease expired or changed at the durable mutation fence',
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          })
        }
        if (committed === 'claim_conflict') {
          throw new SharedWorkMutationAbort('claim', {
            status: 'rejected',
            code: 'CLAIM_CONFLICT',
            message: 'the task assignment changed during the atomic claim',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TASK_VERSION_STALE'],
            idempotencyKey,
            correlationId,
          })
        }
        return {
          status: 'accepted',
          code: 'CLAIMED',
          claimKind: action.claimKind,
          ...(action.claimKind === 'delegated_accept' ? { delegationId: action.delegationId } : {}),
          actionLogId,
          taskRef: command.selection.taskRef,
          assignedEmployeeId: command.actorEmployeeId,
          canonicalSessionId: session.sessionId,
          idempotencyKey,
          correlationId,
        }
      })
      .catch((error: unknown) => {
        if (error instanceof SharedWorkMutationAbort && error.operation === 'claim') {
          return error.result as CoreEngineSharedWorkClaimResult
        }
        throw error
      })
  }

  async release(
    candidate: CoreEngineSharedWorkReleaseIntent
  ): Promise<CoreEngineSharedWorkReleaseResult> {
    if (candidate.type !== SHARED_WORK_RELEASE_INTENT) {
      throw new Error('COREENGINE_SHARED_WORK_RELEASE_INTENT_UNSUPPORTED')
    }
    const parsed = releaseCommandSchema.safeParse(candidate.command)
    if (!parsed.success) {
      return {
        status: 'rejected',
        code: 'RELEASE_CONTRACT_INVALID',
        message: parsed.error.issues[0]?.message ?? 'invalid shared-work release command',
        taskRef: INVALID_TASK_REF,
        blockingReasons: [],
        idempotencyKey: INVALID_RELEASE_IDEMPOTENCY_KEY,
        correlationId: 'invalid-shared-work-release',
      }
    }
    const command = parsed.data as CoreEngineSharedWorkReleaseCommand
    const idempotencyKey = coreEngineSharedWorkIdempotencyKey({ operation: 'release', command })
    const correlationId = coreEngineSharedWorkCorrelationId(command)
    if (command.subprocessId !== null) {
      return {
        status: 'rejected',
        code: 'RELEASE_FORBIDDEN',
        message: 'subprocess principals cannot release organizational team work',
        taskRef: command.selection.taskRef,
        blockingReasons: ['SUBPROCESS_PROHIBITED'],
        idempotencyKey,
        correlationId,
      }
    }
    if (
      !this.options.mutationReady ||
      !this.options.releaseEventProducerReady ||
      !this.options.transactionPort
    ) {
      return {
        status: 'rejected',
        code: 'RELEASE_FEATURE_DISABLED',
        message:
          'shared-work release is disabled until schema, canonical transaction, and released-event producer evidence exist',
        taskRef: command.selection.taskRef,
        blockingReasons: [],
        idempotencyKey,
        correlationId,
      }
    }
    const idFactory = this.options.idFactory ?? randomUUID
    return this.options.transactionPort
      .transaction(async (trx) => {
        const existing = await trx.findPersistedAction({
          tenantId: command.tenantId,
          actorEmployeeId: command.actorEmployeeId,
          idempotencyKey,
        })
        if (existing) {
          const replay = exactReplay({
            persisted: existing,
            operation: 'release',
            command,
            idempotencyKey,
          })
          if (!replay || replay.type !== SHARED_WORK_RELEASE_ACTION) {
            return {
              status: 'rejected',
              code: 'RELEASE_IDEMPOTENCY_MISMATCH',
              message: 'persisted release does not match the exact CoreEngine request identity',
              taskRef: command.selection.taskRef,
              blockingReasons: [],
              idempotencyKey,
              correlationId,
            }
          }
          return {
            status: 'duplicate',
            code: 'RELEASED',
            actionLogId: existing.actionLogId,
            taskRef: replay.taskTransition.taskRef,
            preservedPartialRefs: replay.taskTransition.preservedPartialRefs,
            idempotencyKey,
            correlationId,
          }
        }
        const origin = await trx.lockOriginForMutation(command)
        if (origin && 'status' in origin && origin.status === 'source_unavailable') {
          logSharedWorkSourceUnavailable('release')
          return {
            status: 'rejected',
            code: origin.code,
            message: origin.message,
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        if (!origin) {
          return {
            status: 'rejected',
            code: 'RELEASE_RUNTIME_FENCE_MISMATCH',
            message: 'authoritative employee runtime state is unavailable',
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        const fenceError = validateRuntimeFence(command, origin, this.options.now?.() ?? new Date())
        if (fenceError) {
          return {
            status: 'rejected',
            code: 'RELEASE_RUNTIME_FENCE_MISMATCH',
            message: fenceError,
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          }
        }
        // Existing destination task sessions serialize before the task row just like claims. A
        // release may not create a missing session, so the later policy result can reject it.
        const session = await trx.loadCanonicalTaskSession({
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
          taskRef: command.selection.taskRef,
        })
        const lockedTask = await trx.tasks.lockTaskForAssignment({
          tenantId: command.tenantId,
          taskRef: command.selection.taskRef,
        })
        if (!lockedTask) {
          return {
            status: 'rejected',
            code: 'RELEASE_CONFLICT',
            message: 'the exact tenant-scoped task does not exist',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TASK_REF_MISMATCH'],
            idempotencyKey,
            correlationId,
          }
        }
        const parsedTask = taskSnapshotSchema.safeParse(lockedTask)
        if (!parsedTask.success || parsedTask.data.tenantId !== command.tenantId) {
          return {
            status: 'rejected',
            code: 'RELEASE_FORBIDDEN',
            message: 'the locked task snapshot is malformed or cross-tenant',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TENANT_MISMATCH'],
            idempotencyKey,
            correlationId,
          }
        }
        const task = parsedTask.data as SharedWorkTaskSnapshot
        const loadedMembership = await trx.team.loadActiveMembership({
          tenantId: command.tenantId,
          employeeId: command.actorEmployeeId,
        })
        const parsedMembership = membershipSchema.safeParse(loadedMembership)
        const membership = parsedMembership.success
          ? (parsedMembership.data as ActiveTeamMembershipInput)
          : null
        const membershipBlockers = releaseMembershipBlockers({ command, membership })
        if (!membership || membershipBlockers.length > 0) {
          return {
            status: 'rejected',
            code: 'RELEASE_FORBIDDEN',
            message: 'authoritative Team Registry membership does not permit release',
            taskRef: command.selection.taskRef,
            blockingReasons: membershipBlockers,
            idempotencyKey,
            correlationId,
          }
        }
        const evaluation = evaluateSharedWorkRelease({
          context: {
            tenantId: command.tenantId,
            employeeId: command.actorEmployeeId,
            principalType: 'agent',
            subprocessId: command.subprocessId,
          },
          selection: command.selection,
          task,
          membershipCanRelease: membership.mandate.canReleaseTeamWork,
        })
        if (evaluation.outcome === 'rejected') {
          return {
            status: 'rejected',
            code: evaluation.code,
            message: 'the locked task rejected the exact voluntary release',
            taskRef: command.selection.taskRef,
            blockingReasons: evaluation.blockingReasons,
            idempotencyKey,
            correlationId,
          }
        }
        if (
          !session ||
          !exactSession({
            session,
            tenantId: command.tenantId,
            employeeId: command.actorEmployeeId,
            taskRef: command.selection.taskRef,
          })
        ) {
          return {
            status: 'rejected',
            code: 'RELEASE_CONFLICT',
            message: 'the canonical claimed-work session is missing or mismatched',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TASK_VERSION_STALE'],
            idempotencyKey,
            correlationId,
          }
        }
        const actionLogId = idFactory()
        const action: Extract<CoreEngineSharedWorkAction, { type: 'work.release' }> = {
          type: SHARED_WORK_RELEASE_ACTION,
          intentType: SHARED_WORK_RELEASE_INTENT,
          actionLogId,
          idempotencyKey,
          correlationId,
          executionFence: executionFence(command),
          taskTransition: {
            taskRef: command.selection.taskRef,
            expectedUpdatedAt: command.selection.expectedUpdatedAt,
            expectedVersion: command.selection.expectedVersion,
            nextVersion: command.selection.expectedVersion + 1,
            previousAssignedEmployeeId: command.actorEmployeeId,
            assignedEmployeeId: null,
            previousAssignmentSource: 'self_claim',
            assignmentSource: 'explicit',
            reasonRef: command.selection.reasonRef,
            preservedPartialRefs: [...command.selection.preservedPartialRefs],
          },
          // The existing, locked canonical Task session is the release destination. Re-running
          // ensureTaskSession here would reset its due clock and schedule a no-op owner wake after
          // release has already completed the assignment transition.
          canonicalSession: session,
          pendingEvent: {
            eventId: idFactory(),
            sessionId: session.sessionId,
            eventType: 'team.work.released',
            dedupeKey: `team.work.released:${command.selection.taskRef}:${command.selection.expectedVersion + 1}`,
            taskRef: command.selection.taskRef,
          },
          policyEvidence: policyEvidence({
            operation: 'release',
            employeeId: command.actorEmployeeId,
            membership,
            eligibilityReasons: ['TEAM_MEMBER'],
          }),
        }
        const committed = await trx.commitReleaseWithRuntimeFenceAndOcc({
          intent: { type: SHARED_WORK_RELEASE_INTENT, command },
          action,
          origin,
          task,
          membership,
        })
        if (committed === 'runtime_fence_mismatch') {
          throw new SharedWorkMutationAbort('release', {
            status: 'rejected',
            code: 'RELEASE_RUNTIME_FENCE_MISMATCH',
            message: 'the exact runtime lease expired or changed at the durable mutation fence',
            taskRef: command.selection.taskRef,
            blockingReasons: [],
            idempotencyKey,
            correlationId,
          })
        }
        if (committed === 'release_conflict') {
          throw new SharedWorkMutationAbort('release', {
            status: 'rejected',
            code: 'RELEASE_CONFLICT',
            message: 'the task assignment changed during the atomic release',
            taskRef: command.selection.taskRef,
            blockingReasons: ['TASK_VERSION_STALE'],
            idempotencyKey,
            correlationId,
          })
        }
        return {
          status: 'accepted',
          code: 'RELEASED',
          actionLogId,
          taskRef: command.selection.taskRef,
          preservedPartialRefs: command.selection.preservedPartialRefs,
          idempotencyKey,
          correlationId,
        }
      })
      .catch((error: unknown) => {
        if (error instanceof SharedWorkMutationAbort && error.operation === 'release') {
          return error.result as CoreEngineSharedWorkReleaseResult
        }
        throw error
      })
  }

  /** Recovery can only release safely or escalate; it never selects a successor employee. */
  planRecovery(input: {
    taskRef: SharedWorkRecoveryPlan['taskRef']
    safeToRelease: boolean
    reasonRef: `${string}:${string}`
    preservedPartialRefs: readonly `${string}:${string}`[]
  }): SharedWorkRecoveryPlan {
    return planSharedWorkRecovery(input)
  }
}

// The productive singleton (`coreEngineSharedWorkAuthority`, `discoveryReady: true`, bound to the
// real discovery and mutation adapters) is composed and exported from
// `./sharedWorkDiscoveryPersistencePort` rather than from this file. That module already has to
// import the types and class defined here to implement the discovery and transaction ports;
// constructing the wired singleton here instead would make this module import back from that one,
// a circular dependency between the two files (same reasoning as `mailboxAuthority.ts` /
// `mailboxPersistencePorts.ts`).
