import { redactSensitiveText } from '../../logging/SensitiveLogRedaction'
import {
  evidenceRefAddress,
  type AtomicEvidenceRefV1,
  type ObjectRef,
} from '../../atomic-units/AtomicUnitTypes'
import {
  EmailExtractionCandidateSchema,
  type EmailAuthorship,
  type EmailEvidence,
  type EmailExtractionCandidate,
  type EmailThreadIndependenceGroupId,
} from './EmailSemanticSourceContracts'

export type EmailTextCoordinateSpace = 'clean_body' | 'raw_body' | 'speaker_view'
export type EmailSpeakerSegmentKind = 'own_text' | 'inline_reply' | 'quoted' | 'signature' | 'quoted_signature' | 'quote_header' | 'unattributed_quote' | 'system_banner'
export interface EmailEvidenceSpeaker {
  readonly kind: EmailSpeakerSegmentKind
  readonly authorEmail: string | null
  readonly authorName: string | null
  readonly confidence: 'high' | 'low'
}

export interface EmailEvidenceSourceVersion {
  readonly object: ObjectRef
  readonly sourceVersion: string
}

/**
 * Trusted evidence basis produced from canonical source/preparation records. Extractor output may
 * select one of these bases, but it cannot create offsets, source identities or authorship.
 */
export interface EmailAtomicUnitEvidenceBasis {
  readonly evidence: EmailEvidence
  readonly authorship: EmailAuthorship
  readonly sourceVersions: readonly EmailEvidenceSourceVersion[]
  readonly sensitivity: AtomicEvidenceRefV1['sensitivity']
  /** Canonical prepared text exposed only to the bounded extractor prompt builder. */
  readonly promptText?: string
  readonly coordinateSpace?: EmailTextCoordinateSpace
  readonly observedAt?: string
  readonly speaker?: EmailEvidenceSpeaker
}

/** Legacy clean locators stay valid. New speaker locators require an explicit, safe author
 * segment and UTF-16 segment-relative coordinates; quotes/signatures are context only. */
export function isEmailSpeakerEvidenceBasis(basis: EmailAtomicUnitEvidenceBasis, completeText = true): boolean {
  return basis.evidence.kind === 'text_span' && basis.coordinateSpace === 'speaker_view' &&
    basis.evidence.segmentRef.object_type === 'email_message_segment' &&
    basis.authorship.kind === 'authored' && basis.speaker?.confidence === 'high' &&
    (basis.speaker.kind === 'own_text' || basis.speaker.kind === 'inline_reply') &&
    typeof basis.speaker.authorEmail === 'string' && basis.speaker.authorEmail.trim().includes('@') &&
    typeof basis.promptText === 'string' && basis.promptText.length > 0 &&
    basis.evidence.startOffset === 0 && (!completeText || basis.evidence.endOffset === basis.promptText.length)
}

export function isEmailSemanticTextEvidenceBasis(basis: EmailAtomicUnitEvidenceBasis, completeSpeakerText = true): boolean {
  return basis.evidence.kind === 'text_span' &&
    ((basis.coordinateSpace === 'clean_body' && basis.evidence.segmentRef.object_type === 'source_text_segment') ||
      isEmailSpeakerEvidenceBasis(basis, completeSpeakerText))
}

export interface MapEmailAtomicUnitEvidenceInput {
  readonly envelope: EmailExtractionCandidate
  readonly bases: readonly EmailAtomicUnitEvidenceBasis[]
  readonly expectedIndependenceGroupId: EmailThreadIndependenceGroupId
}

export type EmailAtomicUnitEvidenceMapperErrorCode =
  | 'EMAIL_EVIDENCE_ENVELOPE_INVALID'
  | 'EMAIL_EVIDENCE_INDEPENDENCE_GROUP_MISMATCH'
  | 'EMAIL_EVIDENCE_BASIS_MISSING'
  | 'EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN'
  | 'EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH'
  | 'EMAIL_THREAD_MESSAGE_EVIDENCE_REQUIRED'
  | 'EMAIL_EVIDENCE_SOURCE_VERSION_MISSING'
  | 'EMAIL_EVIDENCE_CROSS_TENANT'

export class EmailAtomicUnitEvidenceMapperError extends Error {
  constructor(readonly code: EmailAtomicUnitEvidenceMapperErrorCode) {
    super(code)
    this.name = 'EmailAtomicUnitEvidenceMapperError'
  }
}

