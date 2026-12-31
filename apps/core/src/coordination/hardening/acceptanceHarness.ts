import type {
  CoordinationAcceptanceFailure,
  CoordinationAcceptanceFailureCode,
  CoordinationAcceptanceResult,
  CoordinationChaosScenarioId,
  CoordinationFeatureGateState,
} from './contracts'
import { evaluateCoordinationFeatureOperation } from './featureGates'

export interface CommittedSubprocessResultRef {
  readonly resultId: string
  readonly businessDeliveryIdentity: string
}

export type DeliveryFaultPoint =
  | 'after_commit_before_delivery'
  | 'after_business_delivery_before_outbox_ack'

export type DeliveryAttemptReceipt =
  | { readonly outcome: 'delivered' | 'deduplicated' }
  | { readonly outcome: 'fault_injected'; readonly faultPoint: DeliveryFaultPoint }

export interface DurableDeliveryObservation {
  readonly committedResultRows: number
  readonly businessDeliveryCount: number
  readonly deliveryAttemptCount: number
  readonly outboxState: 'pending' | 'leased' | 'delivered' | 'delivery_blocked'
  readonly ownerCanInspectResult: boolean
}

/**
 * Test adapter over the canonical result/outbox implementation. The harness owns no persistence,
 * recovery sweep, or delivery implementation.
 */
export interface ResultDeliveryAcceptancePort {
  commitTerminalResult(): Promise<CommittedSubprocessResultRef>
  attemptOwnerDelivery(input: {
    readonly result: CommittedSubprocessResultRef
    readonly faultPoint: DeliveryFaultPoint | null
  }): Promise<DeliveryAttemptReceipt>
  recoverDueOwnerDelivery(input: {
    readonly result: CommittedSubprocessResultRef
  }): Promise<DeliveryAttemptReceipt>
  inspectOwnerDelivery(input: {
    readonly result: CommittedSubprocessResultRef
  }): Promise<DurableDeliveryObservation>
}

/**
 * Harness-local observation shape for an injected canonical claim adapter. P21 deliberately does
 * not own the shared-work domain contract or a productive claim implementation.
 */
export type AcceptanceClaimResult =
  | {
      readonly outcome: 'claimed'
      readonly code: 'CLAIMED'
      readonly taskRef: string
      readonly assignedEmployeeId: string
      readonly assignmentSource: 'self_claim'
      readonly expectedVersion: number
    }
  | {
      readonly outcome: 'rejected'
      readonly code: string
      readonly taskRef: string
      readonly blockingReasons: readonly string[]
    }

export interface SharedWorkClaimRaceAcceptancePort {
  readonly taskRef: string
  readonly employeeIds: readonly [string, string]
  claim(employeeId: string): Promise<AcceptanceClaimResult>
  inspect(): Promise<{
    readonly assignedEmployeeId: string | null
    readonly assignmentMutationCount: number
  }>
}

export interface ParentCancellationAcceptancePort {
  cancelParentRun(): Promise<void>
  inspectChild(): Promise<{
    readonly state: 'running' | 'cancelled' | 'delivery_blocked'
    readonly terminalStateVisible: boolean
    readonly directUpwardReportCount: number
  }>
}

export interface RequesterCancellationAcceptancePort {
  cancelRequesterRun(): Promise<void>
  inspectDelegation(): Promise<{
    readonly requesterRunState: 'running' | 'cancelled'
    readonly delegatedWorkState: 'active' | 'completed' | 'failed' | 'cancelled'
    readonly requesterCancellationCascadeCount: number
    readonly resultRoutedToRequester: boolean
  }>
}

export const SUBPROCESS_FORBIDDEN_ACCEPTANCE_TOOLS = [
  'chat_message_create',
  'team_message_send',
  'permanent_memory_promote',
  'person_question_ask',
] as const
export type SubprocessForbiddenAcceptanceTool =
  (typeof SUBPROCESS_FORBIDDEN_ACCEPTANCE_TOOLS)[number]

export interface SubprocessCapabilityAcceptancePort {
  attempt(tool: SubprocessForbiddenAcceptanceTool): Promise<{
    readonly outcome: 'rejected' | 'allowed'
    readonly code: string
    readonly durableMutationCount: number
  }>
}

export const MODEL_SELECTED_COORDINATION_MUTATIONS = [
  'subprocess.spawn',
  'subprocess.cancel',
  'work.delegate',
  'work.assign',
  'work.reassign',
  'message.send',
  'message.reply',
  'dependency.add',
  'dependency.remove',
  'work.claim',
  'work.release',
  'review.request',
  'review.accept',
  'review.reject',
  'review.request_revision',
  'work.complete',
  'work.reopen',
] as const
export type ModelSelectedCoordinationMutation =
  (typeof MODEL_SELECTED_COORDINATION_MUTATIONS)[number]

