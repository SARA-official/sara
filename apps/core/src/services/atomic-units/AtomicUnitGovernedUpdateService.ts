import {
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import {
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  canonicalJson,
  stableOperationId,
  type AtomicObjectRef,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitRecord,
  type AtomicUnitStore,
  type AtomicUnitTransaction,
  type HeadExposureState,
} from './AtomicUnitStore'

export type AtomicUnitGovernedUserAction = 'correct' | 'invalidate' | 'retract' | 'forget'

export interface AtomicUnitGovernedPolicyFence {
  readonly revision: string
  readonly policyVersion: number
  readonly deleted: boolean
  readonly noAiUsage: boolean
}

export interface AtomicUnitGovernedUpdatePolicyPort {
  readForCommit(input: {
    readonly transaction: AtomicUnitTransaction
    readonly tenantId: string
    readonly workspaceKey: string
    readonly unit: AtomicUnitRecord
  }): Promise<AtomicUnitGovernedPolicyFence>
}

export interface AtomicUnitGovernedUpdateEvaluator {
  assess(input: {
    readonly transaction: AtomicUnitTransaction
    readonly unit: AtomicUnitRecord
    readonly action: AtomicUnitGovernedUserAction
    readonly policy: AtomicUnitGovernedPolicyFence
  }): Promise<
    Omit<
      AtomicUnitAssessmentRecord,
      'id' | 'unitId' | 'tenantId' | 'workspaceKey' | 'operationId' | 'createdAt'
    >
  >
}

export interface AtomicUnitCorrectionCandidatePort {
  createUserCorrection(input: {
    readonly operationId: string
    readonly tenantId: string
    readonly workspaceKey: string
    readonly priorUnitId: string
    readonly actor: AtomicObjectRef
    readonly proposal: unknown
  }): Promise<{ readonly candidateId: string }>
}

export interface AtomicUnitCanonicalUpdateProposalPort {
  propose(input: {
    readonly operationId: string
    readonly tenantId: string
    readonly actor: AtomicObjectRef
    readonly correctionCandidateId: string
    readonly command: unknown
  }): Promise<{ readonly proposalId: string; readonly status: 'pending_confirmation' | 'preview' }>
}

interface AtomicUnitGovernedUpdateBaseInput {
  readonly scope: AtomicUnitAu7Scope
  readonly tenantId: string
  readonly workspaceKey: string
  readonly unitId: string
  readonly actor: AtomicObjectRef
  readonly requestId: string
  readonly reasonCode: string
  readonly expectedPolicyRevision: string
  readonly expectedHeadVersions: Readonly<Record<string, number>>
}

export type AtomicUnitGovernedUpdateInput = AtomicUnitGovernedUpdateBaseInput &
  (
    | {
        readonly action: 'correct'
        readonly correctionProposal: unknown
        readonly canonicalUpdateCommand?: unknown
      }
    | { readonly action: 'invalidate' }
    | { readonly action: 'retract' }
    | { readonly action: 'forget' }
  )

export interface AtomicUnitGovernedUpdateResult {
  readonly schema: 'sara.atomic-unit-governed-update-result.v1'
  readonly operationId: string
  readonly action: AtomicUnitGovernedUserAction
  readonly unitId: string
  readonly nextState: 'superseded' | 'invalidated'
  readonly exposureState: 'inactive' | 'hidden'
  readonly assessmentId: string
  readonly transitionOperationIds: readonly string[]
  readonly correctionCandidateId: string | null
  readonly canonicalUpdateProposal: {
    readonly proposalId: string
    readonly status: 'pending_confirmation' | 'preview'
  } | null
  readonly replacementBlockedByPolicy: boolean
  readonly auditContentPolicy: 'lineage_only' | 'tombstone_only'
  readonly exactRetry: boolean
}

interface AppliedGovernedUpdate {
  readonly unit: AtomicUnitRecord
  readonly assessmentId: string
  readonly transitionOperationIds: readonly string[]
  readonly policy: AtomicUnitGovernedPolicyFence
  readonly exactRetry: boolean
}

/** User intent changes semantic state only; canonical mutation remains proposal-only. */
export class AtomicUnitGovernedUpdateService {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly store: AtomicUnitStore,
    private readonly policy: AtomicUnitGovernedUpdatePolicyPort,
    private readonly evaluator: AtomicUnitGovernedUpdateEvaluator,
    private readonly corrections?: AtomicUnitCorrectionCandidatePort,
    private readonly canonicalUpdates?: AtomicUnitCanonicalUpdateProposalPort,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async apply(input: AtomicUnitGovernedUpdateInput): Promise<AtomicUnitGovernedUpdateResult> {
    validateInput(input)
    await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'governed_update',
      minimumStage: 'canary',
    })
    const operationId = stableOperationId('atomic-unit-governed-user-action-v1', {
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      requestId: input.requestId,
    })
    const applied = await this.store.transaction((transaction) =>
      this.applyTransaction(transaction, input, operationId)
    )

    let correctionCandidateId: string | null = null
    let canonicalUpdateProposal: AtomicUnitGovernedUpdateResult['canonicalUpdateProposal'] = null
    const replacementBlockedByPolicy =
      input.action === 'correct' && (applied.policy.deleted || applied.policy.noAiUsage)
    if (input.action === 'correct' && !replacementBlockedByPolicy) {
      if (!this.corrections) throw new Error('User correction candidate port is not configured.')
      correctionCandidateId = (
        await this.corrections.createUserCorrection({
          operationId: stableOperationId('atomic-unit-user-correction-candidate-v1', operationId),
          tenantId: input.tenantId,
          workspaceKey: input.workspaceKey,
          priorUnitId: input.unitId,
          actor: input.actor,
          proposal: input.correctionProposal,
        })
      ).candidateId
      if (input.canonicalUpdateCommand !== undefined) {
        if (!this.canonicalUpdates) {
          throw new Error('Canonical update proposal port is not configured.')
        }
        canonicalUpdateProposal = await this.canonicalUpdates.propose({
          operationId: stableOperationId('atomic-unit-canonical-update-proposal-v1', operationId),
          tenantId: input.tenantId,
          actor: input.actor,
          correctionCandidateId,
          command: input.canonicalUpdateCommand,
        })
      }
    }

    return {
      schema: 'sara.atomic-unit-governed-update-result.v1',
      operationId,
      action: input.action,
      unitId: input.unitId,
      nextState: nextState(input.action),
      exposureState: nextExposure(input.action),
      assessmentId: applied.assessmentId,
      transitionOperationIds: applied.transitionOperationIds,
      correctionCandidateId,
      canonicalUpdateProposal,
      replacementBlockedByPolicy,
      auditContentPolicy: input.action === 'forget' ? 'tombstone_only' : 'lineage_only',
      exactRetry: applied.exactRetry,
    }
  }

  private async applyTransaction(
    transaction: AtomicUnitTransaction,
    input: AtomicUnitGovernedUpdateInput,
    operationId: string
  ): Promise<AppliedGovernedUpdate> {
    const assessmentOperationId = stableOperationId(
      'atomic-unit-governed-assessment-v1',
      operationId
    )
    const existingAssessment = await transaction.getAssessmentByOperation(assessmentOperationId)
    const unit = await transaction.getUnit(input.unitId)
    if (!unit || unit.tenantId !== input.tenantId || unit.workspaceKey !== input.workspaceKey) {
      throw new AtomicUnitConflictError('Governed action unit was not found in the tenant scope.')
    }
    if (existingAssessment) {
      if (
        existingAssessment.unitId !== unit.id ||
        !existingAssessment.limitations.includes(`AU7_ACTION_${input.action.toUpperCase()}`)
      ) {
        throw new AtomicUnitConflictError('Governed action idempotency key was reused.')
      }
      const policy = await this.policy.readForCommit({
        transaction,
        tenantId: input.tenantId,
        workspaceKey: input.workspaceKey,
        unit,
      })
      return {
        unit,
        assessmentId: existingAssessment.id,
        transitionOperationIds: expectedTransitionOperationIds(
          operationId,
          Object.keys(input.expectedHeadVersions).sort()
        ),
        policy,
        exactRetry: true,
      }
    }

    const policy = await this.policy.readForCommit({
      transaction,
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      unit,
    })
    if (policy.revision !== input.expectedPolicyRevision) {
      throw new AtomicUnitFenceError('Governed action used a stale source-policy revision.')
    }
    const heads = [...(await transaction.listHeadsForUnit(unit.id))].sort((left, right) =>
      left.key.headKeyHash.localeCompare(right.key.headKeyHash)
    )
    if (heads.length > 32) {
      throw new AtomicUnitConflictError('One governed action cannot fence more than 32 heads.')
    }
    assertHeadFences(heads, input.expectedHeadVersions)
    const now = this.clock()
    const evaluated = await this.evaluator.assess({
      transaction,
      unit,
      action: input.action,
      policy,
    })
    const assessmentId = stableOperationId('atomic-unit-governed-assessment-row-v1', operationId)
    await transaction.appendAssessment({
      ...evaluated,
      id: assessmentId,
      unitId: unit.id,
      tenantId: unit.tenantId,
      workspaceKey: unit.workspaceKey,
      limitations: unique([
        ...evaluated.limitations,
        `AU7_ACTION_${input.action.toUpperCase()}`,
        `REASON_${input.reasonCode}`,
        ...(policy.deleted ? ['SOURCE_DELETED'] : []),
        ...(policy.noAiUsage ? ['NO_AI_USAGE'] : []),
      ]),
      operationId: assessmentOperationId,
      createdAt: now,
    })

    const transitionOperationIds: string[] = []
    const unitTransitionOperationId = stableOperationId(
      'atomic-unit-governed-lifecycle-transition-v1',
      operationId
    )
    transitionOperationIds.push(unitTransitionOperationId)
    await transaction.appendTransition({
      id: stableOperationId('atomic-unit-governed-transition-row-v1', unitTransitionOperationId),
      tenantId: unit.tenantId,
      workspaceKey: unit.workspaceKey,
      unitId: unit.id,
      sequence: await transaction.nextTransitionSequence(unit.id),
      previousState: 'active',
      nextState: nextState(input.action),
      transitionType: `user_${input.action}`,
      reasonCode: input.reasonCode,
      actorType: 'human_user',
      actorObjectRef: input.actor,
      operationId: unitTransitionOperationId,
      effectiveAt: now,
      createdAt: now,
    })

    for (const head of heads) {
      const headOperationId = stableOperationId('atomic-unit-governed-head-transition-v1', {
        operationId,
        headKeyHash: head.key.headKeyHash,
      })
      transitionOperationIds.push(headOperationId)
      await transaction.appendTransition({
        id: stableOperationId('atomic-unit-governed-transition-row-v1', headOperationId),
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        unitId: unit.id,
        sequence: await transaction.nextTransitionSequence(unit.id),
        previousState: 'active',
        nextState: nextState(input.action),
        transitionType: `user_${input.action}_head_blocked`,
        reasonCode: input.reasonCode,
        actorType: 'human_user',
        actorObjectRef: input.actor,
        operationId: headOperationId,
        headKey: head.key,
        priorHeadUnitId: head.currentUnitId,
        priorAssessmentId: head.currentAssessmentId,
        priorContradictionGroupId: head.contradictionGroupId,
        priorHeadExposureState: head.exposureState,
        nextHeadExposureState: nextExposure(input.action),
        expectedHeadVersion: head.headVersion,
        resultingHeadVersion: head.headVersion + 1,
        effectiveAt: now,
        createdAt: now,
      })
      const updated = await transaction.compareAndSetHead({
        key: head.key,
        expectedVersion: head.headVersion,
        next: {
          currentUnitId: undefined,
          currentAssessmentId: undefined,
          contradictionGroupId: undefined,
          exposureState: nextExposure(input.action),
          winningOperationId: headOperationId,
          updatedAt: now,
        },
      })
      if (!updated) throw new AtomicUnitFenceError('Governed action lost a head fence.')
    }

    const committedPolicy = await this.policy.readForCommit({
      transaction,
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      unit,
    })
    if (canonicalJson(committedPolicy) !== canonicalJson(policy)) {
      throw new AtomicUnitFenceError('Source policy changed during governed action commit.')
    }
    return {
      unit,
      assessmentId,
      transitionOperationIds,
      policy,
      exactRetry: false,
    }
  }
}

