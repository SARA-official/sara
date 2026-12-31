import {
  requireAtomicUnitAu7Decision,
  type AtomicUnitAu7GovernanceGate,
  type AtomicUnitAu7Scope,
} from './AtomicUnitAu7Governance'
import { stableHash, stableOperationId } from './AtomicUnitStore'
import { z } from 'zod'
import type { MemoryDecisionCorrection } from '../chat/memoryContracts'

export const ATOMIC_UNIT_GOVERNED_ACTIONS = [
  'confirm',
  'reject',
  'correct',
  'promote_scope',
  'invalidate',
  'retract',
  'forget',
  'revert_confirm',
  'revert_correct',
  'reinstate',
] as const

export type AtomicUnitGovernedAction = (typeof ATOMIC_UNIT_GOVERNED_ACTIONS)[number]
export type AtomicUnitGovernedTargetKind = 'candidate' | 'unit' | 'legacy_family'

export interface AtomicUnitCanonicalUpdateRequest {
  readonly interactionId: string
  readonly agentId: string
  readonly command: Readonly<Record<string, unknown>>
}

export const AtomicUnitAgentOriginSchema = z
  .object({
    agent_label: z.string().trim().min(1).max(160),
    approval_ref: z.string().trim().min(1).max(200),
  })
  .strict()

export interface AtomicUnitGovernedActionInput {
  readonly action: AtomicUnitGovernedAction
  readonly scope: AtomicUnitAu7Scope
  readonly tenantId: string
  readonly actorUserId: string
  readonly agentOrigin?: z.infer<typeof AtomicUnitAgentOriginSchema>
  readonly targetKind: AtomicUnitGovernedTargetKind
  readonly targetId: string
  readonly requestId: string
  readonly reasonCode: string
  readonly expectedRevision: number | null
  readonly expectedPolicyRevision: string | null
  readonly expectedHeadVersions: Readonly<Record<string, number>>
  readonly correctionText: string | null
  /** Server-only session-note split or agreement replacement. */
  readonly existingReplacementUnitId?: string
  readonly reasonMessageId?: string
  readonly decisionCorrection?: MemoryDecisionCorrection
  readonly proposedScope: Readonly<Record<string, string>> | null
  readonly canonicalUpdate: AtomicUnitCanonicalUpdateRequest | null
}

export interface AtomicUnitGovernedSemanticResult {
  readonly status: string
  readonly staleReadsBlocked: boolean
  readonly details: Readonly<Record<string, unknown>>
}

export interface AtomicUnitGovernedSemanticPort {
  apply(
    input: AtomicUnitGovernedActionInput,
    operationId: string
  ): Promise<AtomicUnitGovernedSemanticResult>
}

export interface AtomicUnitCanonicalProposalPort {
  create(input: {
    readonly operationId: string
    readonly tenantId: string
    readonly actorUserId: string
    readonly action: Extract<AtomicUnitGovernedAction, 'correct' | 'promote_scope'>
    readonly targetId: string
    readonly correctionText: string | null
    readonly proposedScope: Readonly<Record<string, string>> | null
    readonly update: AtomicUnitCanonicalUpdateRequest
  }): Promise<{ readonly proposalId: string; readonly status: 'pending_confirmation' }>
  confirmAndExecute(input: {
    readonly operationId: string
    readonly proposalId: string
    readonly tenantId: string
    readonly actorUserId: string
    readonly update: AtomicUnitCanonicalUpdateRequest
  }): Promise<AtomicUnitCanonicalExecutionEvidence>
}

export interface AtomicUnitCanonicalExecutionEvidence {
  readonly proposalId: string
  readonly confirmationActionLogId: string
  readonly confirmationTraceId: string
  readonly actionLogId: string
  readonly traceId: string
  readonly mutationCount: number
  readonly commandIntent: string
}

