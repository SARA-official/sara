import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

import {
  blockerFingerprint,
  evaluateCompletionPreconditions,
  planReviewAccept,
  planReviewReject,
  planReviewRequest,
  planReviewRevision,
  WorkGateError,
  type CompletionGateResult,
  type CompletionPreconditionInput,
  type ChildResultBinding,
  type DelegationDodAssessment,
  type ReviewSnapshot,
  type ReviewTransitionPlan,
  type RequiredOutputSlotInput,
  type SubprocessResultBinding,
  type WorkGateBlocker,
  type WorkGateRef,
} from '../coordination/work-gates'
import type { ArtifactCtx, ArtifactInstanceView, ArtifactReadPort } from '../artifacts/ports'

export const COREENGINE_WORK_GATE_INTENTS = [
  'agent_coordination.review.request',
  'agent_coordination.review.accept',
  'agent_coordination.review.reject',
  'agent_coordination.review.request_revision',
  'agent_coordination.work.complete',
  'agent_coordination.work.reopen',
] as const

export type CoreEngineWorkGateIntentType = (typeof COREENGINE_WORK_GATE_INTENTS)[number]
export type CoreEngineWorkGateActionType =
  | 'review.request'
  | 'review.accept'
  | 'review.reject'
  | 'review.request_revision'
  | 'work.complete'
  | 'work.reopen'

interface RuntimeFencedCommand {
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
  workRef: WorkGateRef
  expectedWorkVersion: number
}

export interface ReviewRequestCommand extends RuntimeFencedCommand {
  reviewerEmployeeId: string
  resultRefs: readonly WorkGateRef[]
  evidenceRefs: readonly WorkGateRef[]
  dodAssessments: readonly DelegationDodAssessment[]
}

export interface ReviewDecisionCommand extends RuntimeFencedCommand {
  reviewRef: WorkGateRef
  expectedReviewVersion: number
}

export interface ReviewRejectCommand extends ReviewDecisionCommand {
  reasonRefs: readonly WorkGateRef[]
}

export interface ReviewRevisionCommand extends ReviewDecisionCommand {
  deficiencyRefs: readonly WorkGateRef[]
}

export type CompleteWorkCommand = RuntimeFencedCommand

export interface ReopenWorkCommand extends RuntimeFencedCommand {
  reasonRefs: readonly WorkGateRef[]
}

export type CoreEngineWorkGateIntent =
  | { type: 'agent_coordination.review.request'; command: ReviewRequestCommand }
  | { type: 'agent_coordination.review.accept'; command: ReviewDecisionCommand }
  | { type: 'agent_coordination.review.reject'; command: ReviewRejectCommand }
  | { type: 'agent_coordination.review.request_revision'; command: ReviewRevisionCommand }
  | { type: 'agent_coordination.work.complete'; command: CompleteWorkCommand }
  | { type: 'agent_coordination.work.reopen'; command: ReopenWorkCommand }

export interface WorkGateResultContentHash {
  readonly resultRef: WorkGateRef
  readonly contentHash: string
}

export interface CoreEngineWorkGateSnapshot {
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
  workTenantId: string
  workRef: WorkGateRef
  workVersion: number
  /** Exact raw Task timestamp for the canonical TaskService OCC writer. */
  workUpdatedAt: string
  workState: 'in_progress' | 'in_review' | 'done'
  requesterEmployeeId: string
  responsibleEmployeeId: string
  reviewerEmployeeId: string | null
  responseOwnerEmployeeId: string
  /** Server-owned policy fact; model input can never waive a required accepted review. */
  reviewRequired: boolean
  review: ReviewSnapshot | null
  completionInput: CompletionPreconditionInput | null
  selfApprovalPolicy: 'forbid' | 'allow_low_risk'
  workRisk: 'low' | 'standard' | 'high'
  allowedReopenEmployeeIds: readonly string[]
  /** Exact, server-validated refs visible in the canonical work graph. */
  validatedResultRefs: readonly WorkGateRef[]
  /** Canonical hashes of the current TaskResult content, read under the work transaction. */
  validatedResultContentHashes: readonly WorkGateResultContentHash[]
  /** The content hashes frozen into the action-log result for the current review request. */
  reviewResultContentHashes: readonly WorkGateResultContentHash[]
  /** Immutable delegation criteria currently bound to this work, preserving their stored order. */
  delegationDefinitionOfDone: readonly string[]
  /** Canonical refs for the immutable delegation criteria, preserving their stored order. */
  delegationDefinitionOfDoneRefs: readonly WorkGateRef[]
  /** Server-derived identities and hashes for the latest results of all required child delegations. */
  validatedChildResultBindings: readonly ChildResultBinding[]
  /** Session whose subprocess results are frozen into this work/review snapshot. */
  subprocessParentSessionId?: string
  /** Exact server-verified subprocess bindings from the current parent TaskResult envelope. */
  validatedSubprocessResultBindings?: readonly SubprocessResultBinding[]
  /** False when the current source session/results cannot be bound to the frozen TaskResult. */
  subprocessBindingsCurrent?: boolean
  /** The exact criteria pinned by the action-log review request being decided. */
  reviewDefinitionOfDone: readonly string[]
  validatedEvidenceRefs: readonly WorkGateRef[]
  validatedReasonRefs: readonly WorkGateRef[]
}

export type WorkStatusTransitionPlan =
  | {
      action: 'work.complete'
      workRef: WorkGateRef
      expectedWorkVersion: number
      fromState: 'in_progress' | 'in_review'
      toState: 'done'
      completion: Extract<CompletionGateResult, { outcome: 'allowed' }>
    }
  | {
      action: 'work.reopen'
      workRef: WorkGateRef
      expectedWorkVersion: number
      fromState: 'done'
      toState: 'in_progress'
      reasonRefs: readonly WorkGateRef[]
    }

export interface CoreEngineWorkGateAction {
  type: CoreEngineWorkGateActionType
  intentType: CoreEngineWorkGateIntentType
  actionLogId: string
  idempotencyKey: string
  correlationId: string
  commandFingerprint: string
  executionFence: {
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
    workRef: WorkGateRef
    workVersion: number
  }
  plan: ReviewTransitionPlan | WorkStatusTransitionPlan
  /** Review request authority payload; empty for actions that do not create a review. */
  resultContentHashes: readonly WorkGateResultContentHash[]
  /** Immutable delegation definition pinned by a review request; empty for other actions. */
  reviewDefinitionOfDone: readonly string[]
  policyEvidence: {
    decision: 'allow'
    policy_key: 'core.agent_coordination.work_gate.v1'
    authority: 'coreengine'
    actor_employee_id: string
    responsible_employee_id: string
  }
}

