import { AtomicUnitCandidateV1Schema } from '../atomic-units/AtomicUnitTypes'
import { EmailExtractionCandidateSchema } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  EMAIL_VISUAL_PRODUCER_KEY,
  EMAIL_VISUAL_PRODUCER_VERSION,
} from './GovernedEmailAtomicUnitPolicy'
import type { EmailAtomicUnitDeterministicAttachmentPort } from './EmailAtomicUnitSemanticExtractor'

/** Compiles the already-verified visual page; it never invokes a model or reads attachment text. */
export class DeterministicEmailAttachmentExtractor implements EmailAtomicUnitDeterministicAttachmentPort {
  async extract(input: Parameters<EmailAtomicUnitDeterministicAttachmentPort['extract']>[0]) {
    const generation = input.claim.sourceGeneration
    if (generation.sourceFamily !== 'email_attachment') {
      return {
        status: 'failed_terminal' as const,
        code: 'EMAIL_ATTACHMENT_FAMILY_MISMATCH',
        failureClass: 'validation' as const,
      }
    }
    const basis = input.preparedSource.evidenceBases.find(
      (candidate) => candidate.evidence.kind === 'page'
    )
    const evidence = basis?.evidence
    if (!basis || !evidence || evidence.kind !== 'page') {
      return {
        status: 'completed' as const,
        candidates: [],
        abstentionCode: 'EMAIL_ATTACHMENT_VISUAL_EVIDENCE_MISSING',
      }
    }
    const currentPages = readCurrentPages(
      input.preparedSource.context.metadata.current_visual_pages
    )
    const current = currentPages.find((page) => page.page_id === evidence.pageRef.object_id)
    if (!current) {
      return {
        status: 'completed' as const,
        candidates: [],
        abstentionCode: 'EMAIL_ATTACHMENT_VISUAL_EVIDENCE_MISSING',
      }
    }
    const label =
      current.status === 'visibly_signed'
        ? ('document.signature_state' as const)
        : ('document.stamp_state' as const)
    const assetVersion = evidence.assetVersionRef
    const assetVersionSourceVersion = basis.sourceVersions.find(
      (version) =>
        version.object.object_type === 'asset_version' &&
        version.object.object_id === assetVersion.object_id
    )?.sourceVersion
    if (!assetVersionSourceVersion) {
      return {
        status: 'completed' as const,
        candidates: [],
        abstentionCode: 'EMAIL_ATTACHMENT_VISUAL_EVIDENCE_MISSING',
      }
    }
    const visibilityScope = generation.scopeKind === 'tenant' ? 'tenant' : 'scope'
    const candidate = AtomicUnitCandidateV1Schema.parse({
      id: input.claim.preparedJobId,
      tenant_id: input.claim.tenantId,
      state: 'pending',
      meaning: {
        subject: assetVersion,
        label: { key: label, version: 1 },
        unit_type: 'observation',
        value: { type: 'enum', value: current.status },
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        ...(basis.observedAt ? { observed_at: basis.observedAt } : {}),
      },
      scopes: { primary: { class: 'object', ref: assetVersion }, additional: [] },
      source_refs: [
        {
          object: evidence.attachmentRef,
          source_version: generation.sourceVersion,
          source_hash: generation.sourceHash,
          locator: { type: 'whole_object' },
          role: 'contextual',
          ...(generation.observedAt ? { observed_at: generation.observedAt } : {}),
          visibility_scope: visibilityScope,
          sensitivity: basis.sensitivity,
          trust_tier: 'connected_provider',
          allowed_use: ['candidate_generation', 'audit'],
        },
      ],
      evidence_refs: [
        {
          object: assetVersion,
          source_version: assetVersionSourceVersion,
          source_hash: evidence.textHash,
          locator: { type: 'document_page', page_ref: evidence.pageRef },
          role: 'supporting',
          ...(basis.observedAt ? { observed_at: basis.observedAt } : {}),
          visibility_scope: visibilityScope,
          sensitivity: basis.sensitivity,
          trust_tier: 'connected_provider',
          allowed_use: ['candidate_generation', 'audit'],
        },
      ],
      contradiction_refs: [],
      proposed_support: 'supported',
      confidence: { kind: 'deterministic' },
      persistence_intent: 'object_scoped',
      origin: {
        kind: 'deterministic',
        key: EMAIL_VISUAL_PRODUCER_KEY,
        version: EMAIL_VISUAL_PRODUCER_VERSION,
      },
      semantic_fingerprint: '0'.repeat(64),
      idempotency_key: `email-attachment-visual:${input.claim.preparedJobId}:${evidence.pageRef.object_id}`,
      reason_code: 'deterministic_extraction',
      limitations: [],
    })
    const envelope = EmailExtractionCandidateSchema.parse({
      schema: 'sara.email-extraction-candidate.v1',
      candidate,
      sourceGeneration: generation,
      evidence: [evidence],
      authorship: basis.authorship,
      subjectResolution: null,
      independenceGroupId: input.preparedSource.expectedIndependenceGroupId,
      admissionPolicyRevision: generation.admissionPolicyRevision,
      admissionPolicyHash: generation.admissionPolicyHash,
    })
    return { status: 'completed' as const, candidates: [envelope] }
  }
}

function readCurrentPages(value: unknown): readonly {
  readonly page_id: string
  readonly status: 'visibly_signed' | 'visibly_stamped'
}[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const page = item as Record<string, unknown>
    if (
      typeof page.page_id !== 'string' ||
      (page.status !== 'visibly_signed' && page.status !== 'visibly_stamped')
    ) {
      return []
    }
    return [{ page_id: page.page_id, status: page.status }]
  })
}