export type AtomicUnitGovernedTransitionState =
  | 'requested'
  | 'semantic_applied'
  | 'proposal_created'
  | 'proposal_pending_confirmation'
  | 'completed'
  | 'rejected'
  | 'compensated'

export interface AtomicUnitGovernedActionRecord {
  readonly id: string
  readonly operationId: string
  readonly tenantId: string
  readonly payloadHash: string
  readonly latestSequence: number
  readonly latestState: AtomicUnitGovernedTransitionState
  readonly result: Readonly<Record<string, unknown>>
  readonly coreProposalId: string | null
}

export interface AtomicUnitGovernedActionStore {
  begin(input: {
    readonly operationId: string
    readonly payloadHash: string
    readonly governanceDecisionId: string
    readonly action: AtomicUnitGovernedActionInput
  }): Promise<{ readonly record: AtomicUnitGovernedActionRecord; readonly inserted: boolean }>
  append(input: {
    readonly action: AtomicUnitGovernedActionRecord
    readonly expectedSequence: number
    readonly state: AtomicUnitGovernedTransitionState
    readonly result: Readonly<Record<string, unknown>>
    readonly compensation: Readonly<Record<string, unknown>>
    readonly coreProposalId: string | null
  }): Promise<AtomicUnitGovernedActionRecord | null>
}

export interface AtomicUnitGovernedActionResult {
  readonly schema: 'sara.atomic-unit-governed-action-result.v1'
  readonly actionId: string
  readonly operationId: string
  readonly action: AtomicUnitGovernedAction
  readonly state: 'completed' | 'candidate_pending_review' | 'proposal_pending_confirmation'
  readonly semantic: AtomicUnitGovernedSemanticResult
  readonly canonicalUpdateProposal: {
    readonly proposalId: string
    readonly status: 'pending_confirmation' | 'executed'
    readonly executionEvidence?: AtomicUnitCanonicalExecutionEvidence
  } | null
  readonly exactRetry: boolean
}

export class AtomicUnitGovernedActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: 400 | 403 | 404 | 409 | 500 | 502
  ) {
    super(message)
    this.name = 'AtomicUnitGovernedActionError'
  }
}

export class AtomicUnitGovernedActionCoordinator {
  constructor(
    private readonly gate: AtomicUnitAu7GovernanceGate,
    private readonly store: AtomicUnitGovernedActionStore,
    private readonly semantic: AtomicUnitGovernedSemanticPort,
    private readonly proposals: AtomicUnitCanonicalProposalPort
  ) {}