export interface PersistedCoreEngineWorkGateAction {
  actionLogId: string
  action: CoreEngineWorkGateAction
}

/**
 * The implementation must lock the exact idempotency namespace and authoritative work graph.
 * `persistAction` is one transaction over the existing canonical review/status owner plus its
 * action log plus typed Review/completion wake causes in the existing session pending-event
 * mechanism.
 * Final-result delivery and unrelated runtime events remain outside this port.
 */
export interface CoreEngineWorkGateTransaction {
  findPersistedAction(input: {
    tenantId: string
    actorEmployeeId: string
    idempotencyKey: string
  }): Promise<PersistedCoreEngineWorkGateAction | null>
  loadSnapshot(intent: CoreEngineWorkGateIntent): Promise<CoreEngineWorkGateSnapshot | null>
  /** Checked after command/work authorization and before the transaction writes any action. */
  assertWorkGateDeliveryAvailable?(): Promise<void>
  persistAction(input: {
    intent: CoreEngineWorkGateIntent
    action: CoreEngineWorkGateAction
    snapshot: CoreEngineWorkGateSnapshot
  }): Promise<void>
}

export interface CoreEngineWorkGateTransactionPort {
  transaction<T>(operation: (trx: CoreEngineWorkGateTransaction) => Promise<T>): Promise<T>
}

export type CoreEngineWorkGateRejectionCode =
  | 'WORK_GATE_CONTRACT_INVALID'
  | 'WORK_GATE_FEATURE_DISABLED'
  | 'WORK_GATE_IDEMPOTENCY_MISMATCH'
  | 'WORK_GATE_PRINCIPAL_FORBIDDEN'
  | 'WORK_GATE_RUNTIME_FENCE_MISMATCH'
  | 'WORK_GATE_SNAPSHOT_MISMATCH'
  | 'DELIVERY_TARGET_UNAVAILABLE'
  | 'WORK_GATE_ACTION_FORBIDDEN'
  | 'WORK_GATE_STATE_CONFLICT'

/** A canonical Review recipient cannot be bound to an existing authorized Task session. */
export class WorkGateDeliveryTargetUnavailableError extends Error {
  readonly code = 'DELIVERY_TARGET_UNAVAILABLE' as const

  constructor() {
    super('A canonical Review delivery target is unavailable.')
    this.name = 'WorkGateDeliveryTargetUnavailableError'
  }
}

export type CoreEngineWorkGateResult =
  | {
      status: 'accepted' | 'duplicate'
      actionLogId: string
      action: CoreEngineWorkGateActionType
      workRef: WorkGateRef
      idempotencyKey: string
      correlationId: string
      delivery: 'deferred'
    }
  | {
      status: 'blocked'
      code: 'COMPLETION_BLOCKED'
      workRef: WorkGateRef
      idempotencyKey: string
      correlationId: string
      blockerFingerprint: string
      blockingReasons: readonly WorkGateBlocker[]
      recommendedTools: readonly string[]
    }
  | {
      status: 'rejected'
      code: CoreEngineWorkGateRejectionCode
      message: string
      workRef: WorkGateRef
      idempotencyKey: string
      correlationId: string
    }

export interface CoreEngineWorkGateAuthorityOptions {
  /** Must remain false until P12/P17 and canonical review/status adapters are integrated. */
  mutationReady: boolean
  transactionPort?: CoreEngineWorkGateTransactionPort
  now?: () => Date
  idFactory?: () => string
}

export interface ComposeCoreEngineWorkGateAuthorityInput {
  /** True only when the canonical review owner can be read and mutated by the transaction port. */
  reviewPersistenceReady?: boolean
  /** True only when the canonical work-status owner can be read and mutated by the transaction port. */
  statusPersistenceReady?: boolean
  transactionPort?: CoreEngineWorkGateTransactionPort
  now?: () => Date
  idFactory?: () => string
}

export interface ExecuteCoreEngineWorkGateIntentInput extends ComposeCoreEngineWorkGateAuthorityInput {
  intent: CoreEngineWorkGateIntent
}

const uuid = z.string().uuid()
const ref = z
  .string()
  .trim()
  .min(3)
  .max(512)
  .regex(/^[a-z][a-z0-9_]*:\S+$/)
const uniqueRefs = z
  .array(ref)
  .max(128)
  .superRefine((refs, context) => {
    if (new Set(refs).size !== refs.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'refs must be unique' })
    }
  })
const dodAssessmentSchema = z
  .object({
    criterionRef: ref,
    outcome: z.literal('satisfied'),
    evidenceRefs: uniqueRefs.min(1),
  })
  .strict()
const commonCommandFields = {
  tenantId: uuid,
  actorEmployeeId: uuid,
  activeHatId: uuid,
  sessionId: uuid,
  expectedSessionVersion: z.number().int().nonnegative(),
  runId: uuid,
  runLeaseOwner: z.string().trim().min(1).max(256),
  runLeaseGeneration: z.number().int().positive(),
  stepId: uuid,
  toolCallId: z.string().trim().min(1).max(256),
  subprocessId: uuid.nullable(),
  workRef: ref,
  expectedWorkVersion: z.number().int().nonnegative(),
} as const
const commonCommandSchema = z.object(commonCommandFields).strict()
const reviewRequestCommandSchema = commonCommandSchema
  .extend({
    reviewerEmployeeId: uuid,
    resultRefs: uniqueRefs.min(1),
    evidenceRefs: uniqueRefs,
    dodAssessments: z.array(dodAssessmentSchema).max(128),
  })
  .strict()
const reviewDecisionCommandSchema = commonCommandSchema
  .extend({ reviewRef: ref, expectedReviewVersion: z.number().int().positive() })
  .strict()
const reviewRejectCommandSchema = reviewDecisionCommandSchema
  .extend({ reasonRefs: uniqueRefs.min(1) })
  .strict()
const reviewRevisionCommandSchema = reviewDecisionCommandSchema
  .extend({ deficiencyRefs: uniqueRefs.min(1) })
  .strict()
const reopenCommandSchema = commonCommandSchema.extend({ reasonRefs: uniqueRefs.min(1) }).strict()