function validateInput(input: AtomicUnitGovernedUpdateInput): void {
  if (input.tenantId !== input.scope.tenantId) throw new Error('Governed update tenant mismatch.')
  if (!input.unitId || !input.actor.objectRefId || !input.requestId.trim()) {
    throw new Error('Governed update unit, actor, and request identities are required.')
  }
  if (!/^[A-Z0-9_]{1,80}$/.test(input.reasonCode)) {
    throw new Error('Governed update reason must be a bounded code, not free-form content.')
  }
  if (input.action === 'correct' && input.correctionProposal === undefined) {
    throw new Error('Correction requires a typed candidate proposal.')
  }
}

function assertHeadFences(
  heads: readonly {
    readonly key: { readonly headKeyHash: string }
    readonly headVersion: number
  }[],
  expected: Readonly<Record<string, number>>
): void {
  const actual = Object.fromEntries(heads.map((head) => [head.key.headKeyHash, head.headVersion]))
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new AtomicUnitFenceError('Governed action used stale or incomplete head versions.')
  }
}

function nextState(action: AtomicUnitGovernedUserAction): 'superseded' | 'invalidated' {
  return action === 'correct' ? 'superseded' : 'invalidated'
}

function nextExposure(
  action: AtomicUnitGovernedUserAction
): Extract<HeadExposureState, 'inactive' | 'hidden'> {
  return action === 'forget' ? 'hidden' : 'inactive'
}

function expectedTransitionOperationIds(
  operationId: string,
  headKeyHashes: readonly string[]
): string[] {
  return [
    stableOperationId('atomic-unit-governed-lifecycle-transition-v1', operationId),
    ...headKeyHashes.map((headKeyHash) =>
      stableOperationId('atomic-unit-governed-head-transition-v1', {
        operationId,
        headKeyHash,
      })
    ),
  ]
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}
