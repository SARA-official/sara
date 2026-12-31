import { semanticSourceInfrastructureCode } from '../admission/SemanticSourceFailure'
import type { EmailSemanticMetadataHandoffInput } from '../../atomic-units/EmailSemanticMetadataHandoffService'
import type { EmailSemanticSourceFamily } from './EmailSemanticSourceContracts'
import {
  EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
} from './EmailAtomicUnitMaterializationIdentity'
import { EMAIL_ATOMIC_UNIT_PROCESSING_REVISION } from '../../atomic-units/EmailAtomicUnitMaterializationContract'

export {
  EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
} from './EmailAtomicUnitMaterializationIdentity'
export { EMAIL_ATOMIC_UNIT_PROCESSING_REVISION } from '../../atomic-units/EmailAtomicUnitMaterializationContract'
const HASH_PATTERN = /^[a-f0-9]{64}$/
const REVISION_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,255}$/

export interface EmailSemanticSourceAdmissionTriggerInput {
  readonly tenantId: string
  readonly sourceFamily: EmailSemanticSourceFamily
  readonly sourceObjectId: string
  readonly traceId?: string | null
  readonly priorityClass?: 'p1' | 'p2'
}

export type EmailSemanticSourceAdmissionTriggerResult =
  | {
      readonly status: 'queued'
      readonly preparedJobId: string
      readonly requirementId: string
      readonly policyRevision: string
      readonly policyHash: string
      readonly idempotent: boolean
    }
  | {
      readonly status: 'skipped'
      readonly reason:
        | 'source_missing'
        | 'source_invalid'
        | 'source_deleted'
        | 'object_ref_missing'
        | 'adapter_inactive'
        | 'policy_denied'
        | 'source_already_scheduled'
      /**
       * Set only with `policy_denied`, when the tenant's rules admit the mail but the inbound-email
       * gate does not: its verdict for this message (`pending` = no final verdict yet).
       */
      readonly inboundGate?: EmailInboundGateRefusal
    }
  | {
      readonly status: 'failed'
      readonly reason:
        | 'registration_failed'
        | 'admission_failed'
        | 'source_or_policy_drift'
        | 'requirement_ensure_failed'
        | 'enqueue_failed'
        | 'enqueue_identity_mismatch'
        | 'requirement_transition_rejected'
      readonly retryable: boolean
      readonly failureKind?: 'infrastructure' | 'system'
    }

export interface EmailSemanticSourceAdmissionTriggerDependencies {
  /** Sealed operator recovery only: bind a new envelope to the current requirement. */
  readonly currentRequirementRecovery?: boolean
  readonly registration: EmailSemanticSourceRegistrationPort
  readonly alreadyScheduled?: (input: {
    tenantId: string; sourceObjectId: string; objectRefId: string
    sourceHash: string; sourceVersion: number; materializationProfile: string
  }) => Promise<boolean | { replayAfterPrecheckJobId: string }>
  readonly admission: EmailSemanticSourceAdmissionPort
  readonly requirements: EmailPreparedRequirementPort
  readonly ledger: EmailPreparedWorkLedgerPort
  /** Canonical metadata prerequisite for an admitted message generation. */
  readonly metadata?: { ensure(input: EmailSemanticMetadataHandoffInput): Promise<boolean> }
  /**
   * The stored admission for a message. Missing verdicts wait for the verdict writer;
   * only admitted mail reaches knowledge and assessment.
   */
  readonly inboundGate?: EmailInboundGateVerdictPort
}

export type EmailInboundGateRefusal =
  | 'pending'
  | 'noise'
  | 'drop'
  | 'quarantine'
  | 'review_fallback'
  | 'bulk'

export interface EmailInboundGateVerdictPort {
  /** `keep` and `not_applicable` (not inbound mail) admit; `undefined` = message not found. */
  read(input: {
    readonly tenantId: string
    readonly messageId: string
    readonly purpose: 'assessment'
  }): Promise<EmailInboundGateRefusal | 'keep' | 'not_applicable' | undefined>
}

export interface EmailSemanticSourceRegistrationPort {
  register(input: {
    readonly tenantId: string
    readonly sourceFamily: EmailSemanticSourceFamily
    readonly sourceObjectId: string
  }): Promise<EmailSemanticSourceRegistrationPortResult>
}

