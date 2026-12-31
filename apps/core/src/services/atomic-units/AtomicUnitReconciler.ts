import { setTimeout as sleepTimer } from 'node:timers/promises'
import {
  AtomicUnitConflictError,
  AtomicUnitFenceError,
  canonicalJson,
  stableOperationId,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitCandidateRecord,
  type AtomicUnitHeadKey,
  type AtomicUnitHeadRecord,
  type AtomicObjectRef,
  type AtomicUnitMaterializationResult,
  type AtomicUnitRecord,
  type AtomicUnitStore,
  type AtomicUnitTransaction,
  type AtomicUnitTransitionRecord,
  type CandidateStatus,
  type HeadExposureState,
  type UnitLifecycleState,
} from './AtomicUnitStore'
import type { KnowledgeReplacementVerdict } from './KnowledgeReplacementVerdict'
import type { AtomicUnitCandidateValidationResult } from './AtomicUnitCandidateValidator'
import type {
  AtomicUnitFingerprintService,
  AtomicUnitKeyedDigest,
} from './AtomicUnitFingerprintService'
import type {
  AuthorityDecision,
  ConfidenceValue,
  ConfirmationState,
  LabelDefinition,
  SourceClass,
  SupportState,
} from './AtomicUnitTypes'

const HASH_PATTERN = /^[a-f0-9]{64}$/
const DEFAULT_MAX_TRANSACTION_ATTEMPTS = 5
const MAX_TRANSACTION_ATTEMPTS = 5
const DEFAULT_RETRY_BUDGET_MS = 2_000
const MAX_RETRY_BUDGET_MS = 2_000
const RETRY_BASE_DELAY_MS = 20
const RETRY_MAX_DELAY_MS = 250
const RETRYABLE_POSTGRES_CODES = new Set(['23505', '40001', '40P01', '55P03'])

type MaterializationOutcome = AtomicUnitMaterializationResult['outcome']
type MaterializationFingerprintBoundary = Pick<
  AtomicUnitFingerprintService,
  'operationOutcomeHash' | 'outboxEventHash'
>

export interface AtomicUnitRegistryResolution {
  labelMajorVersion: number
  cardinality: LabelDefinition['cardinality']['kind']
  cardinalityKey?: string
  /**
   * Tenant-keyed target identity. Historical and no-head labels use a keyed
   * sentinel supplied by the registry/fingerprint boundary.
   */
  targetHeadKeyHash: string
  projectionDependencyKeyHashes: readonly string[]
  authorityPolicyVersion: string
  labelPolicyVersion: string
  retentionClass: 'thread_session' | 'object_project' | 'tenant_memory' | 'audit_required'
  sensitivity: LabelDefinition['sensitivity']
}

/** Implemented by the code-owned AU1-B registry. Candidate fields never define head identity. */
export interface AtomicUnitRegistryContract {
  resolve(candidate: AtomicUnitCandidateRecord): AtomicUnitRegistryResolution
}

export interface CommitValidationResult {
  eligible: boolean
  disposition?: Exclude<CandidateStatus, 'pending' | 'accepted'>
  reasonCode: string
}

/** Implemented by AU1-B validation and source/run/policy authorities. */
export interface AtomicUnitCommitValidatorContract {
  revalidateForCommit(input: {
    transaction: AtomicUnitTransaction
    candidate: AtomicUnitCandidateRecord
    registry: AtomicUnitRegistryResolution
  }): Promise<CommitValidationResult>
}

export type ReconciliationHeadAction = AuthorityDecision['head_action']

export interface AtomicUnitAuthorityDecision {
  activation: AuthorityDecision['decision']
  headAction: ReconciliationHeadAction
  strictWinner: boolean
  reasonCodes: readonly string[]
  authorityClass: SourceClass
  supportState: SupportState
  confirmationState: ConfirmationState
  confidenceKind: ConfidenceValue['kind']
  calibratedScore?: number
  limitations: readonly string[]
  contradictionGroupId?: string
  /** Verified owner correction; ordinary producer reconciliation keeps its existing transition. */
  supersessionTransition?: 'user_correct' | 'source_update'
  supersessionReasonText?: string
  /** Existing transition boundary; immutable assertion validity is never rewritten. */
  supersessionEffectiveAt?: AtomicUnitTransitionRecord['effectiveAt']
  /** Target authorized through the producer's existing source and visibility policy. */
  referencedSupersession?: {
    target: AtomicUnitRecord
    head: AtomicUnitHeadRecord
    verdict: KnowledgeReplacementVerdict
    effectiveAt?: Date
  }
}

/** Implemented by the deterministic AU1-B authority resolver. */
export interface AtomicUnitAuthorityResolverContract {
  resolve(input: {
    candidate: AtomicUnitCandidateRecord
    registry: AtomicUnitRegistryResolution
    duplicate?: AtomicUnitRecord
    currentHead?: AtomicUnitHeadRecord
    currentUnit?: AtomicUnitRecord
  }): Promise<AtomicUnitAuthorityDecision>
}

export interface AtomicUnitReconcilerOptions {
  fingerprints: MaterializationFingerprintBoundary
  maxTransactionAttempts?: number
  retryBudgetMs?: number
  now?: () => Date
  monotonicNowMs?: () => number
  sleep?: (milliseconds: number) => Promise<void>
  random?: () => number
}

interface AppliedHeadDecision {
  head?: AtomicUnitHeadRecord
  changed: boolean
}