function schemaForIntent(type: CoreEngineWorkGateIntentType): z.ZodTypeAny {
  switch (type) {
    case 'agent_coordination.review.request':
      return reviewRequestCommandSchema
    case 'agent_coordination.review.accept':
      return reviewDecisionCommandSchema
    case 'agent_coordination.review.reject':
      return reviewRejectCommandSchema
    case 'agent_coordination.review.request_revision':
      return reviewRevisionCommandSchema
    case 'agent_coordination.work.complete':
      return commonCommandSchema
    case 'agent_coordination.work.reopen':
      return reopenCommandSchema
  }
}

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

function canonicalWorkGateJson(value: unknown): string {
  const encoded = JSON.stringify(canonicalJsonValue(value))
  if (encoded === undefined) throw new Error('WORK_GATE_CONTRACT_INVALID')
  return encoded
}

function sortedRefs(refs: readonly WorkGateRef[]): WorkGateRef[] {
  return [...refs].sort()
}

function normalizedIntent(intent: CoreEngineWorkGateIntent): CoreEngineWorkGateIntent {
  switch (intent.type) {
    case 'agent_coordination.review.request':
      return {
        ...intent,
        command: {
          ...intent.command,
          resultRefs: sortedRefs(intent.command.resultRefs),
          evidenceRefs: sortedRefs(intent.command.evidenceRefs),
          dodAssessments: [...intent.command.dodAssessments]
            .map((assessment) => ({
              ...assessment,
              evidenceRefs: sortedRefs(assessment.evidenceRefs),
            }))
            .sort((left, right) =>
              left.criterionRef < right.criterionRef
                ? -1
                : left.criterionRef > right.criterionRef
                  ? 1
                  : 0
            ),
        },
      }
    case 'agent_coordination.review.reject':
      return {
        ...intent,
        command: { ...intent.command, reasonRefs: sortedRefs(intent.command.reasonRefs) },
      }
    case 'agent_coordination.review.request_revision':
      return {
        ...intent,
        command: { ...intent.command, deficiencyRefs: sortedRefs(intent.command.deficiencyRefs) },
      }
    case 'agent_coordination.work.reopen':
      return {
        ...intent,
        command: { ...intent.command, reasonRefs: sortedRefs(intent.command.reasonRefs) },
      }
    default:
      return intent
  }
}

export function coreEngineWorkGateIdempotencyKey(intent: CoreEngineWorkGateIntent): string {
  const normalized = normalizedIntent(intent)
  return createHash('sha256')
    .update(
      canonicalWorkGateJson({
        authority: 'coreengine.agent_coordination.work_gate.v1',
        type: normalized.type,
        command: normalized.command,
      })
    )
    .digest('hex')
}

export function coreEngineWorkGateCorrelationId(command: RuntimeFencedCommand): string {
  return `${command.runId}:${command.stepId}:${command.toolCallId}`
}

function actionType(type: CoreEngineWorkGateIntentType): CoreEngineWorkGateActionType {
  return type.replace('agent_coordination.', '') as CoreEngineWorkGateActionType
}

function rejected(
  intent: CoreEngineWorkGateIntent,
  code: CoreEngineWorkGateRejectionCode,
  message: string
): CoreEngineWorkGateResult {
  return {
    status: 'rejected',
    code,
    message,
    workRef: intent.command.workRef,
    idempotencyKey: coreEngineWorkGateIdempotencyKey(intent),
    correlationId: coreEngineWorkGateCorrelationId(intent.command),
  }
}

function invalidContractResult(): CoreEngineWorkGateResult {
  return {
    status: 'rejected',
    code: 'WORK_GATE_CONTRACT_INVALID',
    message: 'work-gate command failed strict validation',
    workRef: 'invalid:command',
    idempotencyKey: createHash('sha256')
      .update('coreengine.agent_coordination.work_gate.invalid.v1')
      .digest('hex'),
    correlationId: 'invalid',
  }
}

function sameRefs(left: readonly WorkGateRef[], right: readonly WorkGateRef[]): boolean {
  return canonicalWorkGateJson(sortedRefs(left)) === canonicalWorkGateJson(sortedRefs(right))
}

function sortedResultContentHashes(
  hashes: readonly WorkGateResultContentHash[]
): WorkGateResultContentHash[] {
  return [...hashes]
    .map(({ resultRef, contentHash }) => ({ resultRef, contentHash }))
    .sort((left, right) =>
      left.resultRef < right.resultRef ? -1 : left.resultRef > right.resultRef ? 1 : 0
    )
}

export function exactResultContentHashes(
  refs: readonly WorkGateRef[],
  hashes: readonly WorkGateResultContentHash[]
): boolean {
  if (
    hashes.length !== refs.length ||
    hashes.some(
      (entry) =>
        !entry ||
        typeof entry.resultRef !== 'string' ||
        typeof entry.contentHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.contentHash)
    )
  ) {
    return false
  }
  const orderedRefs = sortedRefs(refs)
  const orderedHashes = sortedResultContentHashes(hashes)
  return (
    new Set(orderedHashes.map(({ resultRef }) => resultRef)).size === orderedHashes.length &&
    orderedHashes.every(({ resultRef }, index) => resultRef === orderedRefs[index])
  )
}

function sameResultContentHashes(
  left: readonly WorkGateResultContentHash[],
  right: readonly WorkGateResultContentHash[]
): boolean {
  return (
    exactResultContentHashes(
      sortedResultContentHashes(left).map(({ resultRef }) => resultRef),
      left
    ) &&
    exactResultContentHashes(
      sortedResultContentHashes(right).map(({ resultRef }) => resultRef),
      right
    ) &&
    canonicalWorkGateJson(sortedResultContentHashes(left)) ===
      canonicalWorkGateJson(sortedResultContentHashes(right))
  )
}

function sameDefinitionOfDone(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.every((entry) => typeof entry === 'string' && entry.length > 0) &&
    right.every((entry) => typeof entry === 'string' && entry.length > 0) &&
    canonicalWorkGateJson(left) === canonicalWorkGateJson(right)
  )
}

function sameChildResultBindings(
  left: readonly ChildResultBinding[],
  right: readonly ChildResultBinding[]
): boolean {
  const normalize = (bindings: readonly ChildResultBinding[]) =>
    [...bindings].sort((a, b) =>
      a.delegationRef < b.delegationRef ? -1 : a.delegationRef > b.delegationRef ? 1 : 0
    )
  return canonicalWorkGateJson(normalize(left)) === canonicalWorkGateJson(normalize(right))
}

