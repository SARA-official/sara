import { semanticSourceDataCode, semanticSourceInfrastructureCode } from '../semantic-memory/admission/SemanticSourceFailure'
import { PREPARED_WORK_ROLLOUT_WAITING_REASON, PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON } from './PreparedWorkBudgetHold'
import type { ContactMailExtractionCandidate, ContactMailExtractionSource } from '../atomic-units/ContactMailEnrichmentContracts'
import { emailExtractionInputHash } from './EmailAtomicUnitSemanticContinuation'
import type { PreparedEmailLaneBridgeResult } from '../prepared-metadata/PreparedEmailLaneBridgeService'
import type { AtomicUnitCandidateV1 } from '../atomic-units/AtomicUnitTypes'
import type { AtomicUnitCandidateRecord } from '../atomic-units/AtomicUnitStore'
import { AtomicUnitCandidateRecordFactoryError } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import {
  EmailContactAttributionError,
  type EmailContactAttributionInput,
  type EmailContactAttributionResult,
} from '../semantic-memory/sources/EmailContactAttributionService'
import {
  EmailAtomicUnitEvidenceMapper,
  EmailAtomicUnitEvidenceMapperError,
  type EmailAtomicUnitEvidenceBasis,
  type EmailSpeakerSegmentKind,
} from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import {
  EmailExtractionCandidateSchema,
  EmailSemanticSourceGenerationSchema,
  EmailSourceContinuationSchema,
  type EmailExtractionCandidate,
  type EmailExtractionLimitationBatch,
  type EmailSemanticSourceGeneration,
  type EmailSourceContinuation,
  type EmailThreadIndependenceGroupId,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  configuredPreparedLeaseSeconds,
  createChatMaterializationLeaseKeeper,
} from './PreparedAtomicUnitChatMaterializationPipelineService'
import {
  PREPARED_WORK_SOURCE_WAITING_REASON,
  type PreparedWorkWaitingReason,
} from './PreparedWorkBudgetHold'
import type {
  PreparedSemanticProcessingFailureClass,
  PreparedSemanticProcessingOutcome,
} from './PreparedObjectRequirementService'
import type {
  PreparedAssetReadiness,
  ResolvePreparedAssetReadinessInput,
} from './PreparedAssetReadinessService'

/*
 * All runtime collaborators are ports. This module deliberately has no database, provider, queue
 * or registry constructor.
 */

/**
 * The existing extractor port retains its maximum argument for compatibility, but semantic
 * knowledge has no candidate-count ceiling. Per-call token, lease and provider budgets remain.
 * A partial producer must still supply the existing explicit continuation contract.
 */
export const MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION = Number.POSITIVE_INFINITY
export const EMAIL_SEMANTIC_ROLLOUT_DISABLED = 'EMAIL_SEMANTIC_ROLLOUT_DISABLED' as const

/** Server-only manifest: re-read original context under current policy, never persist its text. */
export interface EmailThreadContextSnapshot {
  readonly schema: 'sara.email-thread-context-snapshot.v1'
  readonly requested: boolean
  readonly references: readonly {
    readonly messageId: string
    readonly objectRefId: string
    readonly sourceHash: string
    readonly sourceVersion: string
  }[]
  readonly unavailable: number | null
  readonly limitations: readonly string[]
}

export interface PreparedAtomicUnitEmailMaterializationClaim {
  readonly preparedJobId: string
  readonly tenantId: string
  readonly workerId: string
  readonly leaseGeneration: number
  readonly sourceGeneration: EmailSemanticSourceGeneration
  readonly continuation?: EmailSourceContinuation | null
  readonly sourceContextSnapshot?: EmailThreadContextSnapshot
}

export interface PreparedAtomicUnitEmailMaterializationLease {
  readonly tenantId: string
  readonly preparedJobId: string
  readonly workerId: string
  readonly leaseGeneration: number
}

export interface PreparedAtomicUnitEmailCurrentFence {
  readonly generation: EmailSemanticSourceGeneration
  readonly admitted: boolean
}