export function commitValidationFromCandidateValidation(
  result: AtomicUnitCandidateValidationResult
): CommitValidationResult {
  if (result.ok) return { eligible: true, reasonCode: 'VALIDATED' }
  return {
    eligible: false,
    disposition: result.disposition,
    reasonCode: result.reasons[0] ?? 'VALIDATION_FAILED',
  }
}

/**
 * Apply an admitted explicit replacement without reusing the predecessor's head key.
 * The caller owns the transaction and has already checked source, scope and authority.
 */
export async function applyExplicitKnowledgeReplacement(input: {
  transaction: AtomicUnitTransaction
  target: AtomicUnitRecord
  successor: AtomicUnitRecord
  verdict: KnowledgeReplacementVerdict
  expectedHead?: AtomicUnitHeadRecord
  reasonText?: string
  actorObjectRef?: AtomicObjectRef
  originRunId?: string
  originTurnId?: string
  effectiveAt: Date | string
  now: Date
}): Promise<void> {
  const { transaction, target, successor, verdict, expectedHead, now } = input
  if (target.id === successor.id || target.tenantId !== successor.tenantId ||
      target.workspaceKey !== successor.workspaceKey || verdict.action !== 'supersede' ||
      (verdict.transition !== 'source_update' && verdict.transition !== 'user_correct')) {
    throw new AtomicUnitConflictError('Invalid explicit Atomic Unit replacement.')
  }
  let sequence = await transaction.nextTransitionSequence(target.id)
  if ((await transaction.getLatestTransition(target.id))?.nextState !== 'active')
    throw new AtomicUnitFenceError('The referenced assertion is no longer active.')
  const heads = (await transaction.listHeadsForUnit(target.id))
    .filter(head => head.exposureState === 'active')
  if (expectedHead && !heads.some(head => head.key.headKeyHash === expectedHead.key.headKeyHash &&
    head.headVersion === expectedHead.headVersion && head.currentUnitId === target.id)) {
    throw new AtomicUnitFenceError('The referenced assertion head changed.')
  }

  const operationId = stableOperationId('atomic-unit-explicit-replacement-v1', {
    target: target.id, successor: successor.id,
  })
  const common = {
    tenantId: target.tenantId, workspaceKey: target.workspaceKey, unitId: target.id,
    reasonCode: verdict.reasonCode, actorType: verdict.transition === 'user_correct' ? 'user' : 'deterministic_runtime',
    actorObjectRef: input.actorObjectRef, originRunId: input.originRunId, originTurnId: input.originTurnId,
    effectiveAt: input.effectiveAt, createdAt: now,
  }
  for (const head of heads) {
    const headOperationId = stableOperationId('atomic-unit-explicit-replacement-head-v1', {
      operationId, head: head.key.headKeyHash,
    })
    // The head fence requires an inactive snapshot. Leave the unit lifecycle to the final row.
    await transaction.appendTransition({ ...common,
      id: stableOperationId('atomic-unit-transition-row-v1', headOperationId),
      operationId: headOperationId, sequence: sequence++, nextState: 'inactive', transitionType: verdict.transition,
      headKey: head.key, priorHeadUnitId: target.id, priorAssessmentId: head.currentAssessmentId,
      priorContradictionGroupId: head.contradictionGroupId, priorHeadExposureState: head.exposureState,
      nextHeadExposureState: 'inactive', expectedHeadVersion: head.headVersion, resultingHeadVersion: head.headVersion + 1,
    })
    const cleared = await transaction.compareAndSetHead({ key: head.key, expectedVersion: head.headVersion,
      next: { exposureState: 'inactive', winningOperationId: headOperationId, updatedAt: now } })
    if (!cleared) throw new AtomicUnitFenceError('The referenced assertion head could not be retired.')
  }
  await transaction.appendTransition({ ...common,
    id: stableOperationId('atomic-unit-transition-row-v1', operationId), operationId, sequence,
    previousState: 'active', nextState: 'superseded', transitionType: verdict.transition,
    supersedingUnitId: successor.id, reasonText: input.reasonText ?? verdict.reasonText,
  })
}

export class AtomicUnitReconciler {
  private readonly maxTransactionAttempts: number
  private readonly retryBudgetMs: number
  private readonly now: () => Date
  private readonly monotonicNowMs: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly random: () => number

  constructor(
    private readonly store: AtomicUnitStore,
    private readonly registry: AtomicUnitRegistryContract,
    private readonly validator: AtomicUnitCommitValidatorContract,
    private readonly authority: AtomicUnitAuthorityResolverContract,
    private readonly options: AtomicUnitReconcilerOptions
  ) {
    this.maxTransactionAttempts = boundedInteger(
      options.maxTransactionAttempts ?? DEFAULT_MAX_TRANSACTION_ATTEMPTS,
      'maxTransactionAttempts',
      1,
      MAX_TRANSACTION_ATTEMPTS
    )
    this.retryBudgetMs = boundedInteger(
      options.retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS,
      'retryBudgetMs',
      1,
      MAX_RETRY_BUDGET_MS
    )
    if (!options.fingerprints) {
      throw new AtomicUnitConflictError(
        'A tenant-keyed materialization fingerprint boundary is required.'
      )
    }
    this.now = options.now ?? (() => new Date())
    this.monotonicNowMs = options.monotonicNowMs ?? (() => performance.now())
    this.sleep = options.sleep ?? ((milliseconds) => sleepTimer(milliseconds).then(() => undefined))
    this.random = options.random ?? Math.random
  }