export type EmailSemanticSourceRegistrationPortResult =
  | {
      readonly status: 'registered'
      readonly source: {
        readonly tenantId: string
        readonly sourceFamily: EmailSemanticSourceFamily
        readonly sourceObjectId: string
        readonly sourceAccountId: string
        readonly externalContainerIds: readonly string[]
        readonly parentMessageObjectId: string | null
        readonly noAiUsage: boolean
        readonly deletedAt: Date | null
      }
      readonly objectRef: {
        readonly id: string
        readonly tenantId: string
        readonly objectType: EmailSemanticSourceFamily
        readonly objectId: string
        readonly sourceHash: string
        readonly sourceVersion: number
      }
    }
  | {
      readonly status: 'skipped'
      readonly reason: 'source_missing' | 'source_invalid' | 'source_deleted' | 'object_ref_identity_mismatch'
    }
  | {
      readonly status: 'failed'
      readonly reason: string
    }

export interface EmailSemanticSourceAdmissionPort {
  read(input: {
    readonly tenantId: string
    readonly objectRefId: string
  }): Promise<EmailSemanticSourceAdmissionResult | undefined>
}

export interface EmailSemanticSourceAdmissionResult {
  readonly admitted: boolean
  readonly applicable: boolean
  readonly reason: string
  readonly object: {
    readonly objectRefId: string
    readonly objectType: string
    readonly objectId: string
    readonly sourceVersion: string
    readonly sourceHash: string
    readonly deleted: boolean
    readonly noAiUsage: boolean
  }
  readonly sourceFamily: string | null
  readonly policyRevision: string
  readonly policyHash: string
}

export interface EmailPreparedRequirementPort {
  ensureGeneration(input: EmailPreparedRequirementEnsureInput): Promise<EmailPreparedRequirement>
  markSemanticProcessingOutcome(input: {
    readonly tenantId: string
    readonly preparedJobId: string
    readonly outcome: 'queued'
  }): Promise<boolean>
}

export interface EmailPreparedRequirementEnsureInput {
  readonly tenantId: string
  readonly objectRefId: string
  readonly profileKey: 'email'
  readonly requirementKey: 'atomic_units'
  readonly laneId: 'prepared.atomic_unit'
  readonly laneVariant: string
  readonly priorityClass: 'p1' | 'p2'
  readonly reason: 'email_semantic_source_admitted'
  readonly configVersion: string
  readonly modelVersion: 'none'
  readonly sourceVersion: number
  readonly processingRevision: string
  readonly admissionPolicyRevision: string
  readonly admissionPolicyHash: string
  readonly dependencyKeys: readonly []
}

export interface EmailPreparedRequirement {
  readonly id: string
  readonly tenant_id: string
  readonly object_ref_id: string
  readonly requirement_key: string
  readonly lane_id: string
  readonly lane_variant: string
  readonly source_hash: string
  readonly source_version: number
  readonly processing_revision: string | null
  readonly admission_policy_revision: string | null
  readonly admission_policy_hash: string | null
  readonly is_current: boolean
}

export interface EmailPreparedWorkLedgerPort {
  ensure(input: EmailPreparedWorkEnsureInput): Promise<EmailPreparedWorkEnvelope>
}

export interface EmailPreparedWorkEnsureInput {
  readonly tenantId: string
  readonly objectRefId: string
  readonly parentBrokerRunId: null
  readonly sourceJobTable: EmailSemanticSourceFamily
  readonly sourceJobId: string
  readonly lane: 'prepared.atomic_unit'
  readonly requirementKey: 'atomic_units'
  readonly requirementProfileKey: 'email'
  readonly requirementVariant: string
  readonly requirementDependencyKeys: readonly []
  readonly sourceHash: string
  readonly sourceVersion: number
  readonly processingRevision: string
  readonly admissionPolicyRevision: string
  readonly admissionPolicyHash: string
  readonly jobVersion: string
  readonly configVersion?: string
  readonly idempotencyKey: string
  readonly priorityClass: 'p1' | 'p2'
  readonly maxAttempts: 3
  readonly traceId: string | null
  readonly metrics: Record<string, unknown>
}

export interface EmailPreparedWorkEnvelope {
  readonly id: string
  readonly tenantId: string
  readonly objectRefId: string | null
  readonly requirementId: string | null
  readonly sourceHash: string
  readonly sourceVersion: number | null
  readonly processingRevision: string | null
  readonly admissionPolicyRevision: string | null
  readonly admissionPolicyHash: string | null
  readonly idempotencyKey: string
  readonly attempt: number
}

/**
 * Admits and schedules one exact registered email generation. It writes neither email rows nor
 * Atomic Units and has no discovery, model, queue-consumer, or legacy-fallback behavior.
 */
export class EmailSemanticSourceAdmissionTrigger {
  constructor(private readonly dependencies: EmailSemanticSourceAdmissionTriggerDependencies) {}