export interface PreparedAtomicUnitEmailClaimPort {
  loadClaimed(
    input: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailMaterializationClaim | null>
  readCurrentFence(
    input: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailCurrentFence | null>
}

export type EmailExtractionProgress =
  | {
      readonly remainingUnitCount: number
      readonly nextBatchSize: number
      readonly remainingSourceSpanCount?: never
    }
  | {
      readonly remainingUnitCount: null
      readonly nextBatchSize: number
      readonly remainingSourceSpanCount: number
    }

export interface PreparedAtomicUnitEmailOutcomeCompletionInput extends PreparedAtomicUnitEmailMaterializationLease {
  readonly outcome: PreparedSemanticProcessingOutcome
  readonly processedUnitCount?: number
  readonly continuation?: EmailExtractionProgress
  readonly failure?: {
    readonly code: string
    readonly class: PreparedSemanticProcessingFailureClass
    readonly reason?: string
    /** Zero-based position in the current extraction batch. */
    readonly candidate_index?: number
  }
  /**
   * Set when the tenant's enforced AI budget refused the call. The settlement then gives the claim
   * back without counting the attempt and parks the job until the refusing period ends (F38).
   */
  readonly budgetHold?: PreparedEmailBudgetHold
  readonly metrics: Record<string, unknown>
}

export interface PreparedEmailBudgetHold {
  /** Period end the refusing boundary reported; null lets the settlement resolve it. */
  readonly resumeAt: Date | null
  /** Why the job waits; absent = the AI budget (the first hold this type carried). */
  readonly reason?: PreparedWorkWaitingReason
  /** Provider-key hold only: the wait the provider itself named, if any. */
  readonly retryAfterMs?: number | null
}

export interface PreparedAtomicUnitEmailOutcomeCompletionPort {
  /** Atomically applies the existing requirement outcome and settles the exact claimed lease. */
  complete(input: PreparedAtomicUnitEmailOutcomeCompletionInput): Promise<
    | {
        readonly accepted: true
        readonly outcome: PreparedSemanticProcessingOutcome
      }
    | { readonly accepted: false }
  >
}

/** Complete attributed source context; never an extraction basis or basis_index. */
export interface EmailReferenceOnlySpeakerContext {
  readonly messageId: string
  readonly authorEmail: string | null
  readonly authorName: string | null
  readonly sentAt: string | null
  readonly kind: EmailSpeakerSegmentKind
  readonly confidence: 'high' | 'low'
  readonly text: string
  readonly links?: readonly {readonly url:string;readonly kind:'booking'|'linkedin'|'website'|'phone';readonly ownerEmail:string|null}[]
}

export interface PreparedEmailMaterializationSource {
  readonly expectedIndependenceGroupId: EmailThreadIndependenceGroupId
  readonly evidenceBases: readonly EmailAtomicUnitEvidenceBasis[]
  readonly context: {
    readonly sourceProvider: string | null
    /** Canonical source subject. Prompt builders apply their own stricter bound. */
    readonly subject?: string | null
    readonly participants: readonly {
      readonly sourceParticipantRef: string
      readonly addressNorm: string
      readonly canonicalContactObjectRefIds: readonly string[]
    }[]
    /** Current incoming mail, for assessment only; never proposal evidence. */
    readonly assessmentInput?: { readonly untrustedText: string }
    readonly metadata: Readonly<Record<string, unknown>>
    /** Current original sibling mails; reference-only, never extraction evidence. */
    readonly threadContext?: readonly {
      readonly senderAddressNorm: string | null
      readonly observedAt: string | null
      readonly subject: string | null
      readonly untrustedText: string
    }[]
    readonly referenceOnlySpeakerContext?: readonly EmailReferenceOnlySpeakerContext[]
    readonly threadContextSnapshot?: EmailThreadContextSnapshot
    readonly contactEnrichmentSources?: readonly ContactMailExtractionSource[]
  }
}

export type PreparedEmailLaneMaterializationResult =
  | {
      readonly state: 'ready'
      readonly lane: PreparedEmailLaneBridgeResult | null
      readonly source: PreparedEmailMaterializationSource
    }
  | {
      readonly state: 'partial'
      readonly remainingUnitCount: number
      readonly nextBatchSize: number
      readonly continuation: EmailSourceContinuation
    }
  | {
      readonly state: 'failed_retryable'
      readonly code: string
      /** The job waits without using an attempt (see `PreparedWorkWaitingReason`). */
      readonly hold?: PreparedEmailBudgetHold
    }
  | { readonly state: 'failed_terminal'; readonly code: string }
  | { readonly state: 'blocked_policy'; readonly code: string }
  | { readonly state: 'source_unavailable'; readonly code: string }
  | { readonly state: 'stale_reprocess_required'; readonly code: string }

export interface PreparedEmailLaneBridgePort {
  buildForJob(input: {
    readonly tenant_id: string
    readonly workspace_id: string
    readonly object_ref_id: string
    readonly object_type: 'email_message' | 'email_thread'
    readonly object_id: string
    readonly source_hash: string
    readonly source_kind: 'provider_synced'
    readonly sourceContextSnapshot?: EmailThreadContextSnapshot
  }): Promise<PreparedEmailLaneMaterializationResult | null>
}

export interface PreparedEmailAttachmentReadiness extends Pick<
  PreparedAssetReadiness,
  'state' | 'reason' | 'artifactRefs'
> {
  readonly source?: PreparedEmailMaterializationSource
}

export interface PreparedAssetReadinessPort {
  resolve(
    input: ResolvePreparedAssetReadinessInput & {
      readonly claimedSource?: {
        readonly objectId: string
        readonly objectRefId: string
        readonly sourceHash: string
        readonly sourceVersion: string
      }
    }
  ): Promise<PreparedEmailAttachmentReadiness>
}

export type EmailAtomicUnitExtractionResult =
  | {
      readonly status: 'completed'
      readonly candidates: readonly EmailExtractionCandidate[]
      readonly assessment?: import('./EmailAtomicUnitSemanticEnvelope').EmailMessageAssessmentResult
      readonly payment?: import('./EmailAtomicUnitSemanticEnvelope').EmailPaymentExtraction
      readonly contactCandidates?: readonly ContactMailExtractionCandidate[]
      readonly contactSkippedCodes?: readonly string[]
      /** Untrusted source text for tenant-scoped job details only, never atomic knowledge or logs. */
      readonly unsupportedStatements?: readonly string[]
      /** Content-safe explanation for a successful zero-candidate extraction. */
      readonly abstentionCode?: string
    }
  | ({
      readonly status: 'partial'
      readonly candidates: readonly EmailExtractionCandidate[]
      readonly assessment?: import('./EmailAtomicUnitSemanticEnvelope').EmailMessageAssessmentResult
      readonly payment?: import('./EmailAtomicUnitSemanticEnvelope').EmailPaymentExtraction
      readonly contactCandidates?: readonly ContactMailExtractionCandidate[]
      readonly contactSkippedCodes?: readonly string[]
      /** Untrusted source text for tenant-scoped job details only, never atomic knowledge or logs. */
      readonly unsupportedStatements?: readonly string[]
      readonly continuation: EmailSourceContinuation
    } & EmailExtractionProgress)
  | { readonly status: 'blocked_policy'; readonly reason: string }
  | { readonly status: 'stale_reprocess_required'; readonly reason: string }
  | {
      readonly status: 'failed_retryable' | 'failed_terminal'
      readonly assessment?: import('./EmailAtomicUnitSemanticEnvelope').EmailMessageAssessmentResult
      readonly code: string
      readonly failureClass: PreparedSemanticProcessingFailureClass
      /** Only with `failed_retryable`: the budget refused; not an attempt (F38). */
      readonly budgetHold?: PreparedEmailBudgetHold
    }

export interface EmailAtomicUnitExtractorPort {
  preflight(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly maxCandidates: typeof MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION
  }): Promise<
    | { readonly available: true }
    | {
        readonly available: false
        readonly code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE'
        readonly rolloutPending?: boolean
      }
  >
  extract(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly preparedSource: PreparedEmailMaterializationSource
    readonly lane: PreparedEmailLaneBridgeResult | null
    readonly attachmentReadiness: PreparedEmailAttachmentReadiness | null
    readonly continuation: EmailSourceContinuation | null
    readonly maxCandidates: typeof MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION
  }): Promise<EmailAtomicUnitExtractionResult>
}

export interface CanonicalEmailContactAttributionPort {
  attribute(input: EmailContactAttributionInput): Promise<EmailContactAttributionResult>
}

export interface EmailAtomicUnitCandidateValidatorPort {
  validate(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly envelope: EmailExtractionCandidate
    readonly preparedSource: PreparedEmailMaterializationSource
    readonly candidate: AtomicUnitCandidateV1
  }): Promise<
    | { readonly ok: true; readonly candidate: AtomicUnitCandidateV1 }
    | { readonly ok: false; readonly reason: string }
  >
}