  async reconcile(candidateId: string): Promise<AtomicUnitMaterializationResult> {
    const startedAt = this.monotonicNowMs()
    let lastRetryableError: AtomicUnitFenceError | undefined

    for (let attempt = 0; attempt < this.maxTransactionAttempts; attempt += 1) {
      if (attempt > 0 && this.monotonicNowMs() - startedAt >= this.retryBudgetMs) break
      try {
        return await this.store.transaction((transaction) =>
          this.reconcileTransaction(transaction, candidateId)
        )
      } catch (error) {
        const normalized = normalizeConcurrencyError(error)
        if (!normalized) throw error
        lastRetryableError = normalized
        if (attempt + 1 >= this.maxTransactionAttempts) break

        const elapsed = this.monotonicNowMs() - startedAt
        const remaining = this.retryBudgetMs - elapsed
        if (remaining <= 1) break
        const delay = retryDelayMs(attempt, remaining, this.random())
        if (delay <= 0) break
        await this.sleep(delay)
      }
    }

    throw (
      lastRetryableError ??
      new AtomicUnitFenceError(
        'Atomic Unit reconciliation exhausted its bounded transaction retries.'
      )
    )
  }

  async intakeAndReconcile(record: AtomicUnitCandidateRecord): Promise<AtomicUnitMaterializationResult> {
    return this.store.withIntakeCandidate(record, async (transaction, persisted, inserted) => {
      // Only our own sealed row is immutable and unobservable to competing writers until commit.
      const fresh = inserted && persisted.sealedAt && persisted.status === 'pending' ? persisted : undefined
      try {
        return await this.reconcileTransaction(transaction, persisted.id, fresh)
      } catch (error) {
        throw normalizeConcurrencyError(error) ?? error
      }
    })
  }

