import { createHash } from 'node:crypto'

import type { ResolvedAtomicUnitSourceContext } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import { getAtomicLabelDefinition } from '../atomic-units/AtomicLabelRegistry'
import type {
  AtomicUnitAuthorityDecision,
  AtomicUnitRegistryResolution,
} from '../atomic-units/AtomicUnitReconciler'
import { createAtomicUnitFingerprintRuntime } from '../atomic-units/AtomicUnitRuntimeFactory'
import { stableOperationId, type AtomicUnitHeadRecord, type AtomicUnitRecord, type AtomicObjectRef, type AtomicUnitCandidateRecord } from '../atomic-units/AtomicUnitStore'
import {
  AtomicUnitCandidateV1Schema,
  objectRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from '../atomic-units/AtomicUnitTypes'
import type { KnowledgeReplacementVerdict } from '../atomic-units/KnowledgeReplacementVerdict'
import { isEmailSemanticTextEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import type { EmailExtractionCandidate } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY } from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import { KyselyGovernedEmailAtomicUnitContextRepository } from './KyselyGovernedEmailAtomicUnitContextRepository'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

export const EMAIL_VISUAL_PRODUCER_KEY = 'email.attachment.visual-state'
export const EMAIL_VISUAL_PRODUCER_VERSION = '1'
export const EMAIL_SEMANTIC_PRODUCER_KEY = 'email.atomic-unit.semantic-extractor'

export const EMAIL_SEMANTIC_LABEL_KEYS = Object.freeze([
  'email.confirmed_decision',
  'email.commitment',
  'email.project_fact',
  'email.document_fact',
  'email.requirement',
  'email.stated_constraint',
  'email.open_question',
  'email.pending_action',
  'email.risk_or_blocker',
  'email.correction',
] as const)

/**
 * The shared person-knowledge vocabulary (AtomicLabelRegistry, Wave X) became extractable from
 * emails in quality wave 2 (owner decisions
 *). The labels stay registered ONCE — universal grammar, domain-honest
 * vocabulary — so their registry authority is `thread-semantic-v1` (the statement is an explicit
 * statement made in a conversation), while the runtime authority applied to email-produced units
 * remains the email one. `expectedEmailLabelAuthorityPolicyId` keeps the per-family expectation
 * exact instead of loosening the fence to a set.
 */
export const EMAIL_PERSON_KNOWLEDGE_LABEL_KEYS = Object.freeze([
  'person.relation',
  'person.attribute',
  'person.biography_event',
  'person.style_note',
] as const)

const EMAIL_SEMANTIC_LABEL_KEY_SET = new Set<string>([
  ...EMAIL_SEMANTIC_LABEL_KEYS,
  ...EMAIL_PERSON_KNOWLEDGE_LABEL_KEYS,
])

const EMAIL_PERSON_KNOWLEDGE_LABEL_KEY_SET = new Set<string>(EMAIL_PERSON_KNOWLEDGE_LABEL_KEYS)
const EMAIL_SEMANTIC_LIMITATION_CODES = new Set<unknown>(['identity_ambiguous', 'date_uncertain'])

export function expectedEmailLabelAuthorityPolicyId(labelKey: string): string {
  return EMAIL_PERSON_KNOWLEDGE_LABEL_KEY_SET.has(labelKey)
    ? 'thread-semantic-v1'
    : 'email-semantic-v1'
}

const ALLOWED_POSITIVE_VISUAL_VALUES = new Map([
  ['document.signature_state', 'visibly_signed'],
  ['document.stamp_state', 'visibly_stamped'],
])

export function validateGovernedEmailVisualContract(input: {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly envelope: EmailExtractionCandidate
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly candidate: AtomicUnitCandidateV1
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  try {
    assertPreparedVisualContract(input)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: contentSafeEmailGovernanceReason(error) }
  }
}

export function validateGovernedEmailSemanticContract(input: {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly envelope: EmailExtractionCandidate
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly candidate: AtomicUnitCandidateV1
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  try {
    assertPreparedSemanticContract(input)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: contentSafeEmailGovernanceReason(error) }
  }
}

export function assertSemanticEmailCandidate(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  envelope: EmailExtractionCandidate,
  candidate: AtomicUnitCandidateV1
): void {
  const generation = claim.sourceGeneration
  if (generation.sourceFamily !== 'email_message' && generation.sourceFamily !== 'email_thread') {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_SOURCE_REQUIRED')
  }
  if (
    envelope.sourceGeneration.sourceFamily !== generation.sourceFamily ||
    envelope.sourceGeneration.sourceObjectId !== generation.sourceObjectId
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SOURCE_IDENTITY_MISMATCH')
  }
  const label = getAtomicLabelDefinition(
    candidate.meaning.label.key,
    candidate.meaning.label.version
  )
  if (
    !label ||
    !EMAIL_SEMANTIC_LABEL_KEY_SET.has(label.key) ||
    label.authority_policy_id !== expectedEmailLabelAuthorityPolicyId(label.key) ||
    label.persistence_policy !== 'scoped' ||
    !label.allowed_unit_types.includes(candidate.meaning.unit_type) ||
    !label.value_schema.safeParse(candidate.meaning.value).success ||
    !label.qualifier_schema.safeParse(candidate.meaning.qualifiers).success
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_LABEL_MISMATCH')
  }
  const expectedPrompt =
    EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[generation.sourceFamily]
  if (
    candidate.origin.kind !== 'model' ||
    candidate.origin.key !== EMAIL_SEMANTIC_PRODUCER_KEY ||
    candidate.origin.version !== expectedPrompt ||
    candidate.origin.prompt_version !== expectedPrompt ||
    !candidate.origin.model_provider ||
    !candidate.origin.model_name ||
    !candidate.origin_run ||
    !candidate.origin_turn ||
    !candidate.terminal_artifact ||
    candidate.confidence.kind !== 'model_self_assessment' ||
    candidate.reason_code !== 'model_extraction' ||
    candidate.persistence_intent !== 'object_scoped' ||
    candidate.proposed_support !== 'supported' ||
    candidate.contradiction_refs.length !== 0 ||
    candidate.evidence_refs.length === 0 ||
    candidate.evidence_refs.some(
      (ref) =>
        ref.object.object_type !== 'email_message' ||
        !(
          (ref.locator.type === 'text_span' &&
            (ref.locator.segment_ref.object_type === 'source_text_segment' || ref.locator.segment_ref.object_type === 'email_message_segment')) ||
          isSubjectFieldLocator(ref.locator)
        ) ||
        ref.role !== 'supporting'
    ) ||
    candidate.source_refs.length === 0 ||
    candidate.source_refs.some(
      (ref) =>
        ref.object.object_type !== 'email_message' ||
        ref.locator.type !== 'whole_object' ||
        ref.role !== 'contextual'
    ) ||
    candidate.limitations.some((limitation) => !EMAIL_SEMANTIC_LIMITATION_CODES.has(limitation.code)) ||
    new Set(candidate.limitations.map((limitation) => limitation.code)).size !==
      candidate.limitations.length
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_CONTRACT_REJECTED')
  }

  const expectedScope =
    generation.sourceFamily === 'email_message'
      ? { class: 'message', objectType: 'email_message', objectId: generation.sourceObjectId }
      : { class: 'thread', objectType: 'email_thread', objectId: generation.sourceObjectId }
  if (
    candidate.scopes.primary.class !== expectedScope.class ||
    candidate.scopes.primary.ref.object_type !== expectedScope.objectType ||
    candidate.scopes.primary.ref.object_id !== expectedScope.objectId
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_SCOPE_MISMATCH')
  }

  const subject = candidate.meaning.subject
  if (subject.object_type === 'contact') {
    const resolution = envelope.subjectResolution
    if (
      !resolution ||
      (resolution.kind !== 'deterministic' && resolution.kind !== 'confirmed') ||
      resolution.contactId !== subject.object_id
    ) {
      throw new Error('EMAIL_ATOMIC_UNIT_CONTACT_SUBJECT_UNRESOLVED')
    }
  } else if (subject.object_type === 'company') {
    if (
      !envelope.companySubjectResolution?.companyId ||
      envelope.companySubjectResolution.companyId !== subject.object_id ||
      envelope.subjectResolution !== null
    ) {
      throw new Error('EMAIL_ATOMIC_UNIT_COMPANY_SUBJECT_UNRESOLVED')
    }
  } else {
    const threadObjectId =
      generation.sourceFamily === 'email_message'
        ? generation.threadObjectId
        : generation.sourceObjectId
    if (subject.object_type !== 'email_thread' || subject.object_id !== threadObjectId) {
      throw new Error('EMAIL_ATOMIC_UNIT_THREAD_SUBJECT_MISMATCH')
    }
  }
}

export function assertNormalizedEmailVisualCandidate(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  envelope: EmailExtractionCandidate,
  candidate: AtomicUnitCandidateV1
): void {
  if (claim.sourceGeneration.sourceFamily !== 'email_attachment') {
    throw new Error('EMAIL_ATOMIC_UNIT_ATTACHMENT_SOURCE_REQUIRED')
  }
  assertRawVisualCandidate(
    claim.sourceGeneration.sourceObjectId,
    claim.sourceGeneration.assetVersionObjectId,
    candidate
  )
  if (
    candidate.evidence_refs[0]?.role !== 'visual_confirmation' ||
    candidate.confidence.kind !== 'deterministic' ||
    candidate.meaning.unit_type !== 'observation' ||
    envelope.sourceGeneration.sourceHash !== claim.sourceGeneration.sourceHash
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_NORMALIZED_CONTRACT_REJECTED')
  }
}

export function exactEmailEvidenceRef(
  ref: AtomicEvidenceRefV1,
  context: ResolvedAtomicUnitSourceContext,
  role: AtomicEvidenceRefV1['role']
): AtomicEvidenceRefV1 {
  return {
    ...ref,
    source_version: context.sourceVersion,
    source_hash: context.sourceHash,
    observed_at: context.observedAt.toISOString(),
    role,
    visibility_scope: context.visibilityScope,
    sensitivity:
      context.sensitivity === 'sensitive' || context.sensitivity === 'restricted'
        ? context.sensitivity
        : 'normal',
    trust_tier: context.trustTier,
    allowed_use: ['candidate_generation', 'audit'],
  }
}

export async function knownEmailCandidateRefs(
  contexts: KyselyGovernedEmailAtomicUnitContextRepository,
  candidate: AtomicUnitCandidateV1
): Promise<ReadonlySet<string>> {
  const refs: ObjectRef[] = [candidate.meaning.subject, candidate.scopes.primary.ref]
  for (const provenance of [
    candidate.origin_run,
    candidate.origin_turn,
    candidate.terminal_artifact,
  ]) {
    if (provenance) refs.push(provenance)
  }
  for (const evidence of [...candidate.source_refs, ...candidate.evidence_refs]) {
    refs.push(evidence.object)
    if (evidence.locator.type === 'document_page') refs.push(evidence.locator.page_ref)
    if (evidence.locator.type === 'text_span') refs.push(evidence.locator.segment_ref)
  }
  const unique = [...new Map(refs.map((ref) => [objectRefAddress(ref), ref])).values()]
  const resolved = await Promise.all(unique.map((ref) => contexts.resolveObjectRef(ref)))
  return new Set(
    unique.filter((_, index) => Boolean(resolved[index])).map((ref) => objectRefAddress(ref))
  )
}

export async function createEmailVisualRegistryResolution(
  fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints'],
  candidate: AtomicUnitCandidateRecord
): Promise<AtomicUnitRegistryResolution> {
  const label = getAtomicLabelDefinition(candidate.labelKey, candidate.labelSchemaVersion)
  if (
    !label ||
    label.cardinality.kind !== 'single_current' ||
    label.persistence_policy !== 'scoped'
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_LABEL_REGISTRY_MISMATCH')
  }
  const subject = logicalObjectRef(candidate.tenantId, candidate.subject)
  const scope = logicalObjectRef(candidate.tenantId, candidate.primaryScope)
  const [head, dependency] = await Promise.all([
    fingerprints.headKey({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      subject,
      primaryScope: { class: 'object', ref: scope },
      labelKey: candidate.labelKey,
      labelSemanticMajorVersion: candidate.labelSchemaVersion,
      cardinalityKey: label.cardinality.key,
    }),
    fingerprints.cardinalityKeyHash(
      candidate.tenantId,
      `projection.email.${candidate.labelKey}`,
      label.cardinality.key
    ),
  ])
  return {
    labelMajorVersion: candidate.labelSchemaVersion,
    cardinality: 'single_current',
    cardinalityKey: label.cardinality.key,
    targetHeadKeyHash: head.value,
    projectionDependencyKeyHashes: [dependency.value],
    authorityPolicyVersion: 'visual-observation-v1@1',
    labelPolicyVersion: `atomic-label-registry@1:${label.key}@${label.version}`,
    retentionClass: 'object_project',
    sensitivity: label.sensitivity,
  }
}

/** A target admitted and locked in the pipeline's short write transaction. */
export interface EmailSemanticReplacement {
  readonly target: AtomicUnitRecord
  readonly head: AtomicUnitHeadRecord
  readonly verdict: KnowledgeReplacementVerdict
  readonly incomingSourceAt?: Date
  readonly crossHead?: boolean
}

/** An update keeps the target's assertion kind, but never coerces the incoming value. */
export function normalizeEmailUpdateCandidate(
  candidate: AtomicUnitCandidateV1,
  replacement: EmailSemanticReplacement
): AtomicUnitCandidateV1 | undefined {
  const target = replacement.target
  const label = getAtomicLabelDefinition(target.labelKey, target.labelSchemaVersion)
  if (!label || !EMAIL_SEMANTIC_LABEL_KEY_SET.has(label.key) ||
      !label.value_schema.safeParse(candidate.meaning.value).success) return undefined
  const normalized = AtomicUnitCandidateV1Schema.safeParse({
    ...candidate,
    meaning: {
      ...candidate.meaning,
      label: { key: target.labelKey, version: target.labelSchemaVersion },
      unit_type: target.unitType,
      qualifiers: target.qualifiers,
    },
  })
  return normalized.success ? normalized.data : undefined
}

/** Preserve the saved meaning for same_as; only the new mail's lineage is appended. */
export function mergeEmailSameAsRecord(
  candidate: AtomicUnitCandidateRecord, replacement?: EmailSemanticReplacement
): AtomicUnitCandidateRecord {
  if (replacement?.verdict.action !== 'confirm') return candidate
  const target = replacement.target
  return { ...candidate,
    semanticFingerprint: target.semanticFingerprint, canonicalMeaningHash: target.canonicalMeaningHash,
    subject: target.subject, primaryScope: target.primaryScope, unitType: target.unitType,
    labelKey: target.labelKey, labelSchemaVersion: target.labelSchemaVersion,
    valueType: target.valueType, value: target.value, valueObjectRef: target.valueObjectRef,
    qualifierSchemaVersion: target.qualifierSchemaVersion, qualifiers: target.qualifiers,
    assertionGroupId: target.assertionGroupId, conditionGroupId: target.conditionGroupId,
    observedAt: target.observedAt, validFrom: target.validFrom, validUntil: target.validUntil,
    fingerprintContractVersion: target.fingerprintContractVersion,
  }
}

export async function createEmailSemanticRegistryResolution(
  fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints'],
  candidate: AtomicUnitCandidateRecord,
  replacement?: EmailSemanticReplacement
): Promise<AtomicUnitRegistryResolution> {
  const label = getAtomicLabelDefinition(candidate.labelKey, candidate.labelSchemaVersion)
  if (
    !label ||
    !EMAIL_SEMANTIC_LABEL_KEY_SET.has(label.key) ||
    label.persistence_policy !== 'scoped' ||
    (label.cardinality.kind !== 'multi_current' && label.cardinality.kind !== 'historical_event')
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_REGISTRY_MISMATCH')
  }
  const rawCardinalityKey =
    label.cardinality.kind === 'historical_event'
      ? undefined
      : `value:${JSON.stringify(candidate.value)}`
  // The AU4 read schema bounds a stored head's cardinality_key at 300 characters
  // (AtomicContextService); an unbounded raw value would make every head of the surrounding
  // scope unreadable (measured live 2026-09-02: three long v2 statements made
  // the Nora participant-thread read throw). Long values keep a deterministic hashed key.
  const cardinalityKey =
    rawCardinalityKey && rawCardinalityKey.length > 300
      ? `value:sha256:${createHash('sha256').update(rawCardinalityKey).digest('hex')}`
      : rawCardinalityKey
  const scopeClass = candidate.primaryScope.objectType === 'email_message' ? 'message' : 'thread'
  if (
    candidate.primaryScope.objectType !== 'email_message' &&
    candidate.primaryScope.objectType !== 'email_thread'
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_SCOPE_MISMATCH')
  }
  const key = cardinalityKey ?? `historical:${candidate.semanticFingerprint}`
  const [head, dependency] = await Promise.all([
    fingerprints.headKey({
      tenantId: candidate.tenantId,
      workspaceKey: candidate.workspaceKey,
      subject: logicalObjectRef(candidate.tenantId, candidate.subject),
      primaryScope: {
        class: scopeClass,
        ref: logicalObjectRef(candidate.tenantId, candidate.primaryScope),
      },
      labelKey: candidate.labelKey,
      labelSemanticMajorVersion: candidate.labelSchemaVersion,
      cardinalityKey: key,
    }),
    fingerprints.cardinalityKeyHash(
      candidate.tenantId,
      `projection.email.${candidate.labelKey}`,
      key
    ),
  ])
  return {
    labelMajorVersion: candidate.labelSchemaVersion,
    cardinality: label.cardinality.kind,
    cardinalityKey,
    targetHeadKeyHash: head.value,
    ...(replacement && !replacement.crossHead && ['confirm', 'supersede', 'contest', 'preserve'].includes(replacement.verdict.action)
      ? { targetHeadKeyHash: replacement.head.key.headKeyHash, cardinalityKey: replacement.head.key.cardinalityKey } : {}),
    projectionDependencyKeyHashes: [dependency.value],
    authorityPolicyVersion: 'email-semantic-v1@1',
    labelPolicyVersion: `atomic-label-registry@1:${label.key}@${label.version}`,
    retentionClass: 'thread_session',
    sensitivity: label.sensitivity,
  }
}

export function validateEmailVisualAtCommit(
  candidate: AtomicUnitCandidateRecord,
  registry: AtomicUnitRegistryResolution
) {
  const policy = candidate.inheritedPolicy
  const expectedValue = ALLOWED_POSITIVE_VISUAL_VALUES.get(candidate.labelKey)
  const value = asRecord(candidate.value)
  const evidencePolicy = asRecord(candidate.evidence[0]?.policySnapshot)
  const eligible = Boolean(
    expectedValue &&
    candidate.labelSchemaVersion === 1 &&
    value?.type === 'enum' &&
    value.value === expectedValue &&
    candidate.subject.objectType === 'asset_version' &&
    candidate.primaryScope.objectRefId === candidate.subject.objectRefId &&
    candidate.sources.length === 1 &&
    candidate.sources[0]?.object.objectType === 'email_attachment' &&
    candidate.evidence.length === 1 &&
    candidate.evidence[0]?.object.objectType === 'asset_version' &&
    candidate.evidence[0]?.locatorType === 'document_page' &&
    candidate.evidence[0]?.role === 'visual_confirmation' &&
    evidencePolicy?.kind === 'current_visual_page' &&
    evidencePolicy.visual_status === expectedValue &&
    candidate.extractorKind === 'deterministic' &&
    candidate.extractorVersion === EMAIL_VISUAL_PRODUCER_VERSION &&
    candidate.persistenceIntent === 'object_scoped' &&
    candidate.proposalReasonCode === 'deterministic_extraction' &&
    policy.schema === 'sara.email-atomic-unit-materialization-policy.v1' &&
    policy.producer_key === EMAIL_VISUAL_PRODUCER_KEY &&
    policy.producer_version === EMAIL_VISUAL_PRODUCER_VERSION &&
    registry.authorityPolicyVersion === 'visual-observation-v1@1'
  )
  return {
    eligible,
    disposition: eligible ? undefined : ('rejected' as const),
    reasonCode: eligible
      ? 'EMAIL_CURRENT_VISUAL_EVIDENCE_CONFIRMED'
      : 'EMAIL_VISUAL_CONTRACT_STALE',
  }
}

export function resolveEmailVisualAuthority(
  candidate: AtomicUnitCandidateRecord
): AtomicUnitAuthorityDecision {
  return {
    activation: 'activate',
    headAction: 'select',
    strictWinner: true,
    reasonCodes: ['EMAIL_CURRENT_VISUAL_EVIDENCE_CONFIRMED'],
    authorityClass: 'source_explicit',
    supportState: candidate.supportProposal,
    confirmationState: 'system_confirmed',
    confidenceKind: 'deterministic',
    limitations: [],
  }
}

export function validateEmailSemanticAtCommit(
  candidate: AtomicUnitCandidateRecord,
  registry: AtomicUnitRegistryResolution
) {
  const label = getAtomicLabelDefinition(candidate.labelKey, candidate.labelSchemaVersion)
  const policy = asRecord(candidate.inheritedPolicy)
  const confidence = asRecord(policy?.extraction_confidence)
  const limitationCodes = readEmailSemanticLimitationCodes(candidate.limitations)
  const sourceFamily =
    policy?.source_family === 'email_message' || policy?.source_family === 'email_thread'
      ? policy.source_family
      : null
  const expectedPrompt = sourceFamily
    ? EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[sourceFamily]
    : null
  const eligible = Boolean(
    label &&
    EMAIL_SEMANTIC_LABEL_KEY_SET.has(label.key) &&
    label.persistence_policy === 'scoped' &&
    candidate.extractorKind === 'model' &&
    candidate.modelProvider &&
    candidate.modelName &&
    expectedPrompt &&
    candidate.promptVersion === expectedPrompt &&
    candidate.extractorVersion === expectedPrompt &&
    candidate.originRunId &&
    candidate.originTurnId &&
    candidate.terminalArtifact &&
    candidate.originFence.originRunId === candidate.originRunId &&
    candidate.originFence.terminalArtifactId === candidate.terminalArtifact.objectRefId &&
    candidate.persistenceIntent === 'object_scoped' &&
    candidate.proposalReasonCode === 'model_extraction' &&
    candidate.supportProposal === 'supported' &&
    candidate.sources.length > 0 &&
    candidate.sources.every(
      (source) => source.object.objectType === 'email_message' && source.role === 'derivation'
    ) &&
    candidate.evidence.length > 0 &&
    candidate.evidence.every(
      (evidence) =>
        evidence.object.objectType === 'email_message' &&
        (evidence.locatorType === 'text_span' ||
          (evidence.locatorType === 'structured_field' &&
            isSubjectFieldLocator(evidence.locator))) &&
        evidence.role === 'supporting'
    ) &&
    limitationCodes.every((code) => EMAIL_SEMANTIC_LIMITATION_CODES.has(code)) &&
    new Set(limitationCodes).size === limitationCodes.length &&
    policy?.schema === 'sara.email-atomic-unit-materialization-policy.v1' &&
    sourceFamily &&
    policy.producer_key === EMAIL_SEMANTIC_PRODUCER_KEY &&
    policy.producer_version === candidate.extractorVersion &&
    confidence?.kind === 'model_self_assessment' &&
    registry.cardinality === label.cardinality.kind &&
    (label.cardinality.kind === 'historical_event'
      ? registry.cardinalityKey === undefined
      : typeof registry.cardinalityKey === 'string' && registry.cardinalityKey.length > 0) &&
    registry.authorityPolicyVersion === 'email-semantic-v1@1' &&
    registry.labelPolicyVersion ===
      `atomic-label-registry@1:${candidate.labelKey}@${candidate.labelSchemaVersion}` &&
    registry.retentionClass === 'thread_session' &&
    registry.sensitivity === label.sensitivity
  )
  return {
    eligible,
    disposition: eligible ? undefined : ('rejected' as const),
    reasonCode: eligible
      ? 'EMAIL_SEMANTIC_SOURCE_EVIDENCE_CONFIRMED'
      : 'EMAIL_SEMANTIC_CONTRACT_STALE',
  }
}

function readEmailSemanticLimitationCodes(limitations: AtomicUnitCandidateRecord['limitations']) {
  const items = asRecord(limitations)?.items
  return Array.isArray(items) ? items.map((item) => asRecord(item)?.code) : []
}

export function resolveEmailSemanticAuthority(
  candidate: Pick<AtomicUnitCandidateRecord, 'labelKey' | 'labelSchemaVersion' | 'supportProposal' | 'limitations'>,
  replacement?: EmailSemanticReplacement
): AtomicUnitAuthorityDecision {
  const label = getAtomicLabelDefinition(candidate.labelKey, candidate.labelSchemaVersion)
  if (!label || !EMAIL_SEMANTIC_LABEL_KEY_SET.has(label.key)) {
    throw new Error('EMAIL_ATOMIC_UNIT_SEMANTIC_LABEL_MISMATCH')
  }
  const dateUncertain = readEmailSemanticLimitationCodes(candidate.limitations).includes('date_uncertain')
  const decision: AtomicUnitAuthorityDecision = {
    activation: 'activate',
    headAction: label.cardinality.kind === 'historical_event' ? 'historical_only' : 'select',
    strictWinner: false,
    reasonCodes: ['EMAIL_SEMANTIC_SOURCE_EVIDENCE_CONFIRMED'],
    authorityClass: 'source_explicit',
    supportState: candidate.supportProposal,
    confirmationState: dateUncertain ? 'unreviewed' : 'system_confirmed',
    confidenceKind: 'model_self_assessment',
    limitations: dateUncertain ? ['date_uncertain'] : [],
  }
  if (!replacement) return decision
  const { verdict, target, head, incomingSourceAt } = replacement
  const base = { ...decision, strictWinner: verdict.strictWinner,
    reasonCodes: [verdict.transition === 'source_update' ? 'source_update' : verdict.reasonCode],
    limitations: verdict.reasonCode === 'POSSIBLY_OUTDATED'
      ? [...decision.limitations, 'POSSIBLY_OUTDATED'] : decision.limitations,
  }
  if (replacement.crossHead && verdict.action === 'supersede')
    return { ...base, referencedSupersession: { target, head, verdict,
      effectiveAt: verdict.validFrom ? new Date(verdict.validFrom) : incomingSourceAt } }
  if (verdict.action === 'supersede') return { ...base, headAction: 'supersede',
    supersessionTransition: 'source_update',
    supersessionEffectiveAt: verdict.validFrom ? new Date(verdict.validFrom) : incomingSourceAt }
  if (verdict.action === 'contest') return { ...base, headAction: 'contest',
    contradictionGroupId: stableOperationId('email-atomic-unit-contradiction-group-v1', {
      tenantId: target.tenantId, headKeyHash: head.key.headKeyHash, targetUnitId: target.id,
    }) }
  if (verdict.action === 'preserve') return { ...base, headAction: 'preserve' }
  if (verdict.action === 'confirm') return { ...base,
    authorityClass: verdict.authorityClass as AtomicUnitAuthorityDecision['authorityClass'] }
  return base
}

export function requiredEmailCandidateObservedAt(candidate: AtomicUnitCandidateV1): string {
  if (!candidate.meaning.observed_at) throw new Error('EMAIL_ATOMIC_UNIT_OBSERVED_AT_MISSING')
  const observations = [
    candidate.meaning.observed_at,
    ...candidate.source_refs.map((ref) => ref.observed_at),
    ...candidate.evidence_refs.map((ref) => ref.observed_at),
    ...candidate.contradiction_refs.map((ref) => ref.observed_at),
  ].map((observedAt) => {
    if (!observedAt || !Number.isFinite(Date.parse(observedAt))) {
      throw new Error('EMAIL_ATOMIC_UNIT_OBSERVED_AT_MISSING')
    }
    return observedAt
  })
  return new Date(
    Math.max(...observations.map((observedAt) => Date.parse(observedAt)))
  ).toISOString()
}

export function contentSafeEmailGovernanceReason(error: unknown): string {
  return error instanceof Error && /^[A-Z0-9_:.-]{1,160}$/.test(error.message)
    ? error.message
    : 'EMAIL_ATOMIC_UNIT_GOVERNANCE_REJECTED'
}

function assertPreparedVisualContract(input: {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly envelope: EmailExtractionCandidate
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly candidate: AtomicUnitCandidateV1
}): void {
  const generation = input.claim.sourceGeneration
  if (generation.sourceFamily !== 'email_attachment') {
    throw new Error('EMAIL_ATOMIC_UNIT_ATTACHMENT_SOURCE_REQUIRED')
  }
  if (input.envelope.subjectResolution !== null || input.envelope.companySubjectResolution) {
    throw new Error('EMAIL_ATOMIC_UNIT_CONTACT_SUBJECT_FORBIDDEN')
  }
  if (input.envelope.evidence.length !== 1 || input.envelope.evidence[0]?.kind !== 'page') {
    throw new Error('EMAIL_ATOMIC_UNIT_SINGLE_PAGE_EVIDENCE_REQUIRED')
  }
  const page = input.envelope.evidence[0]
  const currentPages = input.preparedSource.context.metadata.current_visual_pages
  const requiredVisualStatus = ALLOWED_POSITIVE_VISUAL_VALUES.get(input.candidate.meaning.label.key)
  const currentPage = Array.isArray(currentPages)
    ? currentPages.find((candidate) => {
        const record = asRecord(candidate)
        return (
          record?.page_id === page.pageRef.object_id &&
          record.status === requiredVisualStatus &&
          (record.scope === 'page' || record.scope === 'document_version') &&
          record.source_hash === page.textHash
        )
      })
    : undefined
  if (
    page.assetVersionRef.object_id !== generation.assetVersionObjectId ||
    input.preparedSource.context.metadata.asset_version_id !== generation.assetVersionObjectId ||
    !currentPage
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_PAGE_FENCE_MISMATCH')
  }
  const participantRefs = new Set(
    input.preparedSource.context.participants.map((participant) => participant.sourceParticipantRef)
  )
  if (
    !participantRefs.has(input.envelope.authorship.sourceActorRef) ||
    (input.envelope.authorship.attributedParticipantRef !== null &&
      !participantRefs.has(input.envelope.authorship.attributedParticipantRef))
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_AUTHORSHIP_UNRESOLVED')
  }
  if (
    page.attachmentRef.object_id !== generation.sourceObjectId ||
    input.candidate.tenant_id !== generation.tenantId
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_SOURCE_IDENTITY_MISMATCH')
  }
  assertRawVisualCandidate(
    generation.sourceObjectId,
    generation.assetVersionObjectId,
    input.candidate
  )
}

function assertPreparedSemanticContract(input: {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly envelope: EmailExtractionCandidate
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly candidate: AtomicUnitCandidateV1
}): void {
  if (input.envelope.authorship.kind !== 'authored') {
    throw new Error('EMAIL_ATOMIC_UNIT_AUTHORED_SOURCE_REQUIRED')
  }
  const spans = input.envelope.evidence.filter(
    (evidence) => evidence.kind === 'text_span' || evidence.kind === 'message_field'
  )
  if (spans.length === 0 || spans.length !== input.envelope.evidence.length) {
    throw new Error('EMAIL_ATOMIC_UNIT_CLEAN_TEXT_SPAN_REQUIRED')
  }
  for (const span of spans) {
    if (span.kind === 'message_field') {
      const basis = input.preparedSource.evidenceBases.find(
        (candidate) =>
          candidate.evidence.kind === 'message_field' &&
          candidate.evidence.messageRef.tenant_id === span.messageRef.tenant_id &&
          candidate.evidence.messageRef.object_id === span.messageRef.object_id &&
          candidate.evidence.fieldName === span.fieldName &&
          candidate.evidence.fieldHash === span.fieldHash &&
          candidate.evidence.sourceHash === span.sourceHash
      )
      if (
        !basis ||
        basis.authorship.kind !== 'authored' ||
        typeof basis.promptText !== 'string' ||
        createHash('sha256').update(basis.promptText).digest('hex') !== span.fieldHash
      ) {
        throw new Error('EMAIL_EVIDENCE_SUBJECT_FIELD_INVALID')
      }
      continue
    }
    const basis = input.preparedSource.evidenceBases.find(
      (candidate) =>
        candidate.evidence.kind === 'text_span' &&
        candidate.evidence.messageRef.object_id === span.messageRef.object_id &&
        candidate.evidence.segmentRef.object_id === span.segmentRef.object_id &&
        candidate.evidence.startOffset === span.startOffset &&
        candidate.evidence.endOffset === span.endOffset &&
        candidate.evidence.sourceHash === span.sourceHash
    )
    if (!basis || !isEmailSemanticTextEvidenceBasis(basis) || basis.authorship.kind !== 'authored') {
      throw new Error('EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN')
    }
    if (basis.coordinateSpace==='speaker_view' && !input.preparedSource.context.participants.some(participant=>
      participant.sourceParticipantRef===basis.authorship.sourceActorRef && participant.addressNorm===basis.speaker?.authorEmail?.trim().toLowerCase()))
      throw new Error('EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH')
  }
  const company = input.envelope.companySubjectResolution
  if (
    company &&
    !spans.some((span) =>
      input.preparedSource.evidenceBases.some(
        (basis) =>
          basis.authorship.kind === 'authored' &&
          'messageRef' in basis.evidence &&
          basis.evidence.kind === span.kind &&
          basis.evidence.messageRef.object_id === span.messageRef.object_id &&
          basis.evidence.sourceHash === span.sourceHash &&
          basis.promptText?.includes(company.sourceName)
      )
    )
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_COMPANY_SOURCE_LITERAL_MISSING')
  }
  assertSemanticEmailCandidate(input.claim, input.envelope, input.candidate)
}

function assertRawVisualCandidate(
  sourceObjectId: string,
  assetVersionId: string,
  candidate: AtomicUnitCandidateV1
): void {
  const allowedValue = ALLOWED_POSITIVE_VISUAL_VALUES.get(candidate.meaning.label.key)
  if (
    !allowedValue ||
    candidate.meaning.label.version !== 1 ||
    candidate.meaning.value.type !== 'enum' ||
    candidate.meaning.value.value !== allowedValue ||
    candidate.meaning.subject.object_type !== 'asset_version' ||
    candidate.meaning.subject.object_id !== assetVersionId ||
    candidate.meaning.unit_type !== 'observation' ||
    candidate.meaning.qualifiers.schema_id !== 'empty.v1' ||
    candidate.meaning.qualifiers.schema_version !== 1 ||
    Object.keys(candidate.meaning.qualifiers.fields).length !== 0 ||
    candidate.meaning.assertion_group_id !== undefined ||
    candidate.meaning.condition !== undefined ||
    candidate.meaning.valid_time !== undefined ||
    candidate.scopes.primary.class !== 'object' ||
    candidate.scopes.primary.ref.object_type !== 'asset_version' ||
    candidate.scopes.primary.ref.object_id !== assetVersionId ||
    candidate.scopes.additional.length !== 0 ||
    candidate.source_refs.length !== 1 ||
    candidate.source_refs[0]?.object.object_type !== 'email_attachment' ||
    candidate.source_refs[0]?.object.object_id !== sourceObjectId ||
    candidate.source_refs[0]?.locator.type !== 'whole_object' ||
    candidate.evidence_refs.length !== 1 ||
    candidate.evidence_refs[0]?.object.object_type !== 'asset_version' ||
    candidate.evidence_refs[0]?.object.object_id !== assetVersionId ||
    candidate.evidence_refs[0]?.locator.type !== 'document_page' ||
    candidate.contradiction_refs.length !== 0 ||
    candidate.proposed_support !== 'supported' ||
    candidate.confidence.kind !== 'deterministic' ||
    candidate.confidence.value !== undefined ||
    candidate.confidence.calibration_ref !== undefined ||
    candidate.persistence_intent !== 'object_scoped' ||
    candidate.origin.kind !== 'deterministic' ||
    candidate.origin.key !== EMAIL_VISUAL_PRODUCER_KEY ||
    candidate.origin.version !== EMAIL_VISUAL_PRODUCER_VERSION ||
    candidate.origin.model_provider !== undefined ||
    candidate.origin.model_name !== undefined ||
    candidate.origin.prompt_version !== undefined ||
    candidate.origin_run !== undefined ||
    candidate.origin_turn !== undefined ||
    candidate.terminal_artifact !== undefined ||
    candidate.reason_code !== 'deterministic_extraction' ||
    candidate.limitations.length !== 0
  ) {
    throw new Error('EMAIL_ATOMIC_UNIT_VISUAL_CONTRACT_REJECTED')
  }
}

function logicalObjectRef(tenantId: string, ref: AtomicObjectRef): ObjectRef {
  return { tenant_id: tenantId, object_type: ref.objectType, object_id: ref.objectId }
}

function isSubjectFieldLocator(value: unknown): boolean {
  const locator = asRecord(value)
  return (
    locator?.type === 'structured_field' &&
    Array.isArray(locator.field_path) &&
    locator.field_path.length === 1 &&
    locator.field_path[0] === 'subject'
  )
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