export interface EmailAtomicUnitCandidateRecordPort {
  create(input: {
    readonly claim: PreparedAtomicUnitEmailMaterializationClaim
    readonly envelope: EmailExtractionCandidate
    readonly candidate: AtomicUnitCandidateV1
  }): Promise<AtomicUnitCandidateRecord>
}

export interface EmailAtomicUnitCandidateStorePort {
  intakeCandidate(record: AtomicUnitCandidateRecord): Promise<AtomicUnitCandidateRecord>
}

export type EmailReplacementExitCode =
  | 'no_target'
  | 'target_not_offered'
  | 'head_not_active'
  | 'target_read_empty'
  | 'target_label_ineligible'
  | 'target_grouped'
  | 'foreign_source'
  | 'attachment_source'
  | 'different_thread'
  | 'mail_date_not_newer'
  | 'target_incompatible'

type EmailReplacementOutcome = 'superseded' | 'merged' | 'new' | 'contested' | EmailReplacementExitCode

interface EmailReplacementMetric {
  readonly relation: NonNullable<EmailExtractionCandidate['relation']>
  readonly offered_count: number
  readonly outcome: EmailReplacementOutcome
}

export interface EmailAtomicUnitReconcilerPort {
  reconcile(candidateId: string): Promise<{
    readonly status: 'materialized' | 'rejected'
    readonly unitId?: string
    readonly operationId?: string
    readonly reason?: string
    readonly replacementOutcome?: EmailReplacementOutcome
  }>
}

export interface PreparedAtomicUnitEmailMaterializationExecutionResult {
  readonly enrichedContactIds?: readonly string[]
  readonly preparedJobId: string
  readonly lane: 'prepared.atomic_unit'
  readonly outcome: PreparedSemanticProcessingOutcome
  readonly completed: boolean
  readonly processedUnitCount: number
  readonly continuation: EmailSourceContinuation | null
}

export interface EmailAtomicUnitLeaseExtensionPort {
  extendLease(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    leaseSeconds: number
  }): Promise<Date | null>
}

interface EmailMaterializationSettlement {
  readonly replacementOutcomes?: readonly EmailReplacementMetric[]
  readonly unsupportedStatementBatches?: readonly EmailExtractionLimitationBatch[]
  readonly enrichedContactIds?: readonly string[]
  readonly contactSkippedCodes?: readonly string[]
  readonly sourceContextMetadata?: Readonly<Record<string, unknown>>
  outcome: PreparedSemanticProcessingOutcome
  processedUnitCount: number
  continuation?: EmailExtractionProgress
  continuationToken?: EmailSourceContinuation
  failure?: PreparedAtomicUnitEmailOutcomeCompletionInput['failure']
  budgetHold?: PreparedEmailBudgetHold
  unitIds?: readonly string[]
  operationIds?: readonly string[]
  error?: unknown
  abstentionCode?: string
}

class EmailMaterializationRollbackError extends Error {
  constructor(readonly settlement: EmailMaterializationSettlement) {
    super('EMAIL_MATERIALIZATION_TRANSACTION_ROLLBACK')
  }
}

export interface PreparedAtomicUnitEmailMaterializationDependencies {
  /** Production commits all candidate effects and their checkpoint in the same transaction. */
  readonly materializationTransaction?: (
    run: (
      dependencies: PreparedAtomicUnitEmailMaterializationDependencies
    ) => Promise<PreparedAtomicUnitEmailMaterializationExecutionResult>,
    scope: PreparedAtomicUnitEmailMaterializationLease
  ) => Promise<PreparedAtomicUnitEmailMaterializationExecutionResult>
  readonly atomicMaterialization?: boolean
  readonly claims: PreparedAtomicUnitEmailClaimPort
  readonly laneBridge: PreparedEmailLaneBridgePort
  readonly assetReadiness: PreparedAssetReadinessPort
  readonly extractor: EmailAtomicUnitExtractorPort
  readonly contactAttribution: CanonicalEmailContactAttributionPort
  readonly emailAssessment?: {
    saveAndNotify(input: {
      claim: PreparedAtomicUnitEmailMaterializationClaim
      assessment: import('./EmailAtomicUnitSemanticEnvelope').EmailMessageAssessmentResult
      payment?: import('./EmailAtomicUnitSemanticEnvelope').EmailPaymentExtraction
    }): Promise<unknown>
  }
  readonly contactEnrichment?: {
    applyForNewMail(input: {
      claim: PreparedAtomicUnitEmailMaterializationClaim
      preparedSource: PreparedEmailMaterializationSource
      candidates: readonly ContactMailExtractionCandidate[]
    }): Promise<readonly string[]>
  }
  readonly resolveCompanySubject?: (
    tenantId: string,
    sourceName: string
  ) => Promise<{ readonly companyId: string } | null>
  readonly protectUnsupportedStatements?: (
    claim: PreparedAtomicUnitEmailMaterializationClaim, statements: readonly string[]
  ) => EmailExtractionLimitationBatch
  readonly evidenceMapper?: EmailAtomicUnitEvidenceMapper
  readonly candidateValidator: EmailAtomicUnitCandidateValidatorPort
  readonly candidateRecords: EmailAtomicUnitCandidateRecordPort
  readonly candidateStore: EmailAtomicUnitCandidateStorePort
  readonly reconciler: EmailAtomicUnitReconcilerPort
  /** Shares the materialization transaction; a link failure rolls the unit back. */
  readonly objectLinks: {
    linkForUnit(input: {
      claim: PreparedAtomicUnitEmailMaterializationClaim
      candidate: AtomicUnitCandidateV1
      unitId: string
      operationId: string | null
    }): Promise<{ inserted: number; existing: number }>
  }
  readonly completion: PreparedAtomicUnitEmailOutcomeCompletionPort
  /**
   * Optional so existing narrow test doubles keep compiling; production wires
   * PreparedWorkLedgerService. Without it the lease keeper is a no-op and the run relies on the
   * static lease alone - the pre-keeper behaviour.
   */
  readonly leaseExtension?: EmailAtomicUnitLeaseExtensionPort
}

export class PreparedAtomicUnitEmailMaterializationPipelineService {
  private readonly evidenceMapper: EmailAtomicUnitEvidenceMapper

  constructor(private readonly dependencies: PreparedAtomicUnitEmailMaterializationDependencies) {
    this.evidenceMapper = dependencies.evidenceMapper ?? new EmailAtomicUnitEvidenceMapper()
  }