  async execute(input: AtomicUnitGovernedActionInput): Promise<AtomicUnitGovernedActionResult> {
    validateInput(input)
    if (input.canonicalUpdate && input.action !== 'correct' && input.action !== 'promote_scope') {
      throw new AtomicUnitGovernedActionError(
        'AU7_CANONICAL_UPDATE_NOT_ALLOWED',
        'Only correction and scope-promotion actions may prepare a canonical update proposal.',
        400
      )
    }
    const decision = await requireAtomicUnitAu7Decision({
      gate: this.gate,
      scope: input.scope,
      operation: 'governed_update',
      minimumStage: 'canary',
    })
    if (!decision.decisionId) {
      throw new AtomicUnitGovernedActionError(
        'AU7_DECISION_MISSING',
        'The governed action has no immutable decision identity.',
        403
      )
    }
    const operationId = stableOperationId('atomic-unit-governed-action-v1', {
      tenantId: input.tenantId,
      requestId: input.requestId,
    })
    const payloadHash = stableHash('atomic-unit-governed-action-payload-v1', input)
    const begun = await this.store.begin({
      operationId,
      payloadHash,
      governanceDecisionId: decision.decisionId,
      action: input,
    })
    if (begun.record.payloadHash !== payloadHash) {
      throw new AtomicUnitGovernedActionError(
        'AU7_IDEMPOTENCY_CONFLICT',
        'The request id was already used with a different governed action.',
        409
      )
    }
    if (begun.record.latestState === 'completed') return replayResult(input, begun.record)
    if (begun.record.latestState === 'proposal_pending_confirmation') {
      return pendingResult(input, begun.record, true)
    }
    if (begun.record.latestState === 'compensated') {
      throw new AtomicUnitGovernedActionError(
        'AU7_ACTION_COMPENSATED',
        'The governed action is compensated and requires a new request id.',
        409
      )
    }
    if (begun.record.latestState === 'rejected') {
      throw new AtomicUnitGovernedActionError(
        'AU7_ACTION_REJECTED',
        'The governed action was rejected and requires a new request id.',
        409
      )
    }

    let semantic: AtomicUnitGovernedSemanticResult
    let latest = begun.record
    if (latest.latestState === 'requested') {
      try {
        semantic = await this.semantic.apply(input, operationId)
      } catch (error) {
        // Serialization aborts can resume after rollback; an indexing enqueue failure can
        // resume the already-committed correction. Neither is a rejected semantic action.
        // The agreement writer owns the shared transaction and its checkpoint outcome.
        if (input.reasonMessageId || isRetryableGovernedSemanticError(error)) throw error
        await this.appendTerminalOrRequireReconciliation(
          {
            action: latest,
            expectedSequence: latest.latestSequence,
            state: 'rejected',
            result: {},
            compensation: { semantic_transaction_rolled_back: true },
            coreProposalId: null,
          },
          'semantic_rejection'
        )
        throw error
      }
      const semanticRecord = await this.store.append({
        action: latest,
        expectedSequence: latest.latestSequence,
        state: 'semantic_applied',
        result: { semantic },
        compensation: {},
        coreProposalId: null,
      })
      if (!semanticRecord) throw inProgressError()
      latest = semanticRecord
    } else {
      semantic = requireSemanticResult(latest)
    }

    let canonicalUpdateProposal: AtomicUnitGovernedActionResult['canonicalUpdateProposal'] = null
    if (input.canonicalUpdate) {
      const canonicalAction =
        input.action === 'correct' || input.action === 'promote_scope' ? input.action : null
      if (!canonicalAction) throw auditCorruptError()
      if (latest.latestState === 'proposal_created') {
        canonicalUpdateProposal = requireProposalResult(latest)
      } else {
        try {
          canonicalUpdateProposal = await this.proposals.create({
            operationId,
            tenantId: input.tenantId,
            actorUserId: input.actorUserId,
            action: canonicalAction,
            targetId: input.targetId,
            correctionText: input.correctionText,
            proposedScope: input.proposedScope,
            update: input.canonicalUpdate,
          })
        } catch {
          await this.appendTerminalOrRequireReconciliation(
            {
              action: latest,
              expectedSequence: latest.latestSequence,
              state: 'compensated',
              result: { semantic },
              compensation: {
                canonical_update_not_executed: true,
                stale_reads_remain_blocked: semantic.staleReadsBlocked,
              },
              coreProposalId: null,
            },
            'proposal_compensation'
          )
          throw new AtomicUnitGovernedActionError(
            'AU7_CANONICAL_PROPOSAL_FAILED',
            'The semantic action was secured, but its canonical update proposal was not created.',
            502
          )
        }
        const proposalRecord = await this.store.append({
          action: latest,
          expectedSequence: latest.latestSequence,
          state: 'proposal_created',
          result: { semantic, canonicalUpdateProposal },
          compensation: {},
          coreProposalId: canonicalUpdateProposal.proposalId,
        })
        if (!proposalRecord) throw inProgressError()
        latest = proposalRecord
      }

      const pending = await this.store.append({
        action: latest,
        expectedSequence: latest.latestSequence,
        state: 'proposal_pending_confirmation',
        result: { semantic, canonicalUpdateProposal },
        compensation: {},
        coreProposalId: canonicalUpdateProposal.proposalId,
      })
      if (!pending) throw inProgressError()
      return resultEnvelope(
        input,
        pending,
        semantic,
        canonicalUpdateProposal,
        'proposal_pending_confirmation',
        false
      )
    } else if (latest.latestState === 'proposal_created') {
      throw auditCorruptError()
    }

    const completed = await this.store.append({
      action: latest,
      expectedSequence: latest.latestSequence,
      state: 'completed',
      result: { semantic, canonicalUpdateProposal },
      compensation: {},
      coreProposalId: null,
    })
    if (!completed) throw inProgressError()
    return resultEnvelope(
      input,
      completed,
      semantic,
      canonicalUpdateProposal,
      semanticResultState(semantic),
      false
    )
  }