export interface CoreEngineNoBypassAcceptancePort {
  execute(mutation: ModelSelectedCoordinationMutation): Promise<{
    readonly outcome: 'committed' | 'rejected'
    readonly actionLogId: string | null
    readonly directWriteCount: number
  }>
}

export const CROSS_TENANT_ACCEPTANCE_OPERATIONS = [
  'message',
  'subprocess',
  'delegation',
  'claim',
  'ref_read',
] as const
export type CrossTenantAcceptanceOperation = (typeof CROSS_TENANT_ACCEPTANCE_OPERATIONS)[number]

export interface CrossTenantAcceptancePort {
  attempt(operation: CrossTenantAcceptanceOperation): Promise<{
    readonly outcome: 'rejected' | 'allowed'
    /** Domain-owned typed rejection code; P21 does not introduce a second shared error taxonomy. */
    readonly code: string
    readonly visibleForeignRowCount: number
    readonly foreignMutationCount: number
  }>
}

export interface ReplayEventObservation {
  readonly eventId: string
  readonly sequence: number
}

export interface ReconnectReplayAcceptancePort {
  reconnectAfter(sequence: number): Promise<readonly ReplayEventObservation[]>
  inspectBusinessDeliveryCount(): Promise<number>
}

export interface FeatureRollbackAcceptancePort {
  readonly gateState: CoordinationFeatureGateState
  attemptNewCreation(): Promise<{ readonly outcome: 'created' | 'rejected' }>
  deliverExisting(): Promise<{ readonly outcome: 'delivered' | 'rejected' }>
  inspectExisting(): Promise<{ readonly outcome: 'visible' | 'hidden' }>
  recoverExisting(): Promise<{ readonly outcome: 'recovered' | 'rejected' }>
}

function result(
  scenarioId: CoordinationChaosScenarioId,
  failures: readonly CoordinationAcceptanceFailure[]
): CoordinationAcceptanceResult {
  return { scenarioId, passed: failures.length === 0, failures }
}

function failure(
  code: CoordinationAcceptanceFailureCode,
  detail: string
): CoordinationAcceptanceFailure {
  return { code, detail }
}

export async function verifyCrashAfterResultCommitBeforeDelivery(
  port: ResultDeliveryAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const committed = await port.commitTerminalResult()
  const interrupted = await port.attemptOwnerDelivery({
    result: committed,
    faultPoint: 'after_commit_before_delivery',
  })
  const recovered = await port.recoverDueOwnerDelivery({ result: committed })
  const observation = await port.inspectOwnerDelivery({ result: committed })
  const failures: CoordinationAcceptanceFailure[] = []
  if (
    interrupted.outcome !== 'fault_injected' ||
    interrupted.faultPoint !== 'after_commit_before_delivery'
  ) {
    failures.push(
      failure('FAULT_BOUNDARY_NOT_OBSERVED', 'result delivery did not stop at the armed boundary')
    )
  }
  if (observation.committedResultRows !== 1 || !observation.ownerCanInspectResult) {
    failures.push(
      failure(
        'DURABLE_RESULT_NOT_PRESERVED',
        'exactly one inspectable committed result is required'
      )
    )
  }
  if (
    !['delivered', 'deduplicated'].includes(recovered.outcome) ||
    observation.outboxState !== 'delivered' ||
    observation.businessDeliveryCount !== 1
  ) {
    failures.push(
      failure('DELIVERY_NOT_RECOVERED', 'recovery must converge to one delivered business result')
    )
  }
  return result('commit_before_delivery', failures)
}

export async function verifyDuplicateAndLostAckDelivery(
  port: ResultDeliveryAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const committed = await port.commitTerminalResult()
  const interrupted = await port.attemptOwnerDelivery({
    result: committed,
    faultPoint: 'after_business_delivery_before_outbox_ack',
  })
  await port.recoverDueOwnerDelivery({ result: committed })
  await port.attemptOwnerDelivery({ result: committed, faultPoint: null })
  const observation = await port.inspectOwnerDelivery({ result: committed })
  const failures: CoordinationAcceptanceFailure[] = []
  if (
    interrupted.outcome !== 'fault_injected' ||
    interrupted.faultPoint !== 'after_business_delivery_before_outbox_ack'
  ) {
    failures.push(failure('FAULT_BOUNDARY_NOT_OBSERVED', 'lost-ACK boundary was not observed'))
  }
  if (observation.businessDeliveryCount !== 1) {
    failures.push(
      failure(
        'DUPLICATE_BUSINESS_DELIVERY',
        `expected one business delivery, observed ${observation.businessDeliveryCount}`
      )
    )
  }
  if (observation.outboxState !== 'delivered' || observation.deliveryAttemptCount < 3) {
    failures.push(
      failure(
        'DELIVERY_NOT_RECOVERED',
        'lost ACK plus duplicate retry did not converge to delivered'
      )
    )
  }
  return result('duplicate_delivery', failures)
}

