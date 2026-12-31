import {
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  stableOperationId,
  type AtomicObjectRef,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitHeadRecord,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type AtomicUnitStore,
  type AtomicUnitTransaction,
  type HeadExposureState,
  type UnitLifecycleState,
} from './AtomicUnitStore'
import type {
  ConfidenceValue,
  ConfirmationState,
  SourceClass,
  SupportState,
} from './AtomicUnitTypes'

const MAX_INVALIDATION_BATCH = 1_000

/**
 * Head exposure that legally pairs with a transition's next state.
 *
 * `atomic_unit_fence_head_v1` rejects any head mutation whose paired transition does not match one
 * of `active`/`active`, `contested`/`contradicted`, `inactive`/`inactive`, or `hidden` with
 * `invalidated`, `expired` or `archived`. Only the states a head can be cleared into appear here:
 * `superseded` has no pairing at all, because supersession moves a head onto the winning unit
 * rather than clearing it.
 */
const CLEARED_HEAD_EXPOSURE: Partial<Record<UnitLifecycleState, HeadExposureState>> = {
  contradicted: 'contested',
  invalidated: 'hidden',
  expired: 'hidden',
  archived: 'hidden',
}

/**
 * An equal-state audit event is legal only as `reassessed`, `evidence_changed` or
 * `head_reaffirmed`; the deterministic evaluator uses `reassessed`. Writing the source event type
 * unconditionally would violate `atomic_unit_transition_legal_state_check` for every reassessment
 * that changes an assessment without changing lifecycle state.
 */
function resolveTransitionType(
  previousState: UnitLifecycleState,
  nextState: UnitLifecycleState,
  eventType: AtomicUnitSourceLifecycleEventType
): string {
  return previousState === nextState ? 'reassessed' : eventType
}

export type AtomicUnitSourceLifecycleEventType =
  | 'content_changed'
  | 'retracted'
  | 'expired'
  | 'source_deleted'
  | 'object_deleted'
  | 'audience_changed'
  | 'sensitivity_changed'
  | 'no_ai_usage_enabled'
  | 'no_ai_usage_disabled'
  | 'retention_changed'
  /**
   * The tenant's admission rules contracted, so this source is no longer eligible to back durable
   * semantic state. The source object itself is unchanged: it exists, is visible, and its version,
   * hash, audience, sensitivity and privacy flags are untouched. Distinct from every other event
   * for that reason, and because it must stay reversible (AU0 §9, §10.1).
   */
  | 'admission_policy_contracted'

export interface AtomicUnitSourceLifecycleEvent {
  operationId: string
  tenantId: string
  workspaceKey: string
  source: AtomicObjectRef
  sourceVersion?: string
  sourceHash?: string
  policyVersion: number
  type: AtomicUnitSourceLifecycleEventType
  occurredAt: Date
}

export interface AtomicUnitLifecycleDecision {
  changed: boolean
  previousState: UnitLifecycleState
  nextState: UnitLifecycleState
  supportState: SupportState
  confirmationState: ConfirmationState
  authorityClass: SourceClass
  confidenceKind: ConfidenceValue['kind']
  limitations: readonly string[]
  sourceSetHash: string
  evidenceSetHash: string
  authorityPolicyVersion: string
  labelPolicyVersion: string
  reasonCode: string
  removeFromCurrentHead: boolean
}

/** The AU1-B deterministic evaluator owns support, authority, and policy semantics. */
export interface AtomicUnitLifecycleEvaluatorContract {
  reassess(input: {
    transaction: AtomicUnitTransaction
    event: AtomicUnitSourceLifecycleEvent
    unit: AtomicUnitRecord
  }): Promise<AtomicUnitLifecycleDecision>
}

export interface AtomicUnitLifecycleBatchResult {
  operationId: string
  processed: number
  changed: number
  lastUnitId?: string
  hasMore: boolean
}

export class AtomicUnitLifecycleService {
  constructor(
    private readonly store: AtomicUnitStore,
    private readonly evaluator: AtomicUnitLifecycleEvaluatorContract,
    private readonly now: () => Date = () => new Date()
  ) {}