  async executeClaimed(
    lease: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailMaterializationExecutionResult> {
    // The calibrated v2 extraction call may legitimately run for up to 420s
    // while the claim lease is far shorter, so the lease is renewed for the whole run exactly
    // like the chat materializer's: immediately, then on an interval below the lease window,
    // with renewal failures downgraded to warnings - the ledger fences still decide.
    const leaseKeeper = createChatMaterializationLeaseKeeper({
      ledger: this.dependencies.leaseExtension ?? {},
      job: {
        tenantId: lease.tenantId,
        preparedJobId: lease.preparedJobId,
        workerId: lease.workerId,
        leaseGeneration: lease.leaseGeneration,
      },
      leaseSeconds: configuredPreparedLeaseSeconds(),
      label: 'email Atomic Unit job',
    })
    try {
      await leaseKeeper.renewed
      let claim: PreparedAtomicUnitEmailMaterializationClaim | null
      try {
        claim = await this.dependencies.claims.loadClaimed(lease)
      } catch (error) {
        // Settle source-load/parsing failures while the lease keeper is still active, instead of
        // exhausting three leases and hiding the source error as PREPARED_WORK_LEASE_EXPIRED.
        if (semanticSourceDataCode(error) === 'EMAIL_SOURCE_GENERATION_CHANGED') return await this.finishFence(lease, 'stale_reprocess_required')
        if (semanticSourceInfrastructureCode(error)) throw error
        const sourceCode = semanticSourceDataCode(error)
        if (sourceCode) return await this.finish(lease, {
          outcome: 'processed_zero_units', processedUnitCount: 0, abstentionCode: sourceCode,
        })
        const invalid = error instanceof Error && error.name === 'ZodError'
        return await this.finishFailure(lease, invalid ? 'failed_terminal' : 'failed_retryable',
          invalid ? 'EMAIL_PREPARED_SOURCE_INVALID' : 'EMAIL_PREPARED_SOURCE_LOAD_FAILED',
          invalid ? 'validation' : 'execution', 0, error)
      }
      if (!claim || !claimMatchesLease(claim, lease)) {
        throw new Error('PREPARED_ATOMIC_UNIT_EMAIL_CLAIM_MISSING')
      }
      const parsedGeneration = EmailSemanticSourceGenerationSchema.safeParse(claim.sourceGeneration)
      if (!parsedGeneration.success || parsedGeneration.data.processingOutcome !== 'processing') {
        throw new Error('PREPARED_ATOMIC_UNIT_EMAIL_CLAIM_INVALID')
      }

      const initial = await this.currentDisposition(lease, claim)
      if (initial !== 'current') return await this.finishFence(lease, initial)

      const extractor = await this.dependencies.extractor.preflight({
        claim,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      if (!extractor.available) {
        if (extractor.rolloutPending) return await this.finishFailure(lease, 'failed_retryable',
          PREPARED_WORK_ROLLOUT_WAITING_REASON, 'execution', 0, undefined,
          { resumeAt: null, reason: PREPARED_WORK_ROLLOUT_WAITING_REASON })
        return await this.finishFailure(lease, 'failed_terminal', extractor.code, 'execution', 0)
      }

      const prepared = await this.prepareSource(claim)
      if (prepared.state === 'abstained') return await this.finish(lease, {
        outcome: 'processed_zero_units', processedUnitCount: 0, abstentionCode: prepared.abstentionCode,
      })
      if (prepared.state !== 'ready') return await this.finishPreparation(lease, prepared)
      // Bind the first verified context before spending, then reuse it for settlement re-reads.
      if (prepared.source.context.threadContextSnapshot) {
        claim = { ...claim, sourceContextSnapshot: prepared.source.context.threadContextSnapshot }
      }

      const beforeExtraction = await this.currentDisposition(lease, claim)
      if (beforeExtraction !== 'current') return await this.finishFence(lease, beforeExtraction)

      const extraction = await this.dependencies.extractor.extract({
        claim,
        preparedSource: prepared.source,
        lane: prepared.lane,
        attachmentReadiness: prepared.attachmentReadiness,
        continuation: claim.continuation ?? null,
        maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
      })
      if (extraction.status !== 'completed' && extraction.status !== 'partial') {
        if (extraction.status === 'failed_terminal' && claim.sourceGeneration.sourceFamily === 'email_message' &&
            extraction.assessment && this.dependencies.emailAssessment) {
          const beforeAssessmentWrite = await this.currentDisposition(lease, claim)
          if (beforeAssessmentWrite !== 'current') return this.finishFence(lease, beforeAssessmentWrite)
          await this.dependencies.emailAssessment.saveAndNotify({ claim, assessment: extraction.assessment })
        }
        return await this.finishExtractorOutcome(lease, extraction)
      }

      const afterExtraction = await this.currentDisposition(lease, claim)
      if (afterExtraction !== 'current') return await this.finishFence(lease, afterExtraction)

      // The full source/evidence package is expensive to build. Refresh it before the
      // write snapshot; currentDisposition and the governed validator recheck its exact
      // generation, policy and evidence inside the fenced commit.
      const current = await this.prepareSource(claim)
      if (current.state === 'abstained') return await this.finish(lease, {
        outcome: 'processed_zero_units', processedUnitCount: 0, abstentionCode: current.abstentionCode,
      })
      if (current.state !== 'ready') return await this.finishPreparation(lease, current)
      if (emailExtractionInputHash(claim, current.source) !== emailExtractionInputHash(claim, prepared.source)) {
        return await this.finishFence(lease, 'stale_reprocess_required')
      }
      if (claim.sourceGeneration.sourceFamily === 'email_message' && extraction.assessment && this.dependencies.emailAssessment) {
        const beforeAssessmentWrite = await this.currentDisposition(lease, claim)
        if (beforeAssessmentWrite !== 'current') return this.finishFence(lease, beforeAssessmentWrite)
        await this.dependencies.emailAssessment.saveAndNotify({ claim, assessment: extraction.assessment,
          ...(extraction.payment ? { payment: extraction.payment } : {}) })
      }

      validateExtractionResult(extraction, claim.sourceGeneration)
      const materializationClaim = claim
      const materialize = (dependencies: PreparedAtomicUnitEmailMaterializationDependencies) =>
        new PreparedAtomicUnitEmailMaterializationPipelineService(
          dependencies
        ).materializeExtraction(lease, materializationClaim, current.source, extraction)
      return await (this.dependencies.materializationTransaction
        ? this.dependencies.materializationTransaction(materialize, lease)
        : materialize(this.dependencies))
    } catch (error) {
      if (error instanceof EmailMaterializationRollbackError) {
        return await this.finish(lease, {
          ...error.settlement,
          processedUnitCount: 0,
          unitIds: [],
          operationIds: [],
        })
      }

      return await this.finishFailure(
        lease,
        isTerminalMaterializationError(error) ? 'failed_terminal' : 'failed_retryable',
        isTerminalMaterializationError(error)
          ? 'EMAIL_MATERIALIZATION_VALIDATION_FAILED'
          : 'EMAIL_MATERIALIZATION_EXECUTION_FAILED',
        isTerminalMaterializationError(error) ? 'validation' : 'execution',
        0,
        error
      )
    } finally {
      leaseKeeper.stop()
    }
  }

  private async materializeExtraction(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    claim: PreparedAtomicUnitEmailMaterializationClaim,
    source: PreparedEmailMaterializationSource,
    extraction: Extract<EmailAtomicUnitExtractionResult, { status: 'completed' | 'partial' }>
  ): Promise<PreparedAtomicUnitEmailMaterializationExecutionResult> {
    // Recheck the exact generation/policy in the short write snapshot. The governed
    // validator/record factory still re-read current evidence before candidate persistence.
    const disposition = await this.currentDisposition(lease, claim)
    if (disposition !== 'current') return this.finishFence(lease, disposition)
    const unsupportedStatementBatches = [...(claim.continuation?.extraction?.unsupportedStatementBatches ?? [])]
    if (extraction.unsupportedStatements?.length) {
      if (!this.dependencies.protectUnsupportedStatements) throw new Error('EMAIL_EXTRACTION_LIMITATIONS_PROTECTION_UNAVAILABLE')
      unsupportedStatementBatches.push(this.dependencies.protectUnsupportedStatements(claim, extraction.unsupportedStatements))
    }
    let processedUnitCount = 0
    const unitIds: string[] = []
    const operationIds: string[] = []
    const replacementOutcomes: EmailReplacementMetric[] = []
    for (const [candidateIndex, rawEnvelope] of extraction.candidates.entries()) {
      const parsedEnvelope = parseExtractionEnvelope(rawEnvelope)
      if (!sameGenerationFence(parsedEnvelope.sourceGeneration, claim.sourceGeneration)) {
        throw new Error('EMAIL_EXTRACTION_GENERATION_MISMATCH')
      }
      const envelope = await this.attributeContact(parsedEnvelope, source)
      const mapped = this.evidenceMapper.map({
        envelope,
        bases: source.evidenceBases,
        expectedIndependenceGroupId: source.expectedIndependenceGroupId,
      })
      const validation = await this.dependencies.candidateValidator.validate({
        claim,
        envelope: mapped,
        preparedSource: source,
        candidate: mapped.candidate,
      })
      if (!validation.ok) {
        return this.finishFailure(
          lease,
          'failed_terminal',
          'EMAIL_CANDIDATE_VALIDATION_REJECTED',
          'validation',
          processedUnitCount,
          undefined,
          undefined,
          { reason: validation.reason, index: candidateIndex }
        )
      }
      const beforeStore = await this.currentDisposition(lease, claim)
      if (beforeStore !== 'current') return this.finishFence(lease, beforeStore)
      const record = await this.dependencies.candidateRecords.create({
        claim,
        envelope: mapped,
        candidate: validation.candidate,
      })
      const intaken = await this.dependencies.candidateStore.intakeCandidate(record)

      const beforeReconcile = await this.currentDisposition(lease, claim)
      if (beforeReconcile !== 'current') return this.finishFence(lease, beforeReconcile)
      const reconciliation = await this.dependencies.reconciler.reconcile(intaken.id)
      if (reconciliation.status !== 'materialized') {
        if (reconciliation.reason === EMAIL_SEMANTIC_ROLLOUT_DISABLED) {
          return this.finishFence(lease, 'blocked_policy')
        }
        if (reconciliation.reason === 'FINGERPRINT_COLLISION') {
          // Historical units remain authoritative; unequal meaning is not proof that this fact
          // has already been represented. Disclose the gap and roll back this transaction.
          return this.finishFailure(
            lease,
            'failed_terminal',
            'EMAIL_EXTRACTION_FACT_UNREPRESENTED',
            'validation',
            processedUnitCount
          )
        }
        return this.finishFailure(
          lease,
          'failed_terminal',
          'EMAIL_CANDIDATE_RECONCILIATION_REJECTED',
          'validation',
          processedUnitCount
        )
      }
      if (reconciliation.replacementOutcome) {
        replacementOutcomes.push({
          relation: mapped.replacement_diagnostic?.relation ?? mapped.relation ?? 'new',
          offered_count: mapped.candidates_offered ?? mapped.offered_unit_ids?.length ?? 0,
          outcome: reconciliation.replacementOutcome,
        })
      }
      processedUnitCount += 1
      if (reconciliation.unitId) {
        unitIds.push(reconciliation.unitId)
        await this.dependencies.objectLinks.linkForUnit({
          claim,
          candidate: validation.candidate,
          unitId: reconciliation.unitId,
          operationId: reconciliation.operationId ?? null,
        })
      }
      if (reconciliation.operationId) operationIds.push(reconciliation.operationId)
    }

    let enrichedContactIds: readonly string[] = []
    if (extraction.contactCandidates?.length && this.dependencies.contactEnrichment) {
      const beforeContactWrite = await this.currentDisposition(lease, claim)
      if (beforeContactWrite !== 'current') return this.finishFence(lease, beforeContactWrite)
      enrichedContactIds = await this.dependencies.contactEnrichment.applyForNewMail({
        claim, preparedSource: source, candidates: extraction.contactCandidates,
      })
    }

    if (extraction.status === 'partial') {
      return this.finish(lease, {
        outcome: 'partial',
        replacementOutcomes,
        enrichedContactIds,
        contactSkippedCodes: extraction.contactSkippedCodes,
        unsupportedStatementBatches,
        sourceContextMetadata: source.context.metadata,
        processedUnitCount,
        continuation:
          extraction.remainingUnitCount === null
            ? {
                remainingUnitCount: null,
                remainingSourceSpanCount: extraction.remainingSourceSpanCount,
                nextBatchSize: extraction.nextBatchSize,
              }
            : {
                remainingUnitCount: extraction.remainingUnitCount,
                nextBatchSize: extraction.nextBatchSize,
              },
        continuationToken: extraction.continuation.extraction
          ? {
              ...extraction.continuation,
              extraction: {
                ...extraction.continuation.extraction,
                ...(unsupportedStatementBatches.length ? { unsupportedStatementBatches } : {}),
                processedUnitCount:
                  (claim.continuation?.extraction?.processedUnitCount ?? 0) + processedUnitCount,
              },
            }
          : extraction.continuation,
        unitIds,
        operationIds,
      })
    }
    processedUnitCount += claim.continuation?.extraction?.processedUnitCount ?? 0
    return this.finish(lease, {
      outcome: processedUnitCount === 0 ? 'processed_zero_units' : 'processed_with_units',
      replacementOutcomes,
      enrichedContactIds,
      contactSkippedCodes: extraction.contactSkippedCodes,
      unsupportedStatementBatches,
      sourceContextMetadata: source.context.metadata,
      processedUnitCount,
      unitIds,
      operationIds,
      ...(processedUnitCount === 0 && extraction.status === 'completed' && extraction.abstentionCode
        ? { abstentionCode: extraction.abstentionCode }
        : {}),
    })
  }

  private async prepareSource(claim: PreparedAtomicUnitEmailMaterializationClaim): Promise<
    | {
        state: 'ready'
        source: PreparedEmailMaterializationSource
        lane: PreparedEmailLaneBridgeResult | null
        attachmentReadiness: PreparedEmailAttachmentReadiness | null
      }
    | { state: 'abstained'; abstentionCode: 'EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE' }
    | Exclude<PreparedEmailLaneMaterializationResult, { state: 'ready' }>
  > {
    const generation = claim.sourceGeneration
    if (generation.sourceFamily !== 'email_attachment') {
      const prepared = await this.dependencies.laneBridge.buildForJob({
        tenant_id: generation.tenantId,
        workspace_id: generation.workspaceKey,
        object_ref_id: generation.objectRefId,
        object_type: generation.sourceFamily,
        object_id: generation.sourceObjectId,
        source_hash: generation.sourceHash,
        source_kind: 'provider_synced',
        ...(claim.sourceContextSnapshot ? { sourceContextSnapshot: claim.sourceContextSnapshot } : {}),
      })
      // No source is not a verdict on the job: the clean-body segments are written by the
      // deterministic object enrichment, which may simply not have run yet (finding F50 -- the job
      // is created the moment the mail is admitted). The job waits without using an attempt; the
      // settlement turns a job that has waited a day into the terminal
      // `EMAIL_PREPARED_SOURCE_UNAVAILABLE` this line used to return at once.
      if (!prepared) {
        return {
          state: 'failed_retryable',
          code: PREPARED_WORK_SOURCE_WAITING_REASON,
          hold: { resumeAt: null, reason: PREPARED_WORK_SOURCE_WAITING_REASON },
        }
      }
      return prepared.state === 'ready'
        ? {
            state: 'ready',
            source: prepared.source,
            lane: prepared.lane,
            attachmentReadiness: null,
          }
        : prepared
    }

    const readiness = await this.dependencies.assetReadiness.resolve({
      tenantId: generation.tenantId,
      assetVersionId: generation.assetVersionObjectId,
      requirement: 'segments',
      claimedSource: {
        objectId: generation.sourceObjectId,
        objectRefId: generation.objectRefId,
        sourceHash: generation.sourceHash,
        sourceVersion: generation.sourceVersion,
      },
    })
    if (readiness.state === 'ready_reusable' && readiness.source) {
      return {
        state: 'ready',
        source: readiness.source,
        lane: null,
        attachmentReadiness: readiness,
      }
    }
    // The visual extractor has no statement for a current file without an inspected
    // signed/stamped page. This is an explicit zero result, never a broken preparation.
    if (readiness.state === 'blocked_unsupported' &&
        readiness.reason === 'EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE') {
      return { state: 'abstained', abstentionCode: 'EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE' }
    }
    if (readiness.state === 'missing' || readiness.state === 'in_progress') {
      return {
        state: 'partial',
        remainingUnitCount: 1,
        nextBatchSize: 1,
        continuation: continuationFor(generation),
      }
    }
    if (readiness.state === 'failed_retryable') {
      return { state: 'failed_retryable', code: 'EMAIL_ATTACHMENT_PREPARATION_RETRYABLE' }
    }
    if (readiness.state === 'stale') {
      return {
        state: 'stale_reprocess_required',
        code: 'EMAIL_ATTACHMENT_PREPARATION_STALE',
      }
    }
    return { state: 'source_unavailable', code: readiness.reason || 'EMAIL_ATTACHMENT_PREPARATION_UNAVAILABLE' }
  }

  private async attributeContact(
    rawEnvelope: EmailExtractionCandidate,
    preparedSource: PreparedEmailMaterializationSource
  ): Promise<EmailExtractionCandidate> {
    const parsed = parseExtractionEnvelope(rawEnvelope)
    const company = parsed.companySubjectResolution
    if (company) {
      // Never accept a producer-supplied ID: resolve the authored literal inside the same
      // serializable snapshot as current source preparation, candidate intake and reconciliation.
      const literalInEvidence = parsed.evidence.some((evidence) =>
        preparedSource.evidenceBases.some(
          (basis) =>
            basis.authorship.kind === 'authored' &&
            'messageRef' in basis.evidence &&
            'messageRef' in evidence &&
            basis.promptText?.includes(company.sourceName) &&
            basis.evidence.kind === evidence.kind &&
            basis.evidence.messageRef.object_id === evidence.messageRef.object_id &&
            basis.evidence.sourceHash === evidence.sourceHash
        )
      )
      const resolved = literalInEvidence
        ? await this.dependencies.resolveCompanySubject?.(
            parsed.sourceGeneration.tenantId,
            company.sourceName
          )
        : null
      return parseExtractionEnvelope({
        ...parsed,
        candidate: {
          ...parsed.candidate,
          meaning: {
            ...parsed.candidate.meaning,
            subject: resolved
              ? {
                  tenant_id: parsed.candidate.tenant_id,
                  object_type: 'company',
                  object_id: resolved.companyId,
                }
              : {
                  tenant_id: parsed.candidate.tenant_id,
                  object_type: 'email_thread',
                  object_id:
                    parsed.sourceGeneration.sourceFamily === 'email_message'
                      ? parsed.sourceGeneration.threadObjectId
                      : parsed.sourceGeneration.sourceObjectId,
                },
          },
          limitations: [
            ...parsed.candidate.limitations,
            ...(resolved ? [] : [{
              code: 'identity_ambiguous' as const,
              detail: 'Die Firma konnte nicht eindeutig zugeordnet werden.',
            }]),
          ],
        },
        subjectResolution: null,
        companySubjectResolution: {
          sourceName: company.sourceName,
          companyId: resolved?.companyId ?? null,
        },
      })
    }
    const requested = parsed.subjectResolution
    if (!requested) return parsed
    const sourceParticipantRef =
      requested.kind === 'unresolved'
        ? requested.sourceParticipantRef
        : (parsed.authorship.attributedParticipantRef ?? parsed.authorship.sourceActorRef)
    const requestedResolution =
      requested.kind === 'deterministic' || requested.kind === 'confirmed'
        ? { kind: requested.kind, contactId: requested.contactId }
        : requested.kind === 'plausible' || requested.kind === 'ambiguous'
          ? { kind: requested.kind, candidateContactIds: requested.candidateContactIds }
          : { kind: 'unresolved' as const }
    const participant = preparedSource.context.participants.find(
      (candidate) => candidate.sourceParticipantRef === sourceParticipantRef
    )
    const attributed = await this.dependencies.contactAttribution.attribute({
      tenantId: parsed.sourceGeneration.tenantId,
      sourceParticipantRef,
      sourceProvider: preparedSource.context.sourceProvider,
      // The address is a structured resolver signal only. It is never sent as a provider Contact
      // identifier, because an email address is not provider-owned Contact identity.
      sourceExternalId: null,
      structuredSignals: participant
        ? [{ key: 'contact.primary_email', value: participant.addressNorm }]
        : undefined,
      contextualCandidateRefs: participant
        ? [...participant.canonicalContactObjectRefIds]
        : undefined,
      requestedResolution,
    })
    if (
      parsed.candidate.meaning.subject.object_type === 'contact' &&
      !attributed.currentContactFactEligible
    ) {
      throw new Error('EMAIL_CONTACT_ATTRIBUTION_NOT_CURRENT_FACT_ELIGIBLE')
    }
    if (parsed.candidate.meaning.subject.object_type === 'email_thread') {
      // Keep the conversation as subject. The compiler's person_subject qualifier carries
      // the exact canonical about-contact for the existing contact/wiki read path. A resolved
      // Contact identity cannot replace a thread's resolution metadata: the strict envelope
      // correctly requires deterministic Contact metadata to match a Contact subject.
      return parsed
    }
    return parseExtractionEnvelope({
      ...parsed,
      subjectResolution: attributed.subjectResolution,
    })
  }

  private async currentDisposition(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    claim: PreparedAtomicUnitEmailMaterializationClaim
  ): Promise<'current' | 'blocked_policy' | 'stale_reprocess_required'> {
    const current = await this.dependencies.claims.readCurrentFence(lease)
    if (!current || !sameGenerationFence(current.generation, claim.sourceGeneration)) {
      return 'stale_reprocess_required'
    }
    if (!current.admitted || current.generation.deleted || current.generation.noAiUsage) {
      return 'blocked_policy'
    }
    return 'current'
  }

  private finishFence(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    outcome: 'blocked_policy' | 'stale_reprocess_required'
  ) {
    return this.finish(lease, { outcome, processedUnitCount: 0 })
  }

  private finishPreparation(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    prepared: Exclude<PreparedEmailLaneMaterializationResult, { state: 'ready' }>
  ) {
    if (prepared.state === 'partial') {
      return this.finish(lease, {
        outcome: 'partial',
        processedUnitCount: 0,
        continuation: {
          remainingUnitCount: prepared.remainingUnitCount,
          nextBatchSize: prepared.nextBatchSize,
        },
        continuationToken: prepared.continuation,
      })
    }
    if (prepared.state === 'source_unavailable') return this.finish(lease, {
      outcome: 'processed_zero_units', processedUnitCount: 0, abstentionCode: prepared.code,
    })
    if (prepared.state === 'blocked_policy' || prepared.state === 'stale_reprocess_required') {
      return this.finishFence(lease, prepared.state)
    }
    return this.finishFailure(
      lease,
      prepared.state,
      prepared.code,
      prepared.state === 'failed_retryable' ? 'execution' : 'validation',
      0,
      undefined,
      prepared.state === 'failed_retryable' ? prepared.hold : undefined
    )
  }

  private finishExtractorOutcome(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    extraction: Exclude<EmailAtomicUnitExtractionResult, { status: 'completed' | 'partial' }>
  ) {
    if (
      extraction.status === 'blocked_policy' ||
      extraction.status === 'stale_reprocess_required'
    ) {
      return this.finish(lease, { outcome: extraction.status, processedUnitCount: 0 })
    }
    return this.finishFailure(
      lease,
      extraction.status,
      extraction.code,
      extraction.failureClass,
      0,
      undefined,
      extraction.status === 'failed_retryable' ? extraction.budgetHold : undefined
    )
  }

  private finishFailure(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    outcome: 'failed_retryable' | 'failed_terminal',
    code: string,
    failureClass: PreparedSemanticProcessingFailureClass,
    processedUnitCount: number,
    error?: unknown,
    budgetHold?: PreparedEmailBudgetHold,
    candidateRejection?: { reason: string; index: number }
  ) {
    if (semanticSourceInfrastructureCode(error)) {
      outcome = 'failed_retryable'
      budgetHold = { reason: PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON, resumeAt: null }
    }
    return this.finish(lease, {
      outcome,
      processedUnitCount,
      failure: {
        code: contentSafeCode(code),
        class: failureClass,
        ...(candidateRejection ? { candidate_index: candidateRejection.index } : {}),
        ...(candidateRejection && /^[A-Z0-9_:.-]{1,160}$/.test(candidateRejection.reason)
          ? { reason: candidateRejection.reason }
          : {}),
      },
      error,
      ...(budgetHold ? { budgetHold } : {}),
    })
  }

  private async finish(
    lease: PreparedAtomicUnitEmailMaterializationLease,
    input: EmailMaterializationSettlement
  ): Promise<PreparedAtomicUnitEmailMaterializationExecutionResult> {
    if (
      this.dependencies.atomicMaterialization &&
      !['partial', 'processed_zero_units', 'processed_with_units'].includes(input.outcome)
    ) {
      throw new EmailMaterializationRollbackError(input)
    }
    const metrics: Record<string, unknown> = {
      schema: 'sara.prepared-atomic-unit-email-materialization.v1',
      processing_outcome: input.outcome,
      ...(input.sourceContextMetadata ? { source_context: input.sourceContextMetadata } : {}),
      processed_unit_count: input.processedUnitCount,
      result_ids_scope: 'current_partition',
      unit_ids: input.unitIds ?? [],
      operation_ids: input.operationIds ?? [],
      ...(input.replacementOutcomes ? { replacement_outcomes: input.replacementOutcomes } : {}),
      ...(input.enrichedContactIds?.length ? {contact_enriched_contact_ids: input.enrichedContactIds} : {}),
      ...(input.contactSkippedCodes?.length ? {contact_enrichment_skip_codes: input.contactSkippedCodes} : {}),
      continuation: input.continuationToken ?? null,
      ...(input.continuation ? { extraction_progress: input.continuation } : {}),
      ...(input.failure ? { failure: input.failure } : {}),
      ...(input.error ? { error_code: contentSafeCode(errorCode(input.error)) } : {}),
      ...(input.unsupportedStatementBatches?.length ? {
        unsupported_statement_count: input.unsupportedStatementBatches.reduce((sum, batch) => sum + batch.count, 0),
        unsupported_statement_batches: input.unsupportedStatementBatches,
        extraction_complete: false,
      } : {}),
      ...(input.abstentionCode ? { abstention_code: contentSafeCode(input.abstentionCode) } : {}),
    }
    const completion: PreparedAtomicUnitEmailOutcomeCompletionInput = {
      ...lease,
      outcome: input.outcome,
      metrics,
      ...(input.outcome === 'processed_zero_units' ||
      input.outcome === 'processed_with_units' ||
      input.outcome === 'partial'
        ? { processedUnitCount: input.processedUnitCount }
        : {}),
      ...(input.continuation ? { continuation: input.continuation } : {}),
      ...(input.failure ? { failure: input.failure } : {}),
      ...(input.budgetHold && input.outcome === 'failed_retryable'
        ? { budgetHold: input.budgetHold }
        : {}),
    }
    const settlement = await this.dependencies.completion.complete(completion)
    if (!settlement.accepted) {
      throw new Error('PREPARED_ATOMIC_UNIT_EMAIL_COMPLETION_FENCE_REJECTED')
    }
    return {
      preparedJobId: lease.preparedJobId,
      lane: 'prepared.atomic_unit',
      outcome: settlement.outcome,
      completed: !['partial', 'failed_retryable'].includes(settlement.outcome),
      processedUnitCount: input.processedUnitCount,
      continuation: input.continuationToken ?? null,
      ...(input.enrichedContactIds?.length ? {enrichedContactIds: input.enrichedContactIds} : {}),
    }
  }
}

function parseExtractionEnvelope(value: unknown): EmailExtractionCandidate {
  const parsed = EmailExtractionCandidateSchema.safeParse(value)
  if (!parsed.success) throw new Error('EMAIL_EXTRACTION_ENVELOPE_INVALID')
  return parsed.data
}

function validateExtractionResult(
  extraction: Extract<EmailAtomicUnitExtractionResult, { status: 'completed' | 'partial' }>,
  generation: EmailSemanticSourceGeneration
): void {
  if (extraction.status === 'partial') {
    const continuation = EmailSourceContinuationSchema.parse(extraction.continuation)
    if (
      continuation.tenantId !== generation.tenantId ||
      continuation.sourceFamily !== generation.sourceFamily ||
      continuation.processingRevision !== generation.processingRevision ||
      continuation.admissionPolicyRevision !== generation.admissionPolicyRevision ||
      continuation.admissionPolicyHash !== generation.admissionPolicyHash ||
      (extraction.remainingUnitCount === null
        ? !Number.isSafeInteger(extraction.remainingSourceSpanCount) ||
          extraction.remainingSourceSpanCount < 1
        : !Number.isSafeInteger(extraction.remainingUnitCount) ||
          extraction.remainingUnitCount < 1) ||
      !Number.isSafeInteger(extraction.nextBatchSize) ||
      extraction.nextBatchSize < 1
    ) {
      throw new Error('EMAIL_EXTRACTION_CONTINUATION_INVALID')
    }
  }
}

function continuationFor(generation: EmailSemanticSourceGeneration): EmailSourceContinuation {
  return EmailSourceContinuationSchema.parse({
    schema: 'sara.email-source-continuation.v1',
    tenantId: generation.tenantId,
    sourceFamily: generation.sourceFamily,
    admissionPolicyRevision: generation.admissionPolicyRevision,
    admissionPolicyHash: generation.admissionPolicyHash,
    processingRevision: generation.processingRevision,
    cursor: {
      observedAt: generation.observedAt ?? generation.recordedAt,
      sourceObjectId: generation.sourceObjectId,
    },
    limit: 1,
  })
}

function claimMatchesLease(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  lease: PreparedAtomicUnitEmailMaterializationLease
): boolean {
  return (
    claim.preparedJobId === lease.preparedJobId &&
    claim.tenantId === lease.tenantId &&
    claim.workerId === lease.workerId &&
    claim.leaseGeneration === lease.leaseGeneration &&
    claim.sourceGeneration.tenantId === lease.tenantId
  )
}

export function sameGenerationFence(
  current: EmailSemanticSourceGeneration,
  claimed: EmailSemanticSourceGeneration
): boolean {
  return (
    current.tenantId === claimed.tenantId &&
    current.objectRefId === claimed.objectRefId &&
    current.sourceFamily === claimed.sourceFamily &&
    current.sourceObjectType === claimed.sourceObjectType &&
    current.sourceObjectId === claimed.sourceObjectId &&
    current.sourceVersion === claimed.sourceVersion &&
    current.sourceHash === claimed.sourceHash &&
    current.processingRevision === claimed.processingRevision &&
    current.admissionPolicyRevision === claimed.admissionPolicyRevision &&
    current.admissionPolicyHash === claimed.admissionPolicyHash
  )
}

function contentSafeCode(value: string): string {
  const normalized = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 64)
  return normalized || 'EMAIL_MATERIALIZATION_FAILED'
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : 'EMAIL_MATERIALIZATION_FAILED'
}

function isTerminalMaterializationError(error: unknown): boolean {
  if (error instanceof AtomicUnitCandidateRecordFactoryError) {
    return [
      'CANDIDATE_INVALID', 'OBJECT_REF_MISMATCH', 'ORIGIN_FENCE_INVALID',
      'FINGERPRINT_MISMATCH', 'FINGERPRINT_CONTRACT_MISMATCH', 'TENANT_MISMATCH',
      'WORKSPACE_UNSUPPORTED', 'TIMESTAMP_INVALID', 'DUPLICATE_ADDRESS', 'JSON_INVALID',
    ].includes(error.code)
  }
  if (
    error instanceof EmailAtomicUnitEvidenceMapperError ||
    error instanceof EmailContactAttributionError
  ) {
    return true
  }
  if (!(error instanceof Error)) return false
  return (
    error.name === 'ZodError' ||
    error.message.startsWith('EMAIL_EXTRACTION_') ||
    error.message.startsWith('EMAIL_CONTACT_ATTRIBUTION_')
  )
}