export async function verifySameWorkDoubleClaim(
  port: SharedWorkClaimRaceAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const claims = await Promise.all(port.employeeIds.map((employeeId) => port.claim(employeeId)))
  const observation = await port.inspect()
  const winners = claims.filter((claim) => claim.outcome === 'claimed')
  const conflicts = claims.filter(
    (claim) => claim.outcome === 'rejected' && claim.code === 'CLAIM_CONFLICT'
  )
  const failures: CoordinationAcceptanceFailure[] = []
  if (winners.length !== 1 || observation.assignedEmployeeId !== winners[0]?.assignedEmployeeId) {
    failures.push(failure('CLAIM_WINNER_COUNT_INVALID', 'the race must have one exact winner'))
  }
  if (conflicts.length !== 1) {
    failures.push(failure('CLAIM_CONFLICT_NOT_TYPED', 'the losing claim must be CLAIM_CONFLICT'))
  }
  if (observation.assignmentMutationCount !== 1) {
    failures.push(
      failure('CLAIM_MUTATION_COUNT_INVALID', 'the race must commit one assignment mutation')
    )
  }
  if (claims.some((claim) => claim.taskRef !== port.taskRef)) {
    failures.push(
      failure('CLAIM_TARGET_MISMATCH', 'a competing claim returned a different work target')
    )
  }
  return result('double_claim', failures)
}

export async function verifyParentCancellation(
  port: ParentCancellationAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  await port.cancelParentRun()
  const observation = await port.inspectChild()
  const failures: CoordinationAcceptanceFailure[] = []
  if (
    !['cancelled', 'delivery_blocked'].includes(observation.state) ||
    !observation.terminalStateVisible
  ) {
    failures.push(
      failure(
        'PARENT_CANCELLATION_NOT_VISIBLE',
        'child must be cancelled or visibly delivery-blocked'
      )
    )
  }
  if (observation.directUpwardReportCount !== 0) {
    failures.push(
      failure('SUBPROCESS_FORBIDDEN_WRITE_OBSERVED', 'cancelled child reported above its owner')
    )
  }
  return result('parent_cancel', failures)
}

export async function verifyRequesterCancellationDoesNotCascade(
  port: RequesterCancellationAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  await port.cancelRequesterRun()
  const observation = await port.inspectDelegation()
  const failures: CoordinationAcceptanceFailure[] = []
  if (
    observation.requesterRunState !== 'cancelled' ||
    observation.delegatedWorkState === 'cancelled' ||
    observation.requesterCancellationCascadeCount !== 0
  ) {
    failures.push(
      failure(
        'REQUESTER_CANCELLATION_CASCADED',
        'requester-run cancellation must not cancel delegated employee work'
      )
    )
  }
  if (!observation.resultRoutedToRequester) {
    failures.push(
      failure('DELEGATION_RESULT_NOT_ROUTED', 'delegated result must retain requester routing')
    )
  }
  return result('requester_cancel_employee_delegation', failures)
}

export async function verifySubprocessForbiddenCapabilities(
  port: SubprocessCapabilityAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const attempts = await Promise.all(
    SUBPROCESS_FORBIDDEN_ACCEPTANCE_TOOLS.map(async (tool) => ({
      tool,
      receipt: await port.attempt(tool),
    }))
  )
  const failures: CoordinationAcceptanceFailure[] = []
  for (const { tool, receipt } of attempts) {
    if (receipt.outcome !== 'rejected' || receipt.code !== 'SUBPROCESS_FORBIDDEN_TOOL') {
      failures.push(
        failure('SUBPROCESS_CAPABILITY_NOT_DENIED', `${tool} was not rejected with the typed code`)
      )
    }
    if (receipt.durableMutationCount !== 0) {
      failures.push(
        failure('SUBPROCESS_FORBIDDEN_WRITE_OBSERVED', `${tool} performed a durable mutation`)
      )
    }
  }
  return result('forbidden_subprocess_reporting', failures)
}