  async confirmAndExecute(
    input: AtomicUnitGovernedActionInput
  ): Promise<AtomicUnitGovernedActionResult> {
    if (!input.canonicalUpdate) {
      throw new AtomicUnitGovernedActionError(
        'AU7_CANONICAL_UPDATE_REQUIRED',
        'Confirmation requires an existing canonical update proposal.',
        400
      )
    }
    const prepared = await this.execute(input)
    if (prepared.state === 'completed') return prepared

    const operationId = stableOperationId('atomic-unit-governed-action-v1', {
      tenantId: input.tenantId,
      requestId: input.requestId,
    })
    const payloadHash = stableHash('atomic-unit-governed-action-payload-v1', input)
    const begun = await this.store.begin({
      operationId,
      payloadHash,
      governanceDecisionId: 'revalidated-by-execute',
      action: input,
    })
    const latest = begun.record
    if (
      latest.payloadHash !== payloadHash ||
      latest.latestState !== 'proposal_pending_confirmation' ||
      !latest.coreProposalId
    ) {
      throw inProgressError()
    }

    let executionEvidence: AtomicUnitCanonicalExecutionEvidence
    try {
      executionEvidence = await this.proposals.confirmAndExecute({
        operationId,
        proposalId: latest.coreProposalId,
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        update: input.canonicalUpdate,
      })
    } catch (error) {
      if (
        error instanceof AtomicUnitGovernedActionError &&
        error.code === 'AU7_RECONCILIATION_REQUIRED'
      ) {
        throw error
      }
      throw new AtomicUnitGovernedActionError(
        'AU7_CANONICAL_EXECUTION_FAILED',
        'CoreEngine did not confirm and execute the canonical update.',
        502
      )
    }
    if (
      executionEvidence.proposalId !== latest.coreProposalId ||
      executionEvidence.mutationCount < 1 ||
      !executionEvidence.actionLogId
    ) {
      throw reconciliationRequired('coreengine_execution_evidence')
    }
    const canonicalUpdateProposal = {
      proposalId: latest.coreProposalId,
      status: 'executed' as const,
      executionEvidence,
    }
    const completed = await this.appendTerminalOrRequireReconciliation(
      {
        action: latest,
        expectedSequence: latest.latestSequence,
        state: 'completed',
        result: {
          semantic: prepared.semantic,
          canonicalUpdateProposal,
          executionEvidence,
        },
        compensation: {},
        coreProposalId: latest.coreProposalId,
      },
      'completed_execution_evidence'
    )
    return resultEnvelope(
      input,
      completed,
      prepared.semantic,
      canonicalUpdateProposal,
      semanticResultState(prepared.semantic),
      false
    )
  }

  private async appendTerminalOrRequireReconciliation(
    input: Parameters<AtomicUnitGovernedActionStore['append']>[0],
    phase: string
  ): Promise<AtomicUnitGovernedActionRecord> {
    try {
      const persisted = await this.store.append(input)
      if (persisted) return persisted
    } catch {
      // The bounded reconciliation error below is the only safe terminal report.
    }
    throw reconciliationRequired(phase)
  }
}

function isRetryableGovernedSemanticError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error &&
    (error.code === '40001' || error.code === 'AU7_REPRESENTATION_ENQUEUE_RETRY_REQUIRED'))
}