  async dispatch(
    input: EmailSemanticSourceAdmissionTriggerInput
  ): Promise<EmailSemanticSourceAdmissionTriggerResult> {
    const materializationProfile = resolveMaterializationProfile(input.sourceFamily)
    if (!materializationProfile) {
      return { status: 'failed', reason: 'source_or_policy_drift', retryable: false }
    }
    const registration = await this.dependencies.registration.register(input)
    if (registration.status === 'failed') {
      return { status: 'failed', reason: 'registration_failed', retryable: true, ...(registration.failureKind ? { failureKind: registration.failureKind } : {}) }
    }
    if (registration.status === 'skipped') {
      return {
        status: 'skipped',
        reason:
          registration.reason === 'source_missing'
            ? 'source_missing'
            : registration.reason === 'source_deleted'
              ? 'source_deleted'
            : registration.reason === 'source_invalid'
              ? 'source_invalid'
              : 'object_ref_missing',
      }
    }
    if (
      registration.source.tenantId !== input.tenantId ||
      registration.objectRef.tenantId !== input.tenantId ||
      registration.source.sourceFamily !== input.sourceFamily ||
      registration.source.sourceObjectId !== input.sourceObjectId ||
      registration.objectRef.objectType !== input.sourceFamily ||
      registration.objectRef.objectId !== input.sourceObjectId
    ) {
      return { status: 'failed', reason: 'source_or_policy_drift', retryable: false }
    }

    let admitted: EmailSemanticSourceAdmissionResult | undefined
    try {
      admitted = await this.dependencies.admission.read({
        tenantId: input.tenantId,
        objectRefId: registration.objectRef.id,
      })
    } catch (error) {
      return { status: 'failed', reason: 'admission_failed', retryable: true, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    const admissionBlock = initialAdmissionBlock(input, registration, admitted)
    if (admissionBlock === 'source_or_policy_drift') {
      return { status: 'failed', reason: admissionBlock, retryable: false }
    }
    if (admissionBlock) return { status: 'skipped', reason: admissionBlock }

    // The discovery cursor also advances when a verdict is written after the mail was saved.
    if (input.sourceFamily === 'email_message' && this.dependencies.inboundGate) {
      let verdict: Awaited<ReturnType<EmailInboundGateVerdictPort['read']>>
      try {
        verdict = await this.dependencies.inboundGate.read({
          tenantId: input.tenantId,
          messageId: registration.source.sourceObjectId,
          purpose: 'assessment',
        })
      } catch (error) {
        return { status: 'failed', reason: 'admission_failed', retryable: true, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
      }
      if (verdict === undefined) return { status: 'skipped', reason: 'source_missing' }
      if (verdict !== 'keep' && verdict !== 'not_applicable') {
        return { status: 'skipped', reason: 'policy_denied', inboundGate: verdict }
      }
    }

    // A settings expansion changes the policy hash, not the mail generation. Catch-up must
    // not silently replay terminal work (failed work has its own recovery owner).
    const scheduled = await this.dependencies.alreadyScheduled?.({ tenantId: input.tenantId,
      sourceObjectId: input.sourceObjectId, objectRefId: registration.objectRef.id,
      sourceHash: registration.objectRef.sourceHash, sourceVersion: registration.objectRef.sourceVersion, materializationProfile })
    if (scheduled === true) return { status: 'skipped', reason: 'source_already_scheduled' }
    const replaySuffix = scheduled && typeof scheduled === 'object'
      ? `:after-knowledge-precheck:${scheduled.replayAfterPrecheckJobId}` : ''
    const configVersion = materializationProfile + replaySuffix
    const priorityClass = input.priorityClass ?? 'p2'
    const policyRevision = admitted!.policyRevision
    const policyHash = admitted!.policyHash
    let requirement: EmailPreparedRequirement
    try {
      requirement = await this.dependencies.requirements.ensureGeneration({
        tenantId: input.tenantId,
        objectRefId: registration.objectRef.id,
        profileKey: 'email',
        requirementKey: 'atomic_units',
        laneId: 'prepared.atomic_unit',
        laneVariant: materializationProfile,
        priorityClass,
        reason: 'email_semantic_source_admitted',
        configVersion,
        modelVersion: 'none',
        sourceVersion: registration.objectRef.sourceVersion,
        processingRevision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
        admissionPolicyRevision: policyRevision,
        admissionPolicyHash: policyHash,
        dependencyKeys: [],
      })
    } catch (error) {
      return { status: 'failed', reason: 'requirement_ensure_failed', retryable: false, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    if (
      !requirementMatches(
        registration,
        requirement,
        materializationProfile,
        policyRevision,
        policyHash
      )
    ) {
      return { status: 'failed', reason: 'source_or_policy_drift', retryable: false }
    }

    let current: EmailSemanticSourceAdmissionResult | undefined
    try {
      current = await this.dependencies.admission.read({
        tenantId: input.tenantId,
        objectRefId: registration.objectRef.id,
      })
    } catch (error) {
      return { status: 'failed', reason: 'admission_failed', retryable: true, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    if (!sameAdmission(admitted!, current)) {
      return { status: 'failed', reason: 'source_or_policy_drift', retryable: false }
    }

    const idempotencyKey = `${EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX}${registration.objectRef.id}:${registration.objectRef.sourceVersion}:${EMAIL_ATOMIC_UNIT_PROCESSING_REVISION}:${policyHash}${this.dependencies.currentRequirementRecovery ? `:requirement:${requirement.id}` : ''}${replaySuffix}`
    let envelope: EmailPreparedWorkEnvelope
    try {
      envelope = await this.dependencies.ledger.ensure({
        tenantId: input.tenantId,
        objectRefId: registration.objectRef.id,
        parentBrokerRunId: null,
        sourceJobTable: sourceTable(input.sourceFamily),
        sourceJobId: registration.source.sourceObjectId,
        lane: 'prepared.atomic_unit',
        requirementKey: 'atomic_units',
        requirementProfileKey: 'email',
        requirementVariant: materializationProfile,
        requirementDependencyKeys: [],
        sourceHash: registration.objectRef.sourceHash,
        sourceVersion: registration.objectRef.sourceVersion,
        processingRevision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
        admissionPolicyRevision: policyRevision,
        admissionPolicyHash: policyHash,
        jobVersion: materializationProfile,
        ...(replaySuffix ? { configVersion } : {}),
        idempotencyKey,
        priorityClass,
        maxAttempts: 3,
        traceId: input.traceId ?? null,
        metrics: {
          schema: 'sara.email-semantic-materialization-job.v1',
          source_family: input.sourceFamily,
          source_object_ref_id: registration.objectRef.id,
          source_object_id: registration.source.sourceObjectId,
          source_account_id: registration.source.sourceAccountId,
          external_container_ids: [...registration.source.externalContainerIds],
          parent_message_object_id: registration.source.parentMessageObjectId,
          source_hash: registration.objectRef.sourceHash,
          source_version: registration.objectRef.sourceVersion,
          processing_revision: EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
          admission_policy_revision: policyRevision,
          admission_policy_hash: policyHash,
        },
      })
    } catch (error) {
      return { status: 'failed', reason: 'enqueue_failed', retryable: true, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
    }
    if (
      !envelopeMatches(
        input,
        registration,
        requirement.id,
        envelope,
        policyRevision,
        policyHash,
        idempotencyKey
      )
    ) {
      return { status: 'failed', reason: 'enqueue_identity_mismatch', retryable: false }
    }
    let transitioned = false
    try {
      transitioned = await this.dependencies.requirements.markSemanticProcessingOutcome({
        tenantId: input.tenantId,
        preparedJobId: envelope.id,
        outcome: 'queued',
      })
    } catch {
      transitioned = false
    }
    if (!transitioned) {
      return { status: 'failed', reason: 'requirement_transition_rejected', retryable: false }
    }
    if (input.sourceFamily === 'email_message' && this.dependencies.metadata) {
      try {
        if (!(await this.dependencies.metadata.ensure({
          tenantId: input.tenantId,
          objectRefId: registration.objectRef.id,
          objectId: input.sourceObjectId,
          sourceHash: registration.objectRef.sourceHash,
          sourceVersion: registration.objectRef.sourceVersion,
          policyRevision,
          policyHash,
          priorityClass,
          dependentPreparedJobId: envelope.id,
        }))) {
          return { status: 'failed', reason: 'source_or_policy_drift', retryable: true }
        }
      } catch (error) {
        return { status: 'failed', reason: 'enqueue_failed', retryable: true, ...(semanticSourceInfrastructureCode(error) ? { failureKind: 'infrastructure' as const } : {}) }
      }
    }
    return {
      status: 'queued',
      preparedJobId: envelope.id,
      requirementId: requirement.id,
      policyRevision,
      policyHash,
      idempotent: envelope.attempt > 0,
    }
  }
}

function initialAdmissionBlock(
  input: EmailSemanticSourceAdmissionTriggerInput,
  registration: Extract<EmailSemanticSourceRegistrationPortResult, { status: 'registered' }>,
  admission: EmailSemanticSourceAdmissionResult | undefined
): 'object_ref_missing' | 'adapter_inactive' | 'policy_denied' | 'source_or_policy_drift' | null {
  if (!admission) return 'object_ref_missing'
  if (
    admission.object.objectRefId !== registration.objectRef.id ||
    admission.object.objectType !== input.sourceFamily ||
    admission.object.objectId !== registration.source.sourceObjectId ||
    admission.object.sourceHash !== registration.objectRef.sourceHash ||
    admission.object.sourceVersion !== String(registration.objectRef.sourceVersion) ||
    admission.object.deleted !== (registration.source.deletedAt !== null) ||
    admission.object.noAiUsage !== registration.source.noAiUsage ||
    admission.sourceFamily !== input.sourceFamily
  ) {
    return 'source_or_policy_drift'
  }
  if (admission.reason === 'adapter_inactive') return 'adapter_inactive'
  if (registration.source.deletedAt !== null || registration.source.noAiUsage) {
    return 'policy_denied'
  }
  if (
    !REVISION_PATTERN.test(admission.policyRevision) ||
    !HASH_PATTERN.test(admission.policyHash)
  ) {
    return 'source_or_policy_drift'
  }
  if (!admission.applicable || !admission.admitted) return 'policy_denied'
  return null
}

function sameAdmission(
  expected: EmailSemanticSourceAdmissionResult,
  current: EmailSemanticSourceAdmissionResult | undefined
): boolean {
  return Boolean(
    current?.admitted &&
    current.applicable &&
    current.object.objectRefId === expected.object.objectRefId &&
    current.object.objectType === expected.object.objectType &&
    current.object.objectId === expected.object.objectId &&
    current.object.sourceHash === expected.object.sourceHash &&
    current.object.sourceVersion === expected.object.sourceVersion &&
    current.object.deleted === expected.object.deleted &&
    current.object.noAiUsage === expected.object.noAiUsage &&
    current.sourceFamily === expected.sourceFamily &&
    current.policyRevision === expected.policyRevision &&
    current.policyHash === expected.policyHash
  )
}

function requirementMatches(
  registration: Extract<EmailSemanticSourceRegistrationPortResult, { status: 'registered' }>,
  requirement: EmailPreparedRequirement,
  materializationProfile: string,
  policyRevision: string,
  policyHash: string
): boolean {
  return (
    requirement.tenant_id === registration.source.tenantId &&
    requirement.object_ref_id === registration.objectRef.id &&
    requirement.requirement_key === 'atomic_units' &&
    requirement.lane_id === 'prepared.atomic_unit' &&
    requirement.lane_variant === materializationProfile &&
    requirement.source_hash === registration.objectRef.sourceHash &&
    requirement.source_version === registration.objectRef.sourceVersion &&
    requirement.processing_revision === EMAIL_ATOMIC_UNIT_PROCESSING_REVISION &&
    requirement.admission_policy_revision === policyRevision &&
    requirement.admission_policy_hash === policyHash &&
    requirement.is_current
  )
}

function envelopeMatches(
  input: EmailSemanticSourceAdmissionTriggerInput,
  registration: Extract<EmailSemanticSourceRegistrationPortResult, { status: 'registered' }>,
  requirementId: string,
  envelope: EmailPreparedWorkEnvelope,
  policyRevision: string,
  policyHash: string,
  idempotencyKey: string
): boolean {
  return (
    envelope.tenantId === input.tenantId &&
    envelope.objectRefId === registration.objectRef.id &&
    envelope.requirementId === requirementId &&
    envelope.sourceHash === registration.objectRef.sourceHash &&
    envelope.sourceVersion === registration.objectRef.sourceVersion &&
    envelope.processingRevision === EMAIL_ATOMIC_UNIT_PROCESSING_REVISION &&
    envelope.admissionPolicyRevision === policyRevision &&
    envelope.admissionPolicyHash === policyHash &&
    envelope.idempotencyKey === idempotencyKey
  )
}

function sourceTable(family: EmailSemanticSourceFamily): EmailSemanticSourceFamily {
  if (family === 'email_message') return 'email_message'
  if (family === 'email_thread') return 'email_thread'
  return 'email_attachment'
}

function resolveMaterializationProfile(family: string): string | undefined {
  if (
    !Object.prototype.hasOwnProperty.call(
      EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
      family
    )
  ) {
    return undefined
  }
  return EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[family as EmailSemanticSourceFamily]
}