/**
 * Maps exact email evidence into canonical Atomic Unit evidence references. It never translates
 * offsets between body representations and never trusts evidence references emitted by a model.
 */
export class EmailAtomicUnitEvidenceMapper {
  map(input: MapEmailAtomicUnitEvidenceInput): EmailExtractionCandidate {
    const parsed = EmailExtractionCandidateSchema.safeParse(input.envelope)
    if (!parsed.success) {
      throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_ENVELOPE_INVALID')
    }
    const envelope = parsed.data
    if (envelope.independenceGroupId !== input.expectedIndependenceGroupId) {
      throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_INDEPENDENCE_GROUP_MISMATCH')
    }
    if (
      envelope.sourceGeneration.sourceFamily === 'email_thread' &&
      !envelope.evidence.some(
        (evidence) =>
          evidence.kind === 'message' ||
          evidence.kind === 'message_field' ||
          evidence.kind === 'text_span'
      )
    ) {
      throw new EmailAtomicUnitEvidenceMapperError('EMAIL_THREAD_MESSAGE_EVIDENCE_REQUIRED')
    }

    const sourceRefs: AtomicEvidenceRefV1[] = []
    const evidenceRefs: AtomicEvidenceRefV1[] = []
    for (const evidence of envelope.evidence) {
      const basis = input.bases.find((candidate) => evidenceEquals(candidate.evidence, evidence))
      if (!basis) {
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_BASIS_MISSING')
      }
      if (!authorshipEquals(basis.authorship, envelope.authorship)) {
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH')
      }
      if (evidence.kind === 'text_span' && !isEmailSemanticTextEvidenceBasis(basis)) {
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_RAW_BODY_SPAN_FORBIDDEN')
      }
      if (basis.coordinateSpace === 'speaker_view' && evidence.kind === 'text_span' &&
        envelope.sourceGeneration.sourceFamily === 'email_message' &&
        (evidence.messageRef.object_id !== envelope.sourceGeneration.sourceObjectId ||
          basis.authorship.sourceActorRef !== envelope.sourceGeneration.sender.sourceParticipantRef ||
          basis.speaker?.authorEmail?.trim().toLowerCase() !== envelope.sourceGeneration.sender.addressNorm))
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH')
      if (evidence.kind !== 'text_span' && basis.coordinateSpace !== undefined) {
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_BASIS_MISSING')
      }
      if (envelope.authorship.kind !== 'authored' && evidence.kind === 'message') {
        throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_AUTHORSHIP_MISMATCH')
      }
      assertTenantBound(envelope.sourceGeneration.tenantId, evidence)
      const mapped = mapEvidence(
        envelope.sourceGeneration.scopeKind === 'tenant' ? 'tenant' : 'scope',
        evidence,
        basis
      )
      sourceRefs.push(...mapped.sourceRefs)
      evidenceRefs.push(...mapped.evidenceRefs.map((ref) => {
        // Mapping/revalidation rebuilds locator policy. Retain the verified original quote,
        // which is deliberately outside the address hash, across that reconstruction.
        const prior = envelope.candidate.evidence_refs.find((existing) =>
          evidenceRefAddress(existing) === evidenceRefAddress(ref))
        const quote = prior?.quote ?? basis.promptText
        return quote ? { ...ref, quote: redactSensitiveText(quote) } : ref
      }))
    }

    return EmailExtractionCandidateSchema.parse({
      ...envelope,
      candidate: {
        ...envelope.candidate,
        source_refs: uniqueEvidenceRefs(sourceRefs),
        evidence_refs: uniqueEvidenceRefs(evidenceRefs),
      },
    })
  }
}