  private async reconcileTransaction(
    transaction: AtomicUnitTransaction,
    candidateId: string,
    fresh?: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitMaterializationResult> {
    const candidate = fresh ?? await transaction.getCandidate(candidateId)
    if (!candidate) throw new AtomicUnitConflictError('Atomic Unit candidate was not found.')

    const registry = this.registry.resolve(candidate)
    validateRegistryResolution(registry)
    const headKey = deriveHeadKey(candidate, registry)
    const reconciliationPolicyVersion = `${registry.labelPolicyVersion}:${registry.authorityPolicyVersion}`
    const operationId = stableOperationId('atomic-unit-materialization-v1', {
      tenantId: candidate.tenantId,
      candidateId: candidate.id,
      candidateCreatedAt: candidate.createdAt.toISOString(),
      reconciliationPolicyVersion,
      targetHeadKeyHash: registry.targetHeadKeyHash,
    })

    const prior = await transaction.getMaterialization(operationId)
    if (prior) return prior

    if (candidate.status !== 'pending' && candidate.status !== 'needs_review') {
      throw new AtomicUnitConflictError(
        `Candidate is terminal under a different operation (${candidate.status}).`
      )
    }

    const transactionNow = this.now()
    const validation = await this.revalidateAtCommit(
      transaction,
      candidate,
      registry,
      transactionNow
    )
    if (!validation.eligible) {
      return this.finishWithoutActivation({
        transaction,
        candidate,
        registry,
        operationId,
        reconciliationPolicyVersion,
        disposition: validation.disposition ?? 'rejected',
        reasonCode: validation.reasonCode,
        now: transactionNow,
      })
    }

    const duplicate = await transaction.findEligibleUnitByFingerprint({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      semanticFingerprint: candidate.semanticFingerprint,
      incomingSourceRefIds: candidate.sources.map(({ object }) => object.objectRefId),
    })
    if (duplicate && duplicate.canonicalMeaningHash !== candidate.canonicalMeaningHash) {
      return this.finishWithoutActivation({
        transaction,
        candidate,
        registry,
        operationId,
        reconciliationPolicyVersion,
        disposition: 'rejected',
        reasonCode: 'FINGERPRINT_COLLISION',
        now: transactionNow,
      })
    }

    const currentHead = headKey ? await transaction.getHead(headKey) : undefined
    const currentUnit = currentHead?.currentUnitId
      ? await transaction.getUnit(currentHead.currentUnitId)
      : undefined
    const decision = await this.authority.resolve({
      candidate,
      registry,
      duplicate,
      currentHead,
      currentUnit,
    })
    enforceDecisionBoundary(registry, decision, currentHead, duplicate)

    if (decision.activation !== 'activate' && decision.activation !== 'activate_conditional') {
      return this.finishWithoutActivation({
        transaction,
        candidate,
        registry,
        operationId,
        reconciliationPolicyVersion,
        disposition: activationDisposition(decision.activation),
        reasonCode: primaryReason(decision),
        now: transactionNow,
      })
    }

    const unitId = stableOperationId('atomic-unit-row-v1', operationId)
    const unit =
      duplicate ?? candidateToUnit(candidate, registry, operationId, transactionNow, unitId)
    if (!duplicate) {
      const inserted = await transaction.insertUnit(unit)
      if (inserted === 'exists') {
        const raced = await transaction.getUnit(unit.id)
        if (!raced || canonicalJson(raced) !== canonicalJson(unit)) {
          throw new AtomicUnitConflictError(
            'Assertion creation operation collided with unequal payload.'
          )
        }
      }
      const transitionOperationId = stableOperationId('atomic-unit-transition-v1', {
        unitId: unit.id,
        transitionType: 'created',
        causeOperation: operationId,
        nextState: 'inactive',
      })
      await transaction.appendTransition({
        id: stableOperationId('atomic-unit-transition-row-v1', transitionOperationId),
        tenantId: unit.tenantId,
        workspaceKey: unit.workspaceKey,
        unitId: unit.id,
        sequence: await transaction.nextTransitionSequence(unit.id),
        nextState: 'inactive',
        transitionType: 'created',
        reasonCode: 'ASSERTION_CREATED',
        actorType: 'deterministic_runtime',
        operationId: transitionOperationId,
        originRunId: candidate.originRunId,
        originTurnId: candidate.originTurnId,
        effectiveAt: transactionNow,
        createdAt: transactionNow,
      })
    }

    await appendCandidateLineage(transaction, candidate, unit.id, operationId, transactionNow)
    const assessment = buildAssessment(
      candidate,
      unit,
      registry,
      decision,
      operationId,
      transactionNow
    )
    const priorAssessment = await transaction.getAssessmentByOperation(assessment.operationId)
    if (priorAssessment && canonicalJson(priorAssessment) !== canonicalJson(assessment)) {
      throw new AtomicUnitConflictError('Assessment operation collided with unequal payload.')
    }
    if (!priorAssessment) await transaction.appendAssessment(assessment)

    const appliedHead = headKey
      ? await this.applyHeadDecision({
          transaction,
          candidate,
          unit,
          assessment,
          currentHead,
          currentUnit,
          headKey,
          operationId,
          decision,
          now: transactionNow,
        })
      : { head: undefined, changed: false }
    const explicit = decision.referencedSupersession
    const explicitApplied = explicit && unit.id !== explicit.target.id && (
      decision.headAction === 'historical_only' ||
      (appliedHead.head?.exposureState === 'active' && appliedHead.head.currentUnitId === unit.id)
    )
    if (explicitApplied) {
      await applyExplicitKnowledgeReplacement({
        transaction, target: explicit.target, successor: unit, verdict: explicit.verdict,
        expectedHead: explicit.head, originRunId: candidate.originRunId, originTurnId: candidate.originTurnId,
        effectiveAt: explicit.effectiveAt ?? candidate.observedAt ?? transactionNow, now: transactionNow,
      })
    }
    const outcome = acceptedOutcome(decision, Boolean(duplicate), appliedHead.changed)
    const result = await this.buildMaterializationResult({
      candidate,
      registry,
      operationId,
      reconciliationPolicyVersion,
      disposition: 'accepted',
      reasonCode: duplicate && !explicitApplied ? 'DUPLICATE_MERGED' : primaryReason(decision),
      outcome,
      unitId: unit.id,
      assessmentId: assessment.id,
      head: appliedHead.head,
      duplicateMerged: Boolean(duplicate),
      headChanged: appliedHead.changed,
      now: transactionNow,
    })
    await this.finishCandidate(transaction, candidate, result)
    return result
  }

  private async revalidateAtCommit(
    transaction: AtomicUnitTransaction,
    candidate: AtomicUnitCandidateRecord,
    registry: AtomicUnitRegistryResolution,
    now: Date
  ): Promise<CommitValidationResult> {
    if (candidate.expiresAt.getTime() <= now.getTime()) {
      return { eligible: false, disposition: 'expired', reasonCode: 'CANDIDATE_EXPIRED' }
    }

    const currentFence = await transaction.getOriginFence(candidate)
    if (canonicalJson(currentFence ?? {}) !== canonicalJson(candidate.originFence)) {
      return { eligible: false, disposition: 'superseded', reasonCode: 'ORIGIN_FENCE_STALE' }
    }

    for (const source of [...candidate.sources, ...candidate.evidence]) {
      const policy = await transaction.getSourcePolicy(
        candidate.tenantId,
        candidate.workspaceKey,
        source
      )
      if (
        !policy ||
        !policy.exists ||
        !policy.visible ||
        policy.deleted ||
        policy.noAiUsage ||
        policy.policyVersion !== source.policyVersion ||
        policy.sourceVersion !== source.sourceVersion ||
        policy.sourceHash !== source.sourceHash
      ) {
        return { eligible: false, disposition: 'abstained', reasonCode: 'SOURCE_POLICY_CHANGED' }
      }
    }

    return this.validator.revalidateForCommit({ transaction, candidate, registry })
  }

  private async finishWithoutActivation(input: {
    transaction: AtomicUnitTransaction
    candidate: AtomicUnitCandidateRecord
    registry: AtomicUnitRegistryResolution
    operationId: string
    reconciliationPolicyVersion: string
    disposition: Exclude<CandidateStatus, 'pending' | 'accepted'>
    reasonCode: string
    now: Date
  }): Promise<AtomicUnitMaterializationResult> {
    const result = await this.buildMaterializationResult({
      candidate: input.candidate,
      registry: input.registry,
      operationId: input.operationId,
      reconciliationPolicyVersion: input.reconciliationPolicyVersion,
      disposition: input.disposition,
      reasonCode: input.reasonCode,
      outcome: rejectedOutcome(input.disposition),
      duplicateMerged: false,
      headChanged: false,
      now: input.now,
    })
    await this.finishCandidate(input.transaction, input.candidate, result)
    return result
  }

  private async buildMaterializationResult(input: {
    candidate: AtomicUnitCandidateRecord
    registry: AtomicUnitRegistryResolution
    operationId: string
    reconciliationPolicyVersion: string
    disposition: CandidateStatus
    reasonCode: string
    outcome: MaterializationOutcome
    unitId?: string
    assessmentId?: string
    head?: AtomicUnitHeadRecord
    duplicateMerged: boolean
    headChanged: boolean
    now: Date
  }): Promise<AtomicUnitMaterializationResult> {
    const sourceObjectRefIds = uniqueSorted(
      [...input.candidate.sources, ...input.candidate.evidence].map(
        (source) => source.object.objectRefId
      )
    )
    const projectionDependencyKeyHashes = uniqueSorted(
      input.registry.projectionDependencyKeyHashes.map(requireKeyedHash)
    )
    const changedHeadKeyHashes = input.headChanged ? [input.registry.targetHeadKeyHash] : []
    const durableBase = {
      operationId: input.operationId,
      tenantId: input.candidate.tenantId,
      workspaceKey: input.candidate.workspaceKey,
      candidateId: input.candidate.id,
      candidateCreatedAt: input.candidate.createdAt.toISOString(),
      reconciliationPolicyVersion: input.reconciliationPolicyVersion,
      targetHeadKeyHash: input.registry.targetHeadKeyHash,
      outcome: input.outcome,
      disposition: input.disposition,
      reasonCode: input.reasonCode,
      unitId: input.unitId ?? null,
      assessmentId: input.assessmentId ?? null,
      head: canonicalHeadSnapshot(input.head),
      duplicateMerged: input.duplicateMerged,
      createdAt: input.now.toISOString(),
    }
    const outcomeHash = requireKeyedDigest(
      await this.options.fingerprints.operationOutcomeHash(input.candidate.tenantId, durableBase)
    )
    const eventType: AtomicUnitMaterializationResult['outbox']['eventType'] = input.headChanged
      ? 'heads_changed'
      : 'candidate_decided'
    const outboxBase = {
      operationId: input.operationId,
      eventType,
      changedHeadKeyHashes,
      sourceObjectRefIds,
      projectionDependencyKeyHashes,
      outcomeHash,
    }
    const eventHash = requireKeyedDigest(
      await this.options.fingerprints.outboxEventHash(input.candidate.tenantId, outboxBase)
    )

    return {
      operationId: input.operationId,
      tenantId: input.candidate.tenantId,
      workspaceKey: input.candidate.workspaceKey,
      candidateId: input.candidate.id,
      candidateCreatedAt: input.candidate.createdAt,
      reconciliationPolicyVersion: input.reconciliationPolicyVersion,
      targetHeadKeyHash: input.registry.targetHeadKeyHash,
      outcome: input.outcome,
      outcomeHash,
      disposition: input.disposition,
      reasonCode: input.reasonCode,
      unitId: input.unitId,
      assessmentId: input.assessmentId,
      head: input.head,
      duplicateMerged: input.duplicateMerged,
      outbox: {
        eventType,
        changedHeadKeyHashes,
        sourceObjectRefIds,
        projectionDependencyKeyHashes,
        eventHash,
      },
      createdAt: input.now,
    }
  }

  private async finishCandidate(
    transaction: AtomicUnitTransaction,
    candidate: AtomicUnitCandidateRecord,
    result: AtomicUnitMaterializationResult
  ): Promise<void> {
    if (candidate.status === 'needs_review' && result.disposition === 'needs_review') {
      throw new AtomicUnitConflictError(
        'An unresolved review cannot transition to needs_review again.'
      )
    }

    const inserted = await transaction.recordMaterialization(result)
    if (inserted === 'exists') {
      const prior = await transaction.getMaterialization(result.operationId)
      if (
        !prior ||
        canonicalJson(withoutHydratedHead(prior)) !== canonicalJson(withoutHydratedHead(result))
      ) {
        throw new AtomicUnitConflictError(
          'Materialization operation collided with unequal outcome.'
        )
      }
      return
    }

    const changed = await transaction.compareAndSetCandidateStatus({
      candidateId: candidate.id,
      expectedStatus: candidate.status as 'pending' | 'needs_review',
      expectedVersion: candidate.statusVersion,
      nextStatus: result.disposition,
      operationId: result.operationId,
      reasonCode: result.reasonCode,
      decidedAt: result.createdAt,
    })
    if (!changed) throw new AtomicUnitFenceError('Candidate status fence was lost before commit.')
  }

  private async applyHeadDecision(input: {
    transaction: AtomicUnitTransaction
    candidate: AtomicUnitCandidateRecord
    unit: AtomicUnitRecord
    assessment: AtomicUnitAssessmentRecord
    currentHead?: AtomicUnitHeadRecord
    currentUnit?: AtomicUnitRecord
    headKey: AtomicUnitHeadKey
    operationId: string
    decision: AtomicUnitAuthorityDecision
    now: Date
  }): Promise<AppliedHeadDecision> {
    const { transaction, decision, currentHead, unit, assessment } = input
    if (decision.headAction === 'none' || decision.headAction === 'historical_only') {
      return { head: currentHead, changed: false }
    }
    if (decision.headAction === 'preserve') {
      await this.appendLifecycleTransition(input, unit, 'inactive', 'inactive', 'reassessed')
      return { head: currentHead, changed: false }
    }

    const expectedVersion = currentHead?.headVersion ?? 0
    const resultingVersion = expectedVersion + 1
    const contested = decision.headAction === 'contest'
    const nextHead: Omit<AtomicUnitHeadRecord, 'key' | 'headVersion'> = {
      currentUnitId: contested ? undefined : unit.id,
      currentAssessmentId: contested ? undefined : assessment.id,
      contradictionGroupId: contested ? decision.contradictionGroupId : undefined,
      exposureState: contested ? 'contested' : 'active',
      winningOperationId: input.operationId,
      owningRunFence: input.candidate.originFence,
      updatedAt: input.now,
    }

    if (decision.headAction === 'supersede' && currentHead?.currentUnitId) {
      const previous = input.currentUnit
      if (!previous)
        throw new AtomicUnitConflictError('The current head references a missing assertion.')
      await this.appendLifecycleTransition(
        input,
        previous,
        'active',
        'superseded',
        input.decision.supersessionTransition ?? 'superseded',
        unit.id
      )
    }

    if (contested) {
      if (!decision.contradictionGroupId) {
        throw new AtomicUnitConflictError('A contested head requires a contradiction group.')
      }
      if (input.currentUnit) {
        await this.appendLifecycleTransition(
          input,
          input.currentUnit,
          'active',
          'contradicted',
          'contradicted'
        )
      }
    }

    await transaction.appendTransition(
      buildHeadTransition(
        input,
        unit,
        expectedVersion,
        resultingVersion,
        contested,
        await transaction.nextTransitionSequence(unit.id)
      )
    )
    const updated = await transaction.compareAndSetHead({
      key: input.headKey,
      expectedVersion,
      next: nextHead,
    })
    if (!updated) throw new AtomicUnitFenceError('Atomic Unit head compare-and-set fence was lost.')
    return { head: updated, changed: true }
  }

  private async appendLifecycleTransition(
    input: {
      transaction: AtomicUnitTransaction
      candidate: AtomicUnitCandidateRecord
      operationId: string
      now: Date
      decision: AtomicUnitAuthorityDecision
    },
    unit: AtomicUnitRecord,
    previousState: UnitLifecycleState,
    nextState: UnitLifecycleState,
    transitionType: string,
    supersedingUnitId?: string
  ): Promise<void> {
    const operationId = stableOperationId('atomic-unit-transition-v1', {
      unitId: unit.id,
      transitionType,
      causeOperation: input.operationId,
      nextState,
    })
    const transition: AtomicUnitTransitionRecord = {
      id: stableOperationId('atomic-unit-transition-row-v1', operationId),
      tenantId: unit.tenantId,
      workspaceKey: unit.workspaceKey,
      unitId: unit.id,
      sequence: await input.transaction.nextTransitionSequence(unit.id),
      previousState,
      nextState,
      transitionType,
      reasonCode: primaryReason(input.decision),
      reasonText: supersedingUnitId ? input.decision.supersessionReasonText : undefined,
      actorType: transitionType === 'user_correct' ? 'user' : 'deterministic_runtime',
      operationId,
      supersedingUnitId,
      contradictionGroupId: input.decision.contradictionGroupId,
      originRunId: input.candidate.originRunId,
      originTurnId: input.candidate.originTurnId,
      effectiveAt: supersedingUnitId ? input.decision.supersessionEffectiveAt ?? input.now : input.now,
      createdAt: input.now,
    }
    await input.transaction.appendTransition(transition)
  }
}

export function deriveHeadKey(
  candidate: AtomicUnitCandidateRecord,
  registry: AtomicUnitRegistryResolution
): AtomicUnitHeadKey | undefined {
  requireKeyedHash(registry.targetHeadKeyHash)
  if (registry.cardinality === 'historical_event') return undefined
  if (!registry.cardinalityKey) {
    throw new AtomicUnitConflictError('The registry did not derive a non-null cardinality key.')
  }
  return {
    tenantId: candidate.tenantId,
    workspaceKey: candidate.workspaceKey,
    subject: candidate.subject,
    primaryScope: candidate.primaryScope,
    labelKey: candidate.labelKey,
    labelMajorVersion: registry.labelMajorVersion,
    cardinalityKey: registry.cardinalityKey,
    headKeyHash: registry.targetHeadKeyHash,
  }
}

function enforceDecisionBoundary(
  registry: AtomicUnitRegistryResolution,
  decision: AtomicUnitAuthorityDecision,
  currentHead?: AtomicUnitHeadRecord,
  duplicate?: AtomicUnitRecord
): void {
  if (
    registry.cardinality === 'historical_event' &&
    !['historical_only', 'none'].includes(decision.headAction)
  ) {
    throw new AtomicUnitConflictError('Historical-event labels cannot create a current head.')
  }
  if (decision.headAction === 'coexist' && registry.cardinality !== 'multi_current') {
    throw new AtomicUnitConflictError(
      'Coexistence is valid only for registry-keyed multi-current labels.'
    )
  }
  if (decision.headAction === 'supersede' && !decision.strictWinner) {
    throw new AtomicUnitConflictError(
      'Arrival order or model confidence cannot authorize supersession.'
    )
  }
  if (
    ['select', 'coexist'].includes(decision.headAction) &&
    currentHead?.currentUnitId &&
    currentHead.currentUnitId !== duplicate?.id
  ) {
    throw new AtomicUnitConflictError(
      'Replacing an existing current assertion requires supersession policy.'
    )
  }
}

function activationDisposition(
  activation: AtomicUnitAuthorityDecision['activation']
): Exclude<CandidateStatus, 'pending' | 'accepted'> {
  if (activation === 'needs_review') return 'needs_review'
  if (activation === 'abstain') return 'abstained'
  return 'rejected'
}

function primaryReason(decision: AtomicUnitAuthorityDecision): string {
  return decision.reasonCodes[0] ?? 'POLICY_DECISION'
}

function candidateToUnit(
  candidate: AtomicUnitCandidateRecord,
  registry: AtomicUnitRegistryResolution,
  operationId: string,
  now: Date,
  id: string
): AtomicUnitRecord {
  const observedAt = candidate.observedAt ?? latestObservedAt(candidate)
  return {
    id,
    tenantId: candidate.tenantId,
    workspaceKey: candidate.workspaceKey,
    schemaVersion: candidate.schemaVersion,
    semanticFingerprint: candidate.semanticFingerprint,
    canonicalMeaningHash: candidate.canonicalMeaningHash,
    subject: candidate.subject,
    primaryScope: candidate.primaryScope,
    unitType: candidate.unitType,
    labelKey: candidate.labelKey,
    labelSchemaVersion: candidate.labelSchemaVersion,
    valueType: candidate.valueType,
    value: candidate.value,
    valueObjectRef: candidate.valueObjectRef,
    qualifierSchemaVersion: candidate.qualifierSchemaVersion,
    qualifiers: candidate.qualifiers,
    assertionGroupId: candidate.assertionGroupId,
    conditionGroupId: candidate.conditionGroupId,
    fingerprintContractVersion: candidate.fingerprintContractVersion,
    originKind: candidate.extractorKind,
    originRef: candidate.terminalArtifact?.objectRefId ?? candidate.id,
    creationOperationId: operationId,
    sensitivity: effectiveSensitivity(candidate.sensitivity, registry.sensitivity),
    retentionClass: registry.retentionClass,
    observedAt,
    validFrom: candidate.validFrom,
    validUntil: candidate.validUntil,
    createdAt: now,
  }
}

async function appendCandidateLineage(
  transaction: AtomicUnitTransaction,
  candidate: AtomicUnitCandidateRecord,
  unitId: string,
  operationId: string,
  now: Date
): Promise<void> {
  for (const source of [...candidate.sources].sort((left, right) =>
    left.addressHash.localeCompare(right.addressHash)
  )) {
    await transaction.appendDerivation({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      unitId,
      source,
      operationId,
      createdAt: now,
    })
  }
  for (const evidence of [...candidate.evidence].sort((left, right) =>
    left.addressHash.localeCompare(right.addressHash)
  )) {
    await transaction.appendEvidence({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      unitId,
      evidence,
      operationId,
      createdAt: now,
    })
  }
}

function buildAssessment(
  candidate: AtomicUnitCandidateRecord,
  unit: AtomicUnitRecord,
  registry: AtomicUnitRegistryResolution,
  decision: AtomicUnitAuthorityDecision,
  materializationOperationId: string,
  now: Date
): AtomicUnitAssessmentRecord {
  const operationId = stableOperationId('atomic-unit-assessment-v1', {
    unitId: unit.id,
    evidenceSetHash: candidate.evidenceSetHash,
    sourceSetHash: candidate.sourceSetHash,
    authorityPolicyVersion: registry.authorityPolicyVersion,
    labelPolicyVersion: registry.labelPolicyVersion,
    triggeringOperation: materializationOperationId,
  })
  return {
    id: stableOperationId('atomic-unit-assessment-row-v1', operationId),
    unitId: unit.id,
    tenantId: candidate.tenantId,
    workspaceKey: candidate.workspaceKey,
    supportState: decision.supportState,
    confirmationState: decision.confirmationState,
    authorityClass: decision.authorityClass,
    confidenceKind: decision.confidenceKind,
    calibratedScore: decision.calibratedScore,
    limitations: decision.limitations,
    sourceSetHash: candidate.sourceSetHash,
    evidenceSetHash: candidate.evidenceSetHash,
    authorityPolicyVersion: registry.authorityPolicyVersion,
    labelPolicyVersion: registry.labelPolicyVersion,
    assessorKind: 'deterministic_runtime',
    assessorVersion: 'v1',
    operationId,
    createdAt: now,
  }
}

function buildHeadTransition(
  input: {
    candidate: AtomicUnitCandidateRecord
    assessment: AtomicUnitAssessmentRecord
    currentHead?: AtomicUnitHeadRecord
    headKey: AtomicUnitHeadKey
    operationId: string
    decision: AtomicUnitAuthorityDecision
    now: Date
  },
  unit: AtomicUnitRecord,
  expectedVersion: number,
  resultingVersion: number,
  contested: boolean,
  sequence: number
): AtomicUnitTransitionRecord {
  const priorExposureState = input.currentHead?.exposureState
  const nextExposureState: HeadExposureState = contested ? 'contested' : 'active'
  return {
    id: stableOperationId('atomic-unit-head-transition-row-v1', {
      unitId: unit.id,
      operationId: input.operationId,
      headKeyHash: input.headKey.headKeyHash,
      resultingVersion,
    }),
    tenantId: unit.tenantId,
    workspaceKey: unit.workspaceKey,
    unitId: unit.id,
    sequence,
    previousState: contested
      ? 'inactive'
      : input.currentHead?.currentUnitId === unit.id
        ? 'active'
        : 'inactive',
    nextState: contested ? 'contradicted' : 'active',
    transitionType: contested
      ? 'contradicted'
      : input.currentHead?.currentUnitId === unit.id
        ? 'head_reaffirmed'
        : 'activated',
    reasonCode: primaryReason(input.decision),
    actorType: 'deterministic_runtime',
    operationId: input.operationId,
    headKey: input.headKey,
    priorHeadUnitId: input.currentHead?.currentUnitId,
    nextHeadUnitId: contested ? undefined : unit.id,
    priorAssessmentId: input.currentHead?.currentAssessmentId,
    nextAssessmentId: contested ? undefined : input.assessment.id,
    contradictionGroupId: input.decision.contradictionGroupId,
    priorContradictionGroupId: input.currentHead?.contradictionGroupId,
    nextContradictionGroupId: contested ? input.decision.contradictionGroupId : undefined,
    priorHeadExposureState: priorExposureState,
    nextHeadExposureState: nextExposureState,
    expectedHeadVersion: expectedVersion,
    resultingHeadVersion: resultingVersion,
    originRunId: input.candidate.originRunId,
    originTurnId: input.candidate.originTurnId,
    effectiveAt: input.now,
    createdAt: input.now,
  }
}

function acceptedOutcome(
  decision: AtomicUnitAuthorityDecision,
  duplicate: boolean,
  headChanged: boolean
): MaterializationOutcome {
  if (decision.headAction === 'contest') return 'contested'
  if (duplicate) return 'duplicate_merged'
  if (decision.headAction === 'historical_only') return 'historical_only'
  return headChanged ? 'activated' : 'no_head'
}

function rejectedOutcome(
  disposition: Exclude<CandidateStatus, 'pending' | 'accepted'>
): MaterializationOutcome {
  if (disposition === 'needs_review') return 'needs_review'
  if (disposition === 'abstained') return 'abstained'
  return 'rejected'
}

function validateRegistryResolution(registry: AtomicUnitRegistryResolution): void {
  if (!Number.isSafeInteger(registry.labelMajorVersion) || registry.labelMajorVersion < 1) {
    throw new AtomicUnitConflictError(
      'The registry returned an invalid label semantic major version.'
    )
  }
  requireKeyedHash(registry.targetHeadKeyHash)
  for (const dependencyHash of registry.projectionDependencyKeyHashes)
    requireKeyedHash(dependencyHash)
  if (registry.cardinality !== 'historical_event' && !registry.cardinalityKey) {
    throw new AtomicUnitConflictError('The registry did not derive a non-null cardinality key.')
  }
}

function requireKeyedHash(value: string): string {
  if (!HASH_PATTERN.test(value)) {
    throw new AtomicUnitConflictError('A required tenant-keyed 32-byte digest is unavailable.')
  }
  return value
}

function requireKeyedDigest(digest: AtomicUnitKeyedDigest): string {
  if (
    digest.algorithm !== 'HMAC-SHA-256' ||
    !Number.isSafeInteger(digest.contractVersion) ||
    digest.contractVersion < 1 ||
    !Number.isSafeInteger(digest.keyVersion) ||
    digest.keyVersion < 1
  ) {
    throw new AtomicUnitConflictError('The tenant-keyed digest boundary returned invalid metadata.')
  }
  return requireKeyedHash(digest.value)
}

function latestObservedAt(candidate: AtomicUnitCandidateRecord): Date {
  if (candidate.sources.length === 0) {
    throw new AtomicUnitConflictError(
      'A materialized assertion requires at least one observed source.'
    )
  }
  let latest: Date | undefined
  for (const source of candidate.sources) {
    if (!(source.observedAt instanceof Date) || Number.isNaN(source.observedAt.getTime())) {
      throw new AtomicUnitConflictError('A source observation timestamp is invalid.')
    }
    if (!latest || source.observedAt.getTime() > latest.getTime()) latest = source.observedAt
  }
  return latest as Date
}

function effectiveSensitivity(
  candidate: AtomicUnitCandidateRecord['sensitivity'],
  registry: AtomicUnitRegistryResolution['sensitivity']
): AtomicUnitCandidateRecord['sensitivity'] {
  const normalizedRegistry = registry === 'normal' ? 'internal' : registry
  const ranks: Record<AtomicUnitCandidateRecord['sensitivity'], number> = {
    public: 0,
    internal: 1,
    confidential: 2,
    sensitive: 3,
    restricted: 4,
  }
  return ranks[normalizedRegistry] > ranks[candidate] ? normalizedRegistry : candidate
}

function canonicalHeadSnapshot(head?: AtomicUnitHeadRecord): unknown {
  if (!head) return null
  return {
    headKeyHash: head.key.headKeyHash,
    currentUnitId: head.currentUnitId ?? null,
    currentAssessmentId: head.currentAssessmentId ?? null,
    contradictionGroupId: head.contradictionGroupId ?? null,
    exposureState: head.exposureState,
    headVersion: head.headVersion,
    winningOperationId: head.winningOperationId,
    updatedAt: head.updatedAt.toISOString(),
  }
}

function withoutHydratedHead(result: AtomicUnitMaterializationResult): unknown {
  const { head, ...durable } = result
  void head
  return durable
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right))
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new AtomicUnitConflictError(
      `${name} must be an integer between ${minimum} and ${maximum}.`
    )
  }
  return value
}

function normalizeConcurrencyError(error: unknown): AtomicUnitFenceError | undefined {
  if (error instanceof AtomicUnitFenceError) return error
  const code = postgresErrorCode(error)
  if (!code || !RETRYABLE_POSTGRES_CODES.has(code)) return undefined
  // The enclosing transaction owner needs the structured PG cause to retry the entire write.
  return Object.assign(new AtomicUnitFenceError(`Retryable PostgreSQL concurrency conflict (${code}).`),
    { cause: error })
}

function postgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 6; depth += 1) {
    if (!current || typeof current !== 'object') return undefined
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code === 'string') return record.code
    current = record.cause
  }
  return undefined
}

function retryDelayMs(attempt: number, remaining: number, random: number): number {
  const normalizedRandom = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0.5
  const exponentialCap = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt)
  const budgetCap = Math.max(0, Math.floor(remaining - 1))
  const cap = Math.min(exponentialCap, budgetCap)
  if (cap < 1) return 0
  return Math.max(1, Math.floor(normalizedRandom * cap))
}