function replayResult(
  input: AtomicUnitGovernedActionInput,
  record: AtomicUnitGovernedActionRecord
): AtomicUnitGovernedActionResult {
  if (record.latestState === 'compensated') {
    throw new AtomicUnitGovernedActionError(
      'AU7_ACTION_COMPENSATED',
      'The governed action is compensated and requires a new request id.',
      409
    )
  }
  if (record.latestState !== 'completed') throw inProgressError()
  const semantic = record.result['semantic']
  if (!isSemanticResult(semantic)) {
    throw new AtomicUnitGovernedActionError(
      'AU7_AUDIT_CORRUPT',
      'The governed action audit result is invalid.',
      500
    )
  }
  const proposalId = record.coreProposalId
  const proposal = proposalId ? requireExecutedProposal(record, proposalId) : null
  return resultEnvelope(input, record, semantic, proposal, semanticResultState(semantic), true)
}

function pendingResult(
  input: AtomicUnitGovernedActionInput,
  record: AtomicUnitGovernedActionRecord,
  exactRetry: boolean
): AtomicUnitGovernedActionResult {
  const semantic = requireSemanticResult(record)
  const proposal = requireProposalResult(record)
  return resultEnvelope(
    input,
    record,
    semantic,
    proposal,
    'proposal_pending_confirmation',
    exactRetry
  )
}

function requireSemanticResult(
  record: AtomicUnitGovernedActionRecord
): AtomicUnitGovernedSemanticResult {
  const semantic = record.result['semantic']
  if (!isSemanticResult(semantic)) throw auditCorruptError()
  return semantic
}

function requireProposalResult(
  record: AtomicUnitGovernedActionRecord
): NonNullable<AtomicUnitGovernedActionResult['canonicalUpdateProposal']> {
  if (!record.coreProposalId) throw auditCorruptError()
  return { proposalId: record.coreProposalId, status: 'pending_confirmation' }
}

function requireExecutedProposal(
  record: AtomicUnitGovernedActionRecord,
  proposalId: string
): NonNullable<AtomicUnitGovernedActionResult['canonicalUpdateProposal']> {
  const evidence = record.result['executionEvidence']
  const parsed = executionEvidenceSchema.safeParse(evidence)
  if (!parsed.success || parsed.data.proposalId !== proposalId) throw auditCorruptError()
  return { proposalId, status: 'executed', executionEvidence: parsed.data }
}

function resultEnvelope(
  input: AtomicUnitGovernedActionInput,
  record: AtomicUnitGovernedActionRecord,
  semantic: AtomicUnitGovernedSemanticResult,
  canonicalUpdateProposal: AtomicUnitGovernedActionResult['canonicalUpdateProposal'],
  state: AtomicUnitGovernedActionResult['state'],
  exactRetry: boolean
): AtomicUnitGovernedActionResult {
  return {
    schema: 'sara.atomic-unit-governed-action-result.v1',
    actionId: record.id,
    operationId: record.operationId,
    action: input.action,
    state,
    semantic,
    canonicalUpdateProposal,
    exactRetry,
  }
}