  async invalidateSource(
    event: AtomicUnitSourceLifecycleEvent,
    input: { afterUnitId?: string; limit?: number } = {}
  ): Promise<AtomicUnitLifecycleBatchResult> {
    const limit = input.limit ?? MAX_INVALIDATION_BATCH
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_INVALIDATION_BATCH) {
      throw new RangeError(
        `Lifecycle invalidation batch must be between 1 and ${MAX_INVALIDATION_BATCH}.`
      )
    }

    const unitIds = await this.store.adapter.listDependentUnitIds({
      tenantId: event.tenantId,
      workspaceKey: event.workspaceKey,
      source: event.source,
      afterUnitId: input.afterUnitId,
      limit: limit + 1,
    })
    const page = unitIds.slice(0, limit)
    let changed = 0
    for (const unitId of page) {
      if (await this.invalidateUnit(event, unitId)) changed += 1
    }
    return {
      operationId: event.operationId,
      processed: page.length,
      changed,
      lastUnitId: page.at(-1),
      hasMore: unitIds.length > limit,
    }
  }

  private async invalidateUnit(
    event: AtomicUnitSourceLifecycleEvent,
    unitId: string
  ): Promise<boolean> {
    return this.store.transaction(async (transaction) => {
      const operationId = stableOperationId('atomic-unit-lifecycle-assessment-v1', {
        sourceLifecycleOperationId: event.operationId,
        unitId,
      })
      if (await transaction.getAssessmentByOperation(operationId)) return false

      const unit = await transaction.getUnit(unitId)
      if (!unit)
        throw new AtomicUnitConflictError('A source dependency references a missing assertion.')
      if (unit.tenantId !== event.tenantId || unit.workspaceKey !== event.workspaceKey) {
        throw new AtomicUnitConflictError(
          'Source lifecycle dependency crossed tenant or workspace scope.'
        )
      }

      await this.revalidateSourceEvent(transaction, event)
      const decision = await this.evaluator.reassess({ transaction, event, unit })
      if (!decision.changed) return false
      const now = this.now()
      const assessment = buildLifecycleAssessment(unit, decision, operationId, now)
      await transaction.appendAssessment(assessment)

      const transitionType = resolveTransitionType(
        decision.previousState,
        decision.nextState,
        event.type
      )
      const transitionOperationId = stableOperationId('atomic-unit-lifecycle-transition-v1', {
        unitId,
        transitionType,
        causeOperation: event.operationId,
        desiredNextState: decision.nextState,
      })
      await transaction.appendTransition({
        id: stableOperationId('atomic-unit-transition-row-v1', transitionOperationId),
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        unitId,
        sequence: await transaction.nextTransitionSequence(unitId),
        previousState: decision.previousState,
        nextState: decision.nextState,
        transitionType,
        reasonCode: decision.reasonCode,
        actorType: 'deterministic_lifecycle',
        operationId: transitionOperationId,
        effectiveAt: event.occurredAt,
        createdAt: now,
      })

      if (decision.removeFromCurrentHead) {
        const heads = [...(await transaction.listHeadsForUnit(unitId))].sort((left, right) =>
          JSON.stringify(left.key).localeCompare(JSON.stringify(right.key))
        )
        if (heads.length > 32) {
          throw new AtomicUnitConflictError(
            'One lifecycle transaction cannot fence more than 32 heads.'
          )
        }
        for (const head of heads) {
          await this.clearHead(transaction, event, unit, decision, head, now)
        }
      }

      await this.revalidateSourceEvent(transaction, event)
      return true
    })
  }

  private async revalidateSourceEvent(
    transaction: AtomicUnitTransaction,
    event: AtomicUnitSourceLifecycleEvent
  ): Promise<void> {
    if (!event.sourceVersion || !event.sourceHash || !/^[a-f0-9]{64}$/i.test(event.sourceHash)) {
      throw new AtomicUnitConflictError(
        'Source lifecycle events require an exact source version and 32-byte source hash.'
      )
    }
    const address: AtomicUnitSourceAddress = {
      object: event.source,
      sourceVersion: event.sourceVersion,
      sourceHash: event.sourceHash,
      addressHash: event.sourceHash,
      role: 'context',
      policyVersion: event.policyVersion,
      sensitivity: 'internal',
      observedAt: event.occurredAt,
      policySnapshot: {
        policy_version: event.policyVersion,
        lifecycle_event_type: event.type,
      },
    }
    const policy = await transaction.getSourcePolicy(event.tenantId, event.workspaceKey, address)
    if (!policy)
      throw new AtomicUnitFenceError('Source policy disappeared before lifecycle commit.')
    if (policy.policyVersion > event.policyVersion) {
      throw new AtomicUnitFenceError(
        'A newer source policy version superseded this lifecycle event.'
      )
    }
    if (policy.policyVersion !== event.policyVersion) {
      throw new AtomicUnitFenceError(
        'Source policy version is not committed for this lifecycle event.'
      )
    }
  }

  private async clearHead(
    transaction: AtomicUnitTransaction,
    event: AtomicUnitSourceLifecycleEvent,
    unit: AtomicUnitRecord,
    decision: AtomicUnitLifecycleDecision,
    head: AtomicUnitHeadRecord,
    now: Date
  ): Promise<void> {
    const resultingVersion = head.headVersion + 1
    // The database pairs head exposure with the transition's next state and rejects any other
    // combination, so the exposure is derived from the decision rather than fixed.
    const exposureState = CLEARED_HEAD_EXPOSURE[decision.nextState]
    if (!exposureState) {
      throw new AtomicUnitConflictError(
        `A head cannot be cleared into lifecycle state ${decision.nextState}.`
      )
    }
    const operationId = stableOperationId('atomic-unit-head-transition-v1', {
      headKey: head.key,
      resultingVersion,
      causeOperation: event.operationId,
    })
    await transaction.appendTransition({
      id: stableOperationId('atomic-unit-transition-row-v1', operationId),
      tenantId: unit.tenantId,
      workspaceKey: unit.workspaceKey,
      unitId: unit.id,
      sequence: await transaction.nextTransitionSequence(unit.id),
      previousState: decision.previousState,
      nextState: decision.nextState,
      transitionType: 'head_invalidated',
      reasonCode: decision.reasonCode,
      actorType: 'deterministic_lifecycle',
      operationId,
      headKey: head.key,
      priorHeadUnitId: head.currentUnitId,
      priorAssessmentId: head.currentAssessmentId,
      priorContradictionGroupId: head.contradictionGroupId,
      priorHeadExposureState: head.exposureState,
      nextHeadExposureState: exposureState,
      expectedHeadVersion: head.headVersion,
      resultingHeadVersion: resultingVersion,
      effectiveAt: event.occurredAt,
      createdAt: now,
    })
    const updated = await transaction.compareAndSetHead({
      key: head.key,
      expectedVersion: head.headVersion,
      next: {
        currentUnitId: undefined,
        currentAssessmentId: undefined,
        contradictionGroupId: undefined,
        exposureState,
        winningOperationId: operationId,
        updatedAt: now,
      },
    })
    if (!updated) throw new AtomicUnitFenceError('Lifecycle invalidation lost a head fence.')
  }
}

function buildLifecycleAssessment(
  unit: AtomicUnitRecord,
  decision: AtomicUnitLifecycleDecision,
  operationId: string,
  now: Date
): AtomicUnitAssessmentRecord {
  return {
    id: stableOperationId('atomic-unit-assessment-row-v1', operationId),
    unitId: unit.id,
    tenantId: unit.tenantId,
    workspaceKey: unit.workspaceKey,
    supportState: decision.supportState,
    confirmationState: decision.confirmationState,
    authorityClass: decision.authorityClass,
    confidenceKind: decision.confidenceKind,
    limitations: decision.limitations,
    sourceSetHash: decision.sourceSetHash,
    evidenceSetHash: decision.evidenceSetHash,
    authorityPolicyVersion: decision.authorityPolicyVersion,
    labelPolicyVersion: decision.labelPolicyVersion,
    assessorKind: 'deterministic_lifecycle',
    assessorVersion: 'v1',
    operationId,
    createdAt: now,
  }
}