function mapEvidence(
  visibilityScope: AtomicEvidenceRefV1['visibility_scope'],
  evidence: EmailEvidence,
  basis: EmailAtomicUnitEvidenceBasis
): { sourceRefs: AtomicEvidenceRefV1[]; evidenceRefs: AtomicEvidenceRefV1[] } {
  switch (evidence.kind) {
    case 'message': {
      const ref = atomicEvidence({
        object: evidence.messageRef,
        sourceVersion: sourceVersion(basis, evidence.messageRef),
        sourceHash: evidence.sourceHash,
        locator: { type: 'whole_object' },
        role: 'supporting',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      return { sourceRefs: [{ ...ref, role: 'contextual' }], evidenceRefs: [ref] }
    }
    case 'message_field':
    case 'text_span': {
      const version = sourceVersion(basis, evidence.messageRef)
      const source = atomicEvidence({
        object: evidence.messageRef,
        sourceVersion: version,
        sourceHash: evidence.sourceHash,
        locator: { type: 'whole_object' },
        role: 'contextual',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      const exact = atomicEvidence({
        object: evidence.messageRef,
        sourceVersion: version,
        sourceHash: evidence.sourceHash,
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
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      return { sourceRefs: [source], evidenceRefs: [exact] }
    }
    case 'page': {
      const source = atomicEvidence({
        object: evidence.attachmentRef,
        sourceVersion: sourceVersion(basis, evidence.attachmentRef),
        locator: { type: 'whole_object' },
        role: 'contextual',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      const exact = atomicEvidence({
        object: evidence.assetVersionRef,
        sourceVersion: sourceVersion(basis, evidence.assetVersionRef),
        sourceHash: evidence.textHash,
        locator: {
          type: 'document_page',
          page_ref: evidence.pageRef,
          ...(evidence.region ? { region: evidence.region } : {}),
        },
        role: 'supporting',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      return { sourceRefs: [source], evidenceRefs: [exact] }
    }
    case 'table': {
      const source = atomicEvidence({
        object: evidence.attachmentRef,
        sourceVersion: sourceVersion(basis, evidence.attachmentRef),
        locator: { type: 'whole_object' },
        role: 'contextual',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      const exact = atomicEvidence({
        object: evidence.assetVersionRef,
        sourceVersion: sourceVersion(basis, evidence.assetVersionRef),
        sourceHash: evidence.textHash,
        locator: {
          type: 'table_cell',
          table_ref: evidence.tableRef,
          row_key: evidence.rowKey,
          column_key: evidence.columnKey,
        },
        role: 'supporting',
        visibilityScope,
        sensitivity: basis.sensitivity,
        observedAt: basis.observedAt,
      })
      return { sourceRefs: [source], evidenceRefs: [exact] }
    }
  }
}

function atomicEvidence(input: {
  object: ObjectRef
  sourceVersion: string
  sourceHash?: string
  locator: AtomicEvidenceRefV1['locator']
  role: AtomicEvidenceRefV1['role']
  visibilityScope: AtomicEvidenceRefV1['visibility_scope']
  sensitivity: AtomicEvidenceRefV1['sensitivity']
  observedAt?: string
}): AtomicEvidenceRefV1 {
  return {
    object: input.object,
    source_version: input.sourceVersion,
    ...(input.sourceHash ? { source_hash: input.sourceHash } : {}),
    locator: input.locator,
    role: input.role,
    ...(input.observedAt ? { observed_at: input.observedAt } : {}),
    visibility_scope: input.visibilityScope,
    sensitivity: input.sensitivity,
    trust_tier: 'connected_provider',
    allowed_use: ['candidate_generation', 'audit'],
  }
}

function sourceVersion(basis: EmailAtomicUnitEvidenceBasis, object: ObjectRef): string {
  const found = basis.sourceVersions.find((candidate) => objectEquals(candidate.object, object))
  if (!found || !/^[1-9][0-9]*$/.test(found.sourceVersion)) {
    throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_SOURCE_VERSION_MISSING')
  }
  return found.sourceVersion
}

function assertTenantBound(tenantId: string, evidence: EmailEvidence): void {
  const refs =
    evidence.kind === 'message' || evidence.kind === 'message_field'
      ? [evidence.messageRef]
      : evidence.kind === 'text_span'
        ? [evidence.messageRef, evidence.segmentRef]
        : evidence.kind === 'page'
          ? [evidence.attachmentRef, evidence.assetVersionRef, evidence.pageRef]
          : [evidence.attachmentRef, evidence.assetVersionRef, evidence.tableRef]
  if (refs.some((ref) => ref.tenant_id !== tenantId)) {
    throw new EmailAtomicUnitEvidenceMapperError('EMAIL_EVIDENCE_CROSS_TENANT')
  }
}

function uniqueEvidenceRefs(refs: readonly AtomicEvidenceRefV1[]): AtomicEvidenceRefV1[] {
  const seen = new Set<string>()
  return refs.filter((ref) => {
    const address = evidenceRefAddress(ref)
    if (seen.has(address)) return false
    seen.add(address)
    return true
  })
}

function evidenceEquals(left: EmailEvidence, right: EmailEvidence): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function authorshipEquals(left: EmailAuthorship, right: EmailAuthorship): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function objectEquals(left: ObjectRef, right: ObjectRef): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}