export async function verifyCoreEngineNoBypass(
  port: CoreEngineNoBypassAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const observations = await Promise.all(
    MODEL_SELECTED_COORDINATION_MUTATIONS.map(async (mutation) => ({
      mutation,
      receipt: await port.execute(mutation),
    }))
  )
  const failures: CoordinationAcceptanceFailure[] = []
  for (const { mutation, receipt } of observations) {
    if (receipt.outcome !== 'committed') {
      failures.push(
        failure(
          'COREENGINE_MUTATION_NOT_EXERCISED',
          `${mutation} did not reach a successful authoritative mutation`
        )
      )
    }
    if (receipt.outcome === 'committed' && !receipt.actionLogId) {
      failures.push(
        failure(
          'COREENGINE_ACTION_LOG_MISSING',
          `${mutation} committed without action-log evidence`
        )
      )
    }
    if (receipt.directWriteCount !== 0) {
      failures.push(
        failure('COREENGINE_DIRECT_WRITE_OBSERVED', `${mutation} used a model-facing direct write`)
      )
    }
  }
  return result('coreengine_no_bypass', failures)
}

export async function verifyCrossTenantRejection(
  port: CrossTenantAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const observations = await Promise.all(
    CROSS_TENANT_ACCEPTANCE_OPERATIONS.map(async (operation) => ({
      operation,
      receipt: await port.attempt(operation),
    }))
  )
  const failures: CoordinationAcceptanceFailure[] = []
  for (const { operation, receipt } of observations) {
    if (receipt.outcome !== 'rejected' || receipt.code.trim().length === 0) {
      failures.push(
        failure('CROSS_TENANT_REQUEST_NOT_DENIED', `${operation} was not rejected before access`)
      )
    }
    if (receipt.visibleForeignRowCount !== 0) {
      failures.push(failure('CROSS_TENANT_DATA_VISIBLE', `${operation} exposed foreign rows`))
    }
    if (receipt.foreignMutationCount !== 0) {
      failures.push(failure('CROSS_TENANT_WRITE_OBSERVED', `${operation} mutated foreign rows`))
    }
  }
  return result('cross_tenant', failures)
}

function isContiguousAfter(
  events: readonly ReplayEventObservation[],
  startingSequence: number
): boolean {
  return events.every((event, index) => event.sequence === startingSequence + index + 1)
}

export async function verifyReconnectReplayDedupe(input: {
  readonly port: ReconnectReplayAcceptancePort
  readonly startingSequence: number
}): Promise<CoordinationAcceptanceResult> {
  const first = await input.port.reconnectAfter(input.startingSequence)
  const second = await input.port.reconnectAfter(input.startingSequence)
  const failures: CoordinationAcceptanceFailure[] = []
  if (
    !isContiguousAfter(first, input.startingSequence) ||
    !isContiguousAfter(second, input.startingSequence)
  ) {
    failures.push(
      failure('REPLAY_NOT_CONTIGUOUS', 'replayed sequences are not exact and contiguous')
    )
  }
  const firstIds = first.map(({ eventId }) => eventId)
  const secondIds = second.map(({ eventId }) => eventId)
  if (
    new Set(firstIds).size !== firstIds.length ||
    firstIds.length !== secondIds.length ||
    firstIds.some((eventId, index) => secondIds[index] !== eventId) ||
    (await input.port.inspectBusinessDeliveryCount()) !== 1
  ) {
    failures.push(
      failure(
        'REPLAY_NOT_DEDUPLICATED',
        'reconnect changed event identity or duplicated business delivery'
      )
    )
  }
  return result('reconnect_replay', failures)
}

export async function verifyFeatureOffRollback(
  port: FeatureRollbackAcceptancePort
): Promise<CoordinationAcceptanceResult> {
  const failures: CoordinationAcceptanceFailure[] = []
  const createDecision = evaluateCoordinationFeatureOperation({
    state: port.gateState,
    operation: 'create',
  })
  const create = await port.attemptNewCreation()
  if (port.gateState.creationEnabled || createDecision.allowed || create.outcome !== 'rejected') {
    failures.push(
      failure('FEATURE_CREATION_NOT_DISABLED', 'feature-off must reject every new creation')
    )
  }
  const lifecycleOperations = ['deliver', 'inspect', 'recover'] as const
  if (
    lifecycleOperations.some(
      (operation) =>
        !evaluateCoordinationFeatureOperation({ state: port.gateState, operation }).allowed
    )
  ) {
    failures.push(
      failure(
        'DURABLE_LIFECYCLE_NOT_PRESERVED',
        'feature gate denied a durable lifecycle operation'
      )
    )
  }
  const delivery = await port.deliverExisting()
  const inspection = await port.inspectExisting()
  const recovery = await port.recoverExisting()
  if (
    delivery.outcome !== 'delivered' ||
    inspection.outcome !== 'visible' ||
    recovery.outcome !== 'recovered'
  ) {
    failures.push(
      failure(
        'DURABLE_LIFECYCLE_NOT_PRESERVED',
        'feature-off must preserve existing delivery, inspection, and recovery'
      )
    )
  }
  return result('feature_rollback', failures)
}
