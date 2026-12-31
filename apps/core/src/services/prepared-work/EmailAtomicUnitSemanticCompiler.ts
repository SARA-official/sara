import { emptyEmailReplacementCandidates, type EmailReplacementCandidates } from './EmailAtomicUnitReplacementCandidates'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { getAtomicLabelDefinition } from '../atomic-units/AtomicLabelRegistry'
import { stableOperationId } from '../atomic-units/AtomicUnitStore'
import {
  AtomicUnitCandidateV1Schema,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
} from '../atomic-units/AtomicUnitTypes'
import { EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY } from '../atomic-units/EmailAtomicUnitMaterializationContract'
import { EmailAtomicUnitEvidenceMapper } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import {
  EmailExtractionCandidateSchema,
  type EmailExtractionCandidate,
  type EmailReplacementProposal,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { compileWholeDayValidityWindow } from './AtomicUnitValidityWindow'
import { EMAIL_SEMANTIC_PRODUCER_KEY } from './GovernedEmailAtomicUnitPolicy'
import type { EmailAtomicUnitProviderArtifactProvenance } from './KyselyEmailAtomicUnitProviderArtifactRepository'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { isEmailContactKnowledgeLabel } from './EmailAtomicUnitSemanticEnvelope'
import type {
  EmailAtomicUnitSemanticEnvelope,
  EmailAtomicUnitSemanticProposal,
  EmailSemanticLabel,
} from './EmailAtomicUnitSemanticEnvelope'

export type EmailAtomicUnitSemanticAbstentionCode =
  | 'EMAIL_EXTRACTION_SENSITIVE_BASIS'
  | 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'
  | 'EMAIL_EXTRACTION_QUOTED_ATTRIBUTION'
  | 'EMAIL_EXTRACTION_FORWARDED_ATTRIBUTION'
  | 'EMAIL_EXTRACTION_BOILERPLATE_ATTRIBUTION'
  | 'EMAIL_EXTRACTION_THIRD_PARTY_ATTRIBUTION'
  | 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS'
  | 'EMAIL_EXTRACTION_THREAD_UNGROUNDED'
  | 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID'
  | 'EMAIL_EXTRACTION_LABEL_NOT_ELIGIBLE'
  | 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID'
  | 'EMAIL_EXTRACTION_TERMINAL_PROVENANCE_UNAVAILABLE'

type CompilableEmailProposal = EmailAtomicUnitSemanticProposal & EmailReplacementProposal & {
  readonly dateUncertain?: boolean
}

export type CompileEmailAtomicUnitSemanticProposalResult =
  | { readonly status: 'candidate'; readonly envelope: EmailExtractionCandidate }
  | { readonly status: 'abstained'; readonly code: EmailAtomicUnitSemanticAbstentionCode }

export interface CompileEmailAtomicUnitSemanticResult {
  readonly candidates: readonly EmailExtractionCandidate[]
  /** Per-proposal skip codes for proposals that did not compile; content-safe. */
  readonly skippedCodes: readonly EmailAtomicUnitSemanticAbstentionCode[]
}

/**
 * Compiles every proposal of one extraction envelope independently (prompt v2 emits work-state
 * AND person-knowledge statements from the same mail). A proposal that fails its own fence is
 * skipped with its code instead of discarding the siblings — nothing eligible is withheld because
 * an ineligible neighbor existed.
 */
export function compileEmailAtomicUnitSemanticCandidates(input: {
  readonly replacementCandidates?: EmailReplacementCandidates
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly modelEnvelope: Omit<EmailAtomicUnitSemanticEnvelope, 'proposals'> & {
    readonly proposals: readonly CompilableEmailProposal[]
  }
  readonly provider: string
  readonly model: string
  readonly provenance: EmailAtomicUnitProviderArtifactProvenance
}): CompileEmailAtomicUnitSemanticResult {
  if (input.claim.sourceGeneration.sourceFamily === 'email_attachment') {
    return { candidates: [], skippedCodes: ['EMAIL_EXTRACTION_LABEL_NOT_ELIGIBLE'] }
  }
  if (input.modelEnvelope.abstain || input.modelEnvelope.proposals.length === 0) {
    return { candidates: [], skippedCodes: ['EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'] }
  }
  const candidates: EmailExtractionCandidate[] = []
  const skippedCodes: EmailAtomicUnitSemanticAbstentionCode[] = []
  for (const proposal of input.modelEnvelope.proposals) {
    const compiled = compileEmailAtomicUnitSemanticProposal({
      replacementCandidates: input.replacementCandidates,
      claim: input.claim,
      preparedSource: input.preparedSource,
      proposal,
      provider: input.provider,
      model: input.model,
      provenance: input.provenance,
    })
    if (compiled.status === 'candidate') candidates.push(compiled.envelope)
    else skippedCodes.push(compiled.code)
  }
  return { candidates, skippedCodes }
}

export function compileEmailAtomicUnitSemanticProposal(input: {
  readonly replacementCandidates?: EmailReplacementCandidates
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly preparedSource: PreparedEmailMaterializationSource
  readonly proposal: CompilableEmailProposal
  readonly provider: string
  readonly model: string
  readonly provenance: EmailAtomicUnitProviderArtifactProvenance
}): CompileEmailAtomicUnitSemanticProposalResult {
  const generation = input.claim.sourceGeneration
  if (generation.sourceFamily === 'email_attachment') {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_LABEL_NOT_ELIGIBLE' }
  }
  const proposal = input.proposal
  const attributionCode = attributionAbstention(proposal.attribution)
  if (attributionCode) return { status: 'abstained', code: attributionCode }
  const basis = input.preparedSource.evidenceBases[proposal.basis_index]
  if (!basis || (basis.evidence.kind !== 'text_span' && basis.evidence.kind !== 'message_field')) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' }
  }
  const evidence = basis.evidence
  if (basis.authorship.kind !== 'authored') {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS' }
  }
  if (basis.sensitivity !== 'normal') {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' }
  }
  if (!basis.observedAt) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' }
  }
  const definition = getAtomicLabelDefinition(proposal.label_key, 1)
  const unitType = definition?.allowed_unit_types[0]
  if (!definition || !unitType) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_LABEL_NOT_ELIGIBLE' }
  }
  const selected = proposal.subject_selection
  if (selected.kind === 'plausible' && selected.candidate_indexes.length !== 1) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID' }
  }
  // Named thread/company subjects do not select a participant. A company name remains a source
  // hint until the canonical resolver runs inside the materialization transaction.
  const participant =
    selected.kind === 'thread' || selected.kind === 'company'
      ? null
      : selected.kind === 'plausible'
        ? input.preparedSource.context.participants[selected.candidate_indexes[0]!]
        : input.preparedSource.context.participants.find(
            (candidate) => candidate.sourceParticipantRef === basis.authorship.sourceActorRef
          )
  if (selected.kind !== 'thread' && selected.kind !== 'company' && !participant) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID' }
  }
  if (
    !input.provenance.originRun ||
    !input.provenance.originTurn ||
    !input.provenance.terminalArtifact
  ) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_TERMINAL_PROVENANCE_UNAVAILABLE' }
  }

  const subject = {
    tenant_id: generation.tenantId,
    object_type: 'email_thread' as const,
    object_id:
      generation.sourceFamily === 'email_message'
        ? generation.threadObjectId
        : generation.sourceObjectId,
  }
  const scopeRef = {
    tenant_id: generation.tenantId,
    object_type: generation.sourceFamily,
    object_id: generation.sourceObjectId,
  }
  const promptVersion =
    EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[generation.sourceFamily]
  const visibilityScope = generation.scopeKind === 'tenant' ? 'tenant' : 'scope'
  const sourceVersion = basis.sourceVersions.find(
    (version) =>
      version.object.object_type === 'email_message' &&
      version.object.object_id === evidence.messageRef.object_id
  )?.sourceVersion
  if (!sourceVersion) {
    return { status: 'abstained', code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' }
  }
  const sourceRef: AtomicEvidenceRefV1 = {
    object: evidence.messageRef,
    source_version: sourceVersion,
    source_hash: evidence.sourceHash,
    locator: { type: 'whole_object' },
    role: 'contextual',
    observed_at: basis.observedAt,
    visibility_scope: visibilityScope,
    sensitivity: basis.sensitivity,
    trust_tier: 'connected_provider',
    allowed_use: ['candidate_generation', 'audit'],
  }
  const evidenceRef: AtomicEvidenceRefV1 = {
    ...sourceRef,
    ...(proposal.source_span?.quote || basis.promptText
      ? { quote: redactSensitiveText(proposal.source_span?.quote ?? basis.promptText!) } : {}),
    locator:
      evidence.kind === 'message_field'
        ? { type: 'structured_field', field_path: [evidence.fieldName] }
        : {
            type: 'text_span',
            segment_ref: evidence.segmentRef,
            start_offset: evidence.startOffset,
            end_offset: evidence.endOffset,
          },
    role: 'supporting',
  }
  const identity = proposal.source_span
    ? {
        prepared_job_id: input.claim.preparedJobId,
        source_hash: generation.sourceHash,
        source_version: generation.sourceVersion,
        processing_revision: generation.processingRevision,
        ...(evidence.kind === 'message_field'
          ? {
              message_ref: evidence.messageRef,
              field_path: [evidence.fieldName],
              field_hash: evidence.fieldHash,
            }
          : { segment_ref: evidence.segmentRef }),
        // JavaScript/source preparation offsets are UTF-16 code units, not encoded bytes.
        source_start: proposal.source_span.start,
        source_end: proposal.source_span.end,
        label: proposal.label_key,
        summary: proposal.summary,
      }
    : {
        prepared_job_id: input.claim.preparedJobId,
        basis_index: proposal.basis_index,
        label: proposal.label_key,
        summary: proposal.summary,
      }
  const companyName =
    selected.kind === 'company' && basis.promptText?.includes(selected.subject_name)
      ? selected.subject_name
      : null
  const subjectIdentity = selected.kind === 'company' ? { company_source_name: companyName } : {}
  const limitations: AtomicUnitCandidateV1['limitations'] = []
  if (selected.kind === 'company' && !companyName) {
    limitations.push({ code: 'identity_ambiguous', detail: 'Der genannte Firmenname ist im Quelltext nicht wörtlich belegt.' })
  }
  if (proposal.dateUncertain) {
    limitations.push({ code: 'date_uncertain', detail: 'A validity date for a past statement is later than the mail send date.' })
  }
  const candidate = AtomicUnitCandidateV1Schema.parse({
    id: stableOperationId('email-semantic-compiler-candidate-v1', {
      ...identity,
      ...subjectIdentity,
    }),
    tenant_id: generation.tenantId,
    state: 'pending',
    meaning: {
      subject,
      label: { key: proposal.label_key, version: 1 },
      unit_type: unitType,
      value: compiledValue(proposal.label_key, proposal.summary),
      qualifiers: compiledQualifiers(proposal, participant),
      observed_at: basis.observedAt,
      ...compileWholeDayValidityWindow(proposal),
    },
    scopes: {
      primary: {
        class: generation.sourceFamily === 'email_message' ? 'message' : 'thread',
        ref: scopeRef,
      },
      additional: [],
    },
    source_refs: [sourceRef],
    evidence_refs: [evidenceRef],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: proposal.confidence },
    persistence_intent: 'object_scoped',
    origin: {
      kind: 'model',
      key: EMAIL_SEMANTIC_PRODUCER_KEY,
      version: promptVersion,
      model_provider: input.provider,
      model_name: input.model,
      prompt_version: promptVersion,
    },
    origin_run: input.provenance.originRun,
    origin_turn: input.provenance.originTurn,
    terminal_artifact: input.provenance.terminalArtifact,
    semantic_fingerprint: '0'.repeat(64),
    idempotency_key: `email-semantic:${stableOperationId('email-semantic-compiler-idempotency-v1', { ...identity, ...subjectIdentity })}`,
    reason_code: 'model_extraction',
    limitations,
  })
  const offered = input.replacementCandidates ?? emptyEmailReplacementCandidates(input.claim)
  // A model may choose only from this invocation's server-owned map. Invalid refs never
  // discard a supported statement; they merely remove its proposed replacement relation.
  const sameBoundary = offered.tenant_id === generation.tenantId && offered.workspace_key === generation.workspaceKey
  const proposedRelation = proposal.relation === 'new' ? undefined : proposal.relation
  const target = sameBoundary && proposedRelation
    ? offered.candidates.find(candidate => candidate.ref === proposal.candidate_ref) : undefined
  const validOffered = sameBoundary ? offered : emptyEmailReplacementCandidates(input.claim)
  const envelope = EmailExtractionCandidateSchema.parse({
    relation: target ? proposal.relation : 'new',
    ...(target ? { target_unit_id: target.unit_id } : {}),
    ...(!target && proposedRelation ? {
      replacement_diagnostic: {
        relation: proposedRelation,
        code: proposal.candidate_ref ? 'target_not_offered' : 'no_target',
      },
    } : {}),
    offered_unit_ids: validOffered.candidates.map(candidate => candidate.unit_id),
    candidates_offered: validOffered.candidates_offered,
    candidates_total: validOffered.candidates_total,
    schema: 'sara.email-extraction-candidate.v1',
    candidate,
    sourceGeneration: generation,
    evidence: [evidence],
    authorship: basis.authorship,
    // `thread` selection has no participant to attribute; the pipeline's contact attribution is
    // skipped and the unit stays honestly thread-bound.
    subjectResolution: participant
      ? { kind: 'unresolved', sourceParticipantRef: participant.sourceParticipantRef }
      : null,
    ...(companyName
      ? { companySubjectResolution: { sourceName: companyName, companyId: null } }
      : {}),
    independenceGroupId: input.preparedSource.expectedIndependenceGroupId,
    admissionPolicyRevision: generation.admissionPolicyRevision,
    admissionPolicyHash: generation.admissionPolicyHash,
  })
  return {
    status: 'candidate',
    envelope: new EmailAtomicUnitEvidenceMapper().map({
      envelope,
      bases: input.preparedSource.evidenceBases,
      expectedIndependenceGroupId: input.preparedSource.expectedIndependenceGroupId,
    }),
  }
}