function childResultBindingsMatchHashes(
  bindings: readonly ChildResultBinding[],
  hashes: readonly WorkGateResultContentHash[]
): boolean {
  const delegationRefs = new Set<WorkGateRef>()
  const taskRefs = new Set<WorkGateRef>()
  const resultRefs = new Set<WorkGateRef>()
  for (const binding of bindings) {
    if (
      delegationRefs.has(binding.delegationRef) ||
      taskRefs.has(binding.childTaskRef) ||
      resultRefs.has(binding.resultRef) ||
      !hashes.some(
        ({ resultRef, contentHash }) =>
          resultRef === binding.resultRef && contentHash === binding.contentHash
      )
    ) {
      return false
    }
    delegationRefs.add(binding.delegationRef)
    taskRefs.add(binding.childTaskRef)
    resultRefs.add(binding.resultRef)
  }
  return true
}

function reviewDodAssessmentRefs(assessments: readonly DelegationDodAssessment[]): WorkGateRef[] {
  return assessments.map(({ criterionRef }) => criterionRef).sort()
}

function reviewAssessmentHasOnlyCurrentEvidence(
  assessments: readonly DelegationDodAssessment[],
  snapshot: CoreEngineWorkGateSnapshot
): boolean {
  const expectedCriterionRefs = new Set(snapshot.delegationDefinitionOfDoneRefs)
  const currentEvidenceRefs = new Set([
    ...snapshot.validatedResultRefs,
    ...snapshot.validatedEvidenceRefs,
  ])
  const seen = new Set<WorkGateRef>()
  for (const assessment of assessments) {
    if (
      !expectedCriterionRefs.has(assessment.criterionRef) ||
      seen.has(assessment.criterionRef) ||
      assessment.evidenceRefs.some((ref) => !currentEvidenceRefs.has(ref))
    ) {
      return false
    }
    seen.add(assessment.criterionRef)
  }
  return true
}

function sameSubprocessResultBindings(
  left: readonly SubprocessResultBinding[] | undefined,
  right: readonly SubprocessResultBinding[] | undefined
): boolean {
  const canonical = (bindings: readonly SubprocessResultBinding[] | undefined) =>
    [...(bindings ?? [])]
      .map(({ subprocessRef, resultRef, contentHash }) => ({
        subprocessRef,
        resultRef,
        contentHash,
      }))
      .sort((a, b) =>
        a.subprocessRef < b.subprocessRef ? -1 : a.subprocessRef > b.subprocessRef ? 1 : 0
      )
  return canonicalWorkGateJson(canonical(left)) === canonicalWorkGateJson(canonical(right))
}

function reviewAssessmentCoversRequiredChildren(
  assessments: readonly DelegationDodAssessment[],
  bindings: readonly ChildResultBinding[],
  subprocessBindings: readonly SubprocessResultBinding[] | undefined,
  snapshot: CoreEngineWorkGateSnapshot
): boolean {
  const assessedResultRefs = new Set(assessments.flatMap(({ evidenceRefs }) => evidenceRefs))
  const requiredChildren =
    snapshot.completionInput?.children.filter(
      (child) => child.required && child.kind === 'delegation' && child.resultRef !== null
    ) ?? []
  const bindingsByDelegation = new Map(bindings.map((binding) => [binding.delegationRef, binding]))
  const delegationChildrenCovered = requiredChildren.every((child) => {
    const binding = bindingsByDelegation.get(child.ref)
    return (
      binding !== undefined &&
      binding.resultRef === child.resultRef &&
      assessedResultRefs.has(binding.resultRef)
    )
  })
  if (!delegationChildrenCovered) return false

  const requiredSubprocessChildren =
    snapshot.completionInput?.children.filter(
      (child) => child.required && child.kind === 'subprocess' && child.resultRef !== null
    ) ?? []
  if (requiredSubprocessChildren.length === 0) return true
  const parentResultRef = snapshot.completionInput?.finalResultRef
  if (!parentResultRef || !assessedResultRefs.has(parentResultRef)) return false
  const subprocessByRef = new Map(
    (subprocessBindings ?? []).map((binding) => [binding.subprocessRef, binding])
  )
  return requiredSubprocessChildren.every((child) => {
    const binding = subprocessByRef.get(child.ref)
    return binding !== undefined && binding.resultRef === child.resultRef
  })
}

function reviewContentMatchesCurrent(snapshot: CoreEngineWorkGateSnapshot): boolean {
  const review = snapshot.review
  return (
    review !== null &&
    snapshot.subprocessBindingsCurrent !== false &&
    (review.subprocessParentSessionId ?? snapshot.sessionId) ===
      (snapshot.subprocessParentSessionId ?? snapshot.sessionId) &&
    sameSubprocessResultBindings(
      review.subprocessResultBindings,
      snapshot.validatedSubprocessResultBindings
    ) &&
    sameRefs(review.resultRefs, snapshot.validatedResultRefs) &&
    sameRefs(review.evidenceRefs, snapshot.validatedEvidenceRefs) &&
    exactResultContentHashes(review.resultRefs, snapshot.reviewResultContentHashes) &&
    exactResultContentHashes(snapshot.validatedResultRefs, snapshot.validatedResultContentHashes) &&
    sameResultContentHashes(
      snapshot.reviewResultContentHashes,
      snapshot.validatedResultContentHashes
    ) &&
    sameDefinitionOfDone(snapshot.reviewDefinitionOfDone, snapshot.delegationDefinitionOfDone) &&
    sameRefs(
      snapshot.delegationDefinitionOfDoneRefs,
      snapshot.completionInput?.definitionOfDone.map(({ ref }) => ref) ?? []
    ) &&
    canonicalWorkGateJson(reviewDodAssessmentRefs(review.dodAssessments)) ===
      canonicalWorkGateJson([...snapshot.delegationDefinitionOfDoneRefs].sort()) &&
    reviewAssessmentHasOnlyCurrentEvidence(review.dodAssessments, snapshot) &&
    reviewAssessmentCoversRequiredChildren(
      review.dodAssessments,
      review.childResultBindings,
      review.subprocessResultBindings,
      snapshot
    ) &&
    sameChildResultBindings(review.childResultBindings, snapshot.validatedChildResultBindings) &&
    childResultBindingsMatchHashes(
      snapshot.validatedChildResultBindings,
      snapshot.validatedResultContentHashes
    )
  )
}

function validateRuntimeFence(
  command: RuntimeFencedCommand,
  snapshot: CoreEngineWorkGateSnapshot,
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
    return 'tenant, employee, hat, session, run, step, tool-call, and lease generation must match exactly'
  }
  const leaseExpiry = Date.parse(snapshot.runLeaseExpiresAt)
  if (
    snapshot.agentLoopVersion !== 'canonical' ||
    snapshot.subprocessId !== null ||
    snapshot.runFinishedAt !== null ||
    !Number.isFinite(leaseExpiry) ||
    leaseExpiry <= now.getTime()
  ) {
    return 'the canonical employee run must be unfinished with an unexpired exact-generation lease'
  }
  return null
}