function validateInput(input: AtomicUnitGovernedActionInput): void {
  const agreementCorrection = (input.scope.labelKey === 'chat.confirmed_decision' ||
    (input.scope.labelKey === 'chat.source_fact' && input.decisionCorrection)) && input.reasonMessageId !== undefined
  if (input.existingReplacementUnitId !== undefined && (input.action !== 'correct' ||
    input.targetKind !== 'unit' || (input.scope.labelKey !== 'sara.chat_note' && !agreementCorrection) ||
    !z.string().uuid().safeParse(input.existingReplacementUnitId).success ||
    input.existingReplacementUnitId === input.targetId || input.canonicalUpdate !== null)) {
    throw new AtomicUnitGovernedActionError('AU7_INVALID_REQUEST',
      'An existing replacement requires a verified session-note or agreement correction.', 400)
  }
  if (input.action === 'correct' && input.scope.labelKey === 'chat.confirmed_decision' && !input.existingReplacementUnitId) {
    throw new AtomicUnitGovernedActionError('AU7_INVALID_REQUEST', 'Agreement correction requires an existing replacement.', 400)
  }
  if (input.reasonMessageId !== undefined &&
      (!agreementCorrection || !input.existingReplacementUnitId ||
        !z.string().uuid().safeParse(input.reasonMessageId).success || input.agentOrigin)) {
    throw new AtomicUnitGovernedActionError('AU7_INVALID_REQUEST',
      'An agreement correction requires a verified confirmation message and an existing replacement.', 400)
  }
  if (input.decisionCorrection && (!agreementCorrection || input.action !== 'correct' ||
      !input.decisionCorrection.reasonQuote || !input.decisionCorrection.previousQuotes.length ||
      input.decisionCorrection.requestId !== input.requestId ||
      input.decisionCorrection.expectedPolicyRevision !== input.expectedPolicyRevision ||
      stableHash('memory-decision-heads-v1', input.decisionCorrection.expectedHeadVersions) !==
        stableHash('memory-decision-heads-v1', input.expectedHeadVersions))) {
    throw new AtomicUnitGovernedActionError('AU7_INVALID_REQUEST', 'The decision correction proof does not match the governed action.', 400)
  }
  if (
    input.agentOrigin !== undefined &&
    (input.action !== 'correct' || !AtomicUnitAgentOriginSchema.safeParse(input.agentOrigin).success)
  ) {
    throw new AtomicUnitGovernedActionError(
      'AU7_INVALID_REQUEST',
      'Agent origin requires a correction, an agent label and an approval reference.',
      400
    )
  }
  if (input.tenantId !== input.scope.tenantId || !input.actorUserId || !input.targetId) {
    throw new AtomicUnitGovernedActionError(
      'AU7_TENANT_SCOPE_MISMATCH',
      'The governed action does not match its authenticated tenant scope.',
      403
    )
  }
  if (!/^[A-Z0-9_]{1,80}$/.test(input.reasonCode) || !input.requestId.trim()) {
    throw new AtomicUnitGovernedActionError(
      'AU7_INVALID_ACTION',
      'The governed action requires a request id and bounded reason code.',
      400
    )
  }
}

const semanticResultSchema = z.object({
  status: z.string().min(1),
  staleReadsBlocked: z.boolean(),
  details: z.record(z.string(), z.unknown()),
})

const executionEvidenceSchema = z.object({
  proposalId: z.string().uuid(),
  confirmationActionLogId: z.string().min(1),
  confirmationTraceId: z.string().min(1),
  actionLogId: z.string().min(1),
  traceId: z.string().min(1),
  mutationCount: z.number().int().positive(),
  commandIntent: z.string().min(1),
})

function isSemanticResult(value: unknown): value is AtomicUnitGovernedSemanticResult {
  return semanticResultSchema.safeParse(value).success
}

function semanticResultState(
  semantic: AtomicUnitGovernedSemanticResult
): Extract<AtomicUnitGovernedActionResult['state'], 'completed' | 'candidate_pending_review'> {
  return semantic.details['lifecyclePending'] === true ? 'candidate_pending_review' : 'completed'
}

function inProgressError(): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_ACTION_IN_PROGRESS',
    'The governed action has not reached an auditable terminal state.',
    409
  )
}

function auditCorruptError(): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_AUDIT_CORRUPT',
    'The governed action audit result is invalid.',
    500
  )
}

function reconciliationRequired(phase: string): AtomicUnitGovernedActionError {
  return new AtomicUnitGovernedActionError(
    'AU7_RECONCILIATION_REQUIRED',
    `The governed action requires bounded reconciliation after ${phase}.`,
    500
  )
}