function attributionAbstention(
  attribution: EmailAtomicUnitSemanticProposal['attribution']
): EmailAtomicUnitSemanticAbstentionCode | null {
  if (attribution === 'sender_explicit') return null
  if (attribution === 'quoted') return 'EMAIL_EXTRACTION_QUOTED_ATTRIBUTION'
  if (attribution === 'forwarded') return 'EMAIL_EXTRACTION_FORWARDED_ATTRIBUTION'
  if (attribution === 'signature_or_footer') return 'EMAIL_EXTRACTION_BOILERPLATE_ATTRIBUTION'
  if (attribution === 'third_party') return 'EMAIL_EXTRACTION_THIRD_PARTY_ATTRIBUTION'
  return 'EMAIL_EXTRACTION_ATTRIBUTION_AMBIGUOUS'
}

/**
 * Qualifiers of one compiled candidate.
 *
 * `person.*` candidates carry the about-subject marker (`person_subject.v1`,
 * owner decision) instead of the empty set. The unit's SUBJECT stays the
 * email thread — rebinding it would remove the unit from the pages that reach it today (measured
 * on, ledger 0844) — so the person the statement is about travels beside the meaning.
 *
 * The marker is only ever what the producer already resolved: the canonical contact `object_ref`
 * when the participant resolved to exactly one, the participant address otherwise, and for a
 * `thread` selection the name the model returned in `subject_name`. Ambiguity is left unstated
 * rather than guessed - a missing field is honest, a wrong contact is not - and nothing here
 * reads the summary prose.
 */