function validateWorkSnapshot(
  command: RuntimeFencedCommand,
  snapshot: CoreEngineWorkGateSnapshot
): string | null {
  if (
    snapshot.workTenantId !== command.tenantId ||
    snapshot.workRef !== command.workRef ||
    snapshot.workVersion !== command.expectedWorkVersion
  ) {
    return 'tenant, work ref, and work OCC version must match authoritative state exactly'
  }
  return null
}

function validateCompletionSnapshot(
  snapshot: CoreEngineWorkGateSnapshot,
  requestedTransition: 'review' | 'done',
  dodAssessments?: readonly DelegationDodAssessment[],
  childResultBindings?: readonly ChildResultBinding[],
  subprocessResultBindings?: readonly SubprocessResultBinding[]
): CompletionGateResult | null {
  const input = snapshot.completionInput
  if (
    !input ||
    snapshot.subprocessBindingsCurrent === false ||
    input.workRef !== snapshot.workRef ||
    input.requestedTransition !== requestedTransition ||
    input.requesterEmployeeId !== snapshot.requesterEmployeeId ||
    input.responsibleEmployeeId !== snapshot.responsibleEmployeeId ||
    input.reviewerEmployeeId !== snapshot.reviewerEmployeeId
  ) {
    return null
  }
  const assessments = dodAssessments ?? snapshot.review?.dodAssessments ?? []
  const resultBindings = childResultBindings ?? snapshot.review?.childResultBindings ?? []
  const subprocessBindings =
    subprocessResultBindings ??
    snapshot.review?.subprocessResultBindings ??
    snapshot.validatedSubprocessResultBindings ??
    []
  const assessmentByRef = new Map(
    assessments.map((assessment) => [assessment.criterionRef, assessment])
  )
  const evidenceResultRefs = new Set(assessments.flatMap((assessment) => assessment.evidenceRefs))
  const childBindingByDelegation = new Map(
    resultBindings.map((binding) => [binding.delegationRef, binding])
  )
  const subprocessBindingByRef = new Map(
    subprocessBindings.map((binding) => [binding.subprocessRef, binding])
  )
  return evaluateCompletionPreconditions({
    ...input,
    definitionOfDone: input.definitionOfDone.map((requirement) => ({
      ...requirement,
      persistedEvidenceRefs: assessmentByRef.get(requirement.ref)?.evidenceRefs ?? [],
    })),
    children: input.children.map((child) => {
      if (child.kind === 'subprocess') {
        const binding = subprocessBindingByRef.get(child.ref)
        return (
          snapshot.subprocessBindingsCurrent !== false &&
          binding &&
          binding.resultRef === child.resultRef &&
          input.finalResultRef &&
          evidenceResultRefs.has(input.finalResultRef)
        )
          ? { ...child, incorporationEvidenceRefs: [input.finalResultRef] }
          : child
      }
      const binding = childBindingByDelegation.get(child.ref)
      return binding &&
        binding.resultRef === child.resultRef &&
        evidenceResultRefs.has(binding.resultRef)
        ? { ...child, incorporationEvidenceRefs: [binding.resultRef] }
        : child
    }),
  })
}

function requiredReviewBlocker(
  snapshot: CoreEngineWorkGateSnapshot
): Extract<CompletionGateResult, { outcome: 'blocked' }> | null {
  const acceptedExactReview =
    snapshot.review !== null &&
    exactReviewSnapshot(snapshot, snapshot.review.reviewRef) &&
    snapshot.review.state === 'accepted' &&
    reviewContentMatchesCurrent(snapshot)
  if ((!snapshot.reviewRequired && snapshot.review === null) || acceptedExactReview) return null

  const blockers: WorkGateBlocker[] = [
    {
      code: 'REQUIRED_REVIEW_OPEN',
      ref: snapshot.review?.reviewRef ?? snapshot.workRef,
    },
  ]
  return {
    outcome: 'blocked',
    code: 'COMPLETION_BLOCKED',
    requestedTransition: 'done',
    blockerFingerprint: blockerFingerprint(blockers),
    blockers,
    recommendedTools: [],
  }
}

function exactReviewSnapshot(
  snapshot: CoreEngineWorkGateSnapshot,
  reviewRef: WorkGateRef
): boolean {
  const review = snapshot.review
  return (
    review !== null &&
    review.reviewRef === reviewRef &&
    review.workRef === snapshot.workRef &&
    review.responsibleEmployeeId === snapshot.responsibleEmployeeId &&
    review.reviewerEmployeeId === snapshot.reviewerEmployeeId &&
    review.responseOwnerEmployeeId === snapshot.responseOwnerEmployeeId
  )
}

/**
 * PPW-301 required-output projection input: the bridge payload of a task result whose
 * `result_type` is `artifact_ref`, shaped exactly like `TaskArtifactRefPayload` from
 * `services/taskArtifactBridge`. It is re-declared here — structurally, not imported — because
 * this authority owns no service (see `workGatesAuthority.source-contract.test.ts`): the
 * snapshot owner parses the row and
 */
export interface ArtifactRefOutputPayload {
  readonly artifact_ref: string
  readonly revision_ref: string
  readonly required_outputs: readonly string[]
}

/**
 * Project the required output slots against the resolved revision, in the DB vocabulary
 * (`pending|ready|failed|retired`). A required format with no matching slot — and every
 * required format when the read failed or the current revision is not the pinned one —
 * projects as `pending`: the finalization barrier reads the receipt state, never a guess
 * (spec/05:67; L03 done_when). An unverifiable state therefore blocks completion
 * (fail-closed) instead of silently allowing it.
 */
export function projectRequiredOutputSlots(
  payload: ArtifactRefOutputPayload,
  view: ArtifactInstanceView | null
): RequiredOutputSlotInput[] {
  const slots: RequiredOutputSlotInput[] = []
  const seen = new Set<string>()
  const revision =
    view !== null && view.current_revision.id === payload.revision_ref
      ? view.current_revision
      : null
  for (const format of payload.required_outputs) {
    const matches = revision ? revision.outputs.filter((slot) => slot.format === format) : []
    if (matches.length === 0) {
      const slotRef = `artifact_output:${payload.revision_ref}:${format}` as const
      if (seen.has(slotRef)) continue
      seen.add(slotRef)
      slots.push({ slot_ref: slotRef, state: 'pending' })
      continue
    }
    for (const slot of matches) {
      const slotRef = `artifact_output:${slot.id}` as const
      if (seen.has(slotRef)) continue
      seen.add(slotRef)
      slots.push({ slot_ref: slotRef, state: slot.state })
    }
  }
  return slots
}

/**
 * Snapshot-owner assembly for `CompletionPreconditionInput.requiredOutputSlots`: loads the
 * referenced artifact through the injected Contract-1 read port — owner-scoped by its
 * implementation; this file never issues SQL — and projects the required outputs. A failing
 * read (missing owner context, inaccessible reference) projects everything as `pending`, so
 * the gate blocks instead of throwing out of the completion path.
 */
export async function assembleRequiredOutputSlots(input: {
  payload: ArtifactRefOutputPayload
  ctx: ArtifactCtx
  readPort: Pick<ArtifactReadPort, 'resolve'>
}): Promise<RequiredOutputSlotInput[]> {
  let view: ArtifactInstanceView | null
  try {
    view = await input.readPort.resolve(input.payload.artifact_ref, input.ctx)
  } catch {
    view = null
  }
  return projectRequiredOutputSlots(input.payload, view)
}

function reviewErrorCode(error: WorkGateError): CoreEngineWorkGateRejectionCode {
  return error.code === 'REVIEW_VERSION_STALE' || error.code === 'REVIEW_STATE_INVALID'
    ? 'WORK_GATE_STATE_CONFLICT'
    : 'WORK_GATE_ACTION_FORBIDDEN'
}

function buildPlan(input: {
  intent: CoreEngineWorkGateIntent
  snapshot: CoreEngineWorkGateSnapshot
  actionLogId: string
}):
  | { outcome: 'planned'; plan: ReviewTransitionPlan | WorkStatusTransitionPlan }
  | { outcome: 'blocked'; completion: Extract<CompletionGateResult, { outcome: 'blocked' }> }
  | { outcome: 'rejected'; code: CoreEngineWorkGateRejectionCode; message: string } {
  const { intent, snapshot } = input
  try {
    switch (intent.type) {
      case 'agent_coordination.review.request': {
        if (
          snapshot.workState !== 'in_progress' ||
          intent.command.actorEmployeeId !== snapshot.responsibleEmployeeId ||
          intent.command.reviewerEmployeeId !== snapshot.reviewerEmployeeId ||
          !reviewAssessmentHasOnlyCurrentEvidence(intent.command.dodAssessments, snapshot) ||
          !childResultBindingsMatchHashes(
            snapshot.validatedChildResultBindings,
            snapshot.validatedResultContentHashes
          ) ||
          snapshot.subprocessBindingsCurrent === false ||
          !sameRefs(
            snapshot.delegationDefinitionOfDoneRefs,
            snapshot.completionInput?.definitionOfDone.map(({ ref }) => ref) ?? []
          ) ||
          !sameRefs(intent.command.resultRefs, snapshot.validatedResultRefs) ||
          !exactResultContentHashes(
            intent.command.resultRefs,
            snapshot.validatedResultContentHashes
          ) ||
          !sameRefs(intent.command.evidenceRefs, snapshot.validatedEvidenceRefs)
        ) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_ACTION_FORBIDDEN',
            message:
              'review request actor, reviewer, state, and validated refs must match authoritative work',
          }
        }
        const completion = validateCompletionSnapshot(
          snapshot,
          'review',
          intent.command.dodAssessments,
          snapshot.validatedChildResultBindings,
          snapshot.validatedSubprocessResultBindings
        )
        if (!completion) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_SNAPSHOT_MISMATCH',
            message: 'authoritative review completion snapshot is unavailable or inconsistent',
          }
        }
        if (completion.outcome === 'blocked') return { outcome: 'blocked', completion }
        return {
          outcome: 'planned',
          plan: planReviewRequest({
            reviewRef: `review:${input.actionLogId}`,
            workRef: intent.command.workRef,
            actorEmployeeId: intent.command.actorEmployeeId,
            responsibleEmployeeId: snapshot.responsibleEmployeeId,
            reviewerEmployeeId: intent.command.reviewerEmployeeId,
            responseOwnerEmployeeId: snapshot.responseOwnerEmployeeId,
            resultRefs: sortedRefs(intent.command.resultRefs),
            evidenceRefs: sortedRefs(intent.command.evidenceRefs),
            dodAssessments: intent.command.dodAssessments,
            childResultBindings: snapshot.validatedChildResultBindings,
            subprocessParentSessionId: snapshot.subprocessParentSessionId ?? snapshot.sessionId,
            subprocessResultBindings: snapshot.validatedSubprocessResultBindings ?? [],
            expectedWorkVersion: intent.command.expectedWorkVersion,
            selfApprovalPolicy: snapshot.selfApprovalPolicy,
            workRisk: snapshot.workRisk,
          }),
        }
      }
      case 'agent_coordination.review.accept': {
        if (
          snapshot.workState !== 'in_review' ||
          !snapshot.review ||
          !exactReviewSnapshot(snapshot, intent.command.reviewRef)
        ) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_SNAPSHOT_MISMATCH',
            message: 'authoritative review snapshot is unavailable or mismatched',
          }
        }
        if (!reviewContentMatchesCurrent(snapshot)) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_STATE_CONFLICT',
            message: 'reviewed TaskResult refs or content changed after the review request',
          }
        }
        const completion = validateCompletionSnapshot(snapshot, 'done')
        if (!completion) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_SNAPSHOT_MISMATCH',
            message: 'authoritative completion snapshot is unavailable or inconsistent',
          }
        }
        if (completion.outcome === 'blocked') return { outcome: 'blocked', completion }
        return {
          outcome: 'planned',
          plan: planReviewAccept({
            actorEmployeeId: intent.command.actorEmployeeId,
            expectedReviewVersion: intent.command.expectedReviewVersion,
            review: snapshot.review,
            completion,
            selfApprovalPolicy: snapshot.selfApprovalPolicy,
            workRisk: snapshot.workRisk,
          }),
        }
      }
      case 'agent_coordination.review.reject':
      case 'agent_coordination.review.request_revision': {
        if (
          snapshot.workState !== 'in_review' ||
          !snapshot.review ||
          !exactReviewSnapshot(snapshot, intent.command.reviewRef)
        ) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_SNAPSHOT_MISMATCH',
            message: 'authoritative review snapshot is unavailable or mismatched',
          }
        }
        if (!reviewContentMatchesCurrent(snapshot)) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_STATE_CONFLICT',
            message: 'reviewed TaskResult refs or content changed after the review request',
          }
        }
        const refs =
          intent.type === 'agent_coordination.review.reject'
            ? intent.command.reasonRefs
            : intent.command.deficiencyRefs
        if (!sameRefs(refs, snapshot.validatedReasonRefs)) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_ACTION_FORBIDDEN',
            message: 'review reasons must be exact server-validated refs',
          }
        }
        return {
          outcome: 'planned',
          plan:
            intent.type === 'agent_coordination.review.reject'
              ? planReviewReject({
                  actorEmployeeId: intent.command.actorEmployeeId,
                  expectedReviewVersion: intent.command.expectedReviewVersion,
                  review: snapshot.review,
                  reasonRefs: sortedRefs(intent.command.reasonRefs),
                })
              : planReviewRevision({
                  actorEmployeeId: intent.command.actorEmployeeId,
                  expectedReviewVersion: intent.command.expectedReviewVersion,
                  review: snapshot.review,
                  deficiencyRefs: sortedRefs(intent.command.deficiencyRefs),
                }),
        }
      }
      case 'agent_coordination.work.complete': {
        if (
          intent.command.actorEmployeeId !== snapshot.responsibleEmployeeId ||
          snapshot.workState === 'done'
        ) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_ACTION_FORBIDDEN',
            message:
              'only the responsible employee may complete work after any required review is accepted',
          }
        }
        const reviewBlocker = requiredReviewBlocker(snapshot)
        if (reviewBlocker) return { outcome: 'blocked', completion: reviewBlocker }
        const completion = validateCompletionSnapshot(snapshot, 'done')
        if (!completion) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_SNAPSHOT_MISMATCH',
            message: 'authoritative completion snapshot is unavailable or inconsistent',
          }
        }
        if (completion.outcome === 'blocked') return { outcome: 'blocked', completion }
        return {
          outcome: 'planned',
          plan: {
            action: 'work.complete',
            workRef: snapshot.workRef,
            expectedWorkVersion: snapshot.workVersion,
            fromState: snapshot.workState,
            toState: 'done',
            completion,
          },
        }
      }
      case 'agent_coordination.work.reopen': {
        if (
          snapshot.workState !== 'done' ||
          !snapshot.allowedReopenEmployeeIds.includes(intent.command.actorEmployeeId) ||
          !sameRefs(intent.command.reasonRefs, snapshot.validatedReasonRefs)
        ) {
          return {
            outcome: 'rejected',
            code: 'WORK_GATE_ACTION_FORBIDDEN',
            message:
              'reopen requires completed work, an authorized employee, and exact validated reason refs',
          }
        }
        return {
          outcome: 'planned',
          plan: {
            action: 'work.reopen',
            workRef: snapshot.workRef,
            expectedWorkVersion: snapshot.workVersion,
            fromState: 'done',
            toState: 'in_progress',
            reasonRefs: sortedRefs(intent.command.reasonRefs),
          },
        }
      }
    }
  } catch (error) {
    if (error instanceof WorkGateError) {
      return { outcome: 'rejected', code: reviewErrorCode(error), message: error.message }
    }
    throw error
  }
}