function compiledQualifiers(
  proposal: EmailAtomicUnitSemanticProposal,
  participant:
    | PreparedEmailMaterializationSource['context']['participants'][number]
    | null
    | undefined
) {
  if (proposal.label_key === 'email.pending_action') {
    return { schema_id: 'action.v1' as const, schema_version: 1 as const, fields: {} }
  }
  if (!isEmailContactKnowledgeLabel(proposal.label_key)) {
    return { schema_id: 'empty.v1' as const, schema_version: 1 as const, fields: {} }
  }
  const selection = proposal.subject_selection
  const named = selection.kind === 'thread' || selection.kind === 'company'
  const contactRefIds = named ? [] : (participant?.canonicalContactObjectRefIds ?? [])
  const subjectName = named ? selection.subject_name : participant?.addressNorm
  return {
    schema_id: 'person_subject.v1' as const,
    schema_version: 1 as const,
    fields: {
      binding: named
        ? ('named_unbound' as const)
        : selection.kind === 'plausible'
          ? ('participant' as const)
          : ('author' as const),
      // Exactly one canonical contact, or none: a participant matching two contacts is an
      // unresolved identity, and picking one of them would fabricate the binding.
      ...(contactRefIds.length === 1 ? { subject_object_ref_id: contactRefIds[0]! } : {}),
      ...(subjectName ? { subject_name: subjectName } : {}),
    },
  }
}

function compiledValue(label: EmailSemanticLabel, summary: string) {
  if (label === 'email.confirmed_decision') {
    return { type: 'structured' as const, schema_id: 'decision.v1' as const, fields: { summary } }
  }
  if (label === 'email.commitment') {
    return {
      type: 'structured' as const,
      schema_id: 'commitment.v1' as const,
      fields: { action: summary },
    }
  }
  return { type: 'string' as const, value: summary }
}