function exactReplay(
  persisted: PersistedCoreEngineWorkGateAction,
  intent: CoreEngineWorkGateIntent,
  idempotencyKey: string
): boolean {
  const action = persisted.action
  const resultHashesMatchAction =
    intent.type === 'agent_coordination.review.request'
      ? action.plan.action === 'review.request' &&
        action.plan.snapshot.reviewRef === `review:${action.actionLogId}` &&
        sameRefs(action.plan.snapshot.resultRefs, intent.command.resultRefs) &&
        sameRefs(action.plan.snapshot.evidenceRefs, intent.command.evidenceRefs) &&
        canonicalWorkGateJson(action.plan.snapshot.dodAssessments) ===
          canonicalWorkGateJson(intent.command.dodAssessments) &&
        action.plan.snapshot.childResultBindings.every((binding) =>
          action.resultContentHashes.some(
            ({ resultRef, contentHash }) =>
              resultRef === binding.resultRef && contentHash === binding.contentHash
          )
        ) &&
        exactResultContentHashes(action.plan.snapshot.resultRefs, action.resultContentHashes) &&
        action.reviewDefinitionOfDone.every((item) => typeof item === 'string' && item.length > 0)
      : action.resultContentHashes.length === 0 && action.reviewDefinitionOfDone.length === 0
  return (
    resultHashesMatchAction &&
    persisted.actionLogId === action.actionLogId &&
    action.intentType === intent.type &&
    action.type === actionType(intent.type) &&
    action.idempotencyKey === idempotencyKey &&
    action.commandFingerprint === idempotencyKey &&
    action.correlationId === coreEngineWorkGateCorrelationId(intent.command) &&
    action.executionFence.tenantId === intent.command.tenantId &&
    action.executionFence.actorEmployeeId === intent.command.actorEmployeeId &&
    action.executionFence.activeHatId === intent.command.activeHatId &&
    action.executionFence.sessionId === intent.command.sessionId &&
    action.executionFence.sessionVersion === intent.command.expectedSessionVersion &&
    action.executionFence.runId === intent.command.runId &&
    action.executionFence.runLeaseOwner === intent.command.runLeaseOwner &&
    action.executionFence.runLeaseGeneration === intent.command.runLeaseGeneration &&
    action.executionFence.stepId === intent.command.stepId &&
    action.executionFence.toolCallId === intent.command.toolCallId &&
    action.executionFence.workRef === intent.command.workRef &&
    action.executionFence.workVersion === intent.command.expectedWorkVersion
  )
}

export class CoreEngineWorkGateAuthority {
  constructor(private readonly options: CoreEngineWorkGateAuthorityOptions) {}

  async execute(candidate: CoreEngineWorkGateIntent): Promise<CoreEngineWorkGateResult> {
    if (!candidate || typeof candidate !== 'object') {
      return invalidContractResult()
    }
    const candidateType = (candidate as { type?: unknown }).type
    if (
      typeof candidateType !== 'string' ||
      !COREENGINE_WORK_GATE_INTENTS.includes(candidateType as CoreEngineWorkGateIntentType)
    ) {
      return invalidContractResult()
    }
    const parsed = schemaForIntent(candidateType as CoreEngineWorkGateIntentType).safeParse(
      (candidate as { command?: unknown }).command
    )
    if (!parsed.success) {
      return invalidContractResult()
    }
    const intent = normalizedIntent({
      type: candidateType,
      command: parsed.data,
    } as CoreEngineWorkGateIntent)
    if (intent.command.subprocessId !== null) {
      return rejected(
        intent,
        'WORK_GATE_PRINCIPAL_FORBIDDEN',
        'subprocess principals cannot mutate employee review or completion state'
      )
    }
    if (!this.options.mutationReady || !this.options.transactionPort) {
      return rejected(
        intent,
        'WORK_GATE_FEATURE_DISABLED',
        'work-gate mutations remain disabled until P12/P17 and canonical review/status adapters are integrated'
      )
    }

    const now = this.options.now?.() ?? new Date()
    const idFactory = this.options.idFactory ?? randomUUID
    const idempotencyKey = coreEngineWorkGateIdempotencyKey(intent)
    const correlationId = coreEngineWorkGateCorrelationId(intent.command)
    return this.options.transactionPort.transaction(async (trx) => {
      const persisted = await trx.findPersistedAction({
        tenantId: intent.command.tenantId,
        actorEmployeeId: intent.command.actorEmployeeId,
        idempotencyKey,
      })
      if (persisted) {
        if (!exactReplay(persisted, intent, idempotencyKey)) {
          return rejected(
            intent,
            'WORK_GATE_IDEMPOTENCY_MISMATCH',
            'persisted action is not bound to the exact command and execution fence'
          )
        }
        return {
          status: 'duplicate',
          actionLogId: persisted.actionLogId,
          action: persisted.action.type,
          workRef: intent.command.workRef,
          idempotencyKey,
          correlationId,
          delivery: 'deferred',
        }
      }

      let snapshot: CoreEngineWorkGateSnapshot | null
      try {
        snapshot = await trx.loadSnapshot(intent)
      } catch (error) {
        if (error instanceof WorkGateDeliveryTargetUnavailableError) {
          return rejected(intent, error.code, error.message)
        }
        throw error
      }
      if (!snapshot) {
        return rejected(
          intent,
          'WORK_GATE_SNAPSHOT_MISMATCH',
          'authoritative work snapshot is unavailable'
        )
      }
      const runtimeFenceError = validateRuntimeFence(intent.command, snapshot, now)
      if (runtimeFenceError) {
        return rejected(intent, 'WORK_GATE_RUNTIME_FENCE_MISMATCH', runtimeFenceError)
      }
      const workSnapshotError = validateWorkSnapshot(intent.command, snapshot)
      if (workSnapshotError) {
        return rejected(intent, 'WORK_GATE_SNAPSHOT_MISMATCH', workSnapshotError)
      }

      const actionLogId = idFactory()
      const planResult = buildPlan({ intent, snapshot, actionLogId })
      if (planResult.outcome === 'blocked') {
        return {
          status: 'blocked',
          code: 'COMPLETION_BLOCKED',
          workRef: intent.command.workRef,
          idempotencyKey,
          correlationId,
          blockerFingerprint: planResult.completion.blockerFingerprint,
          blockingReasons: planResult.completion.blockers,
          recommendedTools: planResult.completion.recommendedTools,
        }
      }
      if (planResult.outcome === 'rejected') {
        return rejected(intent, planResult.code, planResult.message)
      }

      try {
        await trx.assertWorkGateDeliveryAvailable?.()
      } catch (error) {
        if (error instanceof WorkGateDeliveryTargetUnavailableError) {
          return rejected(intent, error.code, error.message)
        }
        throw error
      }

      const action: CoreEngineWorkGateAction = {
        type: actionType(intent.type),
        intentType: intent.type,
        actionLogId,
        idempotencyKey,
        correlationId,
        commandFingerprint: idempotencyKey,
        executionFence: {
          tenantId: intent.command.tenantId,
          actorEmployeeId: intent.command.actorEmployeeId,
          activeHatId: intent.command.activeHatId,
          sessionId: intent.command.sessionId,
          sessionVersion: intent.command.expectedSessionVersion,
          runId: intent.command.runId,
          runLeaseOwner: intent.command.runLeaseOwner,
          runLeaseGeneration: intent.command.runLeaseGeneration,
          stepId: intent.command.stepId,
          toolCallId: intent.command.toolCallId,
          workRef: intent.command.workRef,
          workVersion: intent.command.expectedWorkVersion,
        },
        plan: planResult.plan,
        resultContentHashes:
          intent.type === 'agent_coordination.review.request'
            ? sortedResultContentHashes(snapshot.validatedResultContentHashes)
            : [],
        reviewDefinitionOfDone:
          intent.type === 'agent_coordination.review.request'
            ? [...snapshot.delegationDefinitionOfDone]
            : [],
        policyEvidence: {
          decision: 'allow',
          policy_key: 'core.agent_coordination.work_gate.v1',
          authority: 'coreengine',
          actor_employee_id: intent.command.actorEmployeeId,
          responsible_employee_id: snapshot.responsibleEmployeeId,
        },
      }
      await trx.persistAction({ intent, action, snapshot })
      return {
        status: 'accepted',
        actionLogId,
        action: action.type,
        workRef: intent.command.workRef,
        idempotencyKey,
        correlationId,
        delivery: 'deferred',
      }
    })
  }
}

/**
 * Composes the checked Work Gates implementation without allowing a readiness flag to outrun its
 * dependencies. Both canonical persistence owners and their shared atomic transaction port are
 * required; every partial composition remains feature-off.
 */
export function composeCoreEngineWorkGateAuthority(
  input: ComposeCoreEngineWorkGateAuthorityInput = {}
): CoreEngineWorkGateAuthority {
  const transactionPort = input.transactionPort
  return new CoreEngineWorkGateAuthority({
    mutationReady:
      input.reviewPersistenceReady === true &&
      input.statusPersistenceReady === true &&
      transactionPort !== undefined,
    ...(transactionPort ? { transactionPort } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.idFactory ? { idFactory: input.idFactory } : {}),
  })
}

/**
 * The single CoreEngine caller for Work Gates. It deliberately receives all three productive
 * dependencies together and delegates every decision and write to the canonical authority. A
 * partial composition reaches the same typed feature-off result without entering persistence.
 */
export async function executeCoreEngineWorkGateIntent(
  input: ExecuteCoreEngineWorkGateIntentInput
): Promise<CoreEngineWorkGateResult> {
  const { intent, ...composition } = input
  return composeCoreEngineWorkGateAuthority(composition).execute(intent)
}

/**
 * Productive composition site. It remains fail-closed until the canonical review/status adapter
 * supplies one atomic transaction port and explicitly attests both persistence owners ready.
 */
export const coreEngineWorkGateAuthority = composeCoreEngineWorkGateAuthority()
