import type {
  PreparedSourceChainEdge,
  PreparedVisualEvidencePage,
  SourceChainCompleteness,
  SourceChainTraceStatus,
} from '../prepared-metadata/PreparedSourceChainService'

export const EVIDENCE_SYNTHESIS_SCHEMA = 'sara.evidence-synthesis.v1'

export type EvidenceClaimStatus = 'supported' | 'partially_supported' | 'unknown' | 'contradicted'

export type EvidenceClaimType =
  | 'fact'
  | 'timeline_event'
  | 'document_state'
  | 'transmission_state'
  | 'attachment_transmission'
  | 'visual_signature'
  | 'visual_stamp'

export type EvidenceClaimPredicate =
  | 'exists'
  | 'occurred'
  | 'sent'
  | 'delivered'
  | 'received'
  | 'read'
  | 'accepted'
  | 'visibly_signed'
  | 'visibly_stamped'
  | 'unsigned_in_inspected_version'
  | 'not_visually_verified'
  | 'other'

export interface EvidenceClaimProposal {
  claim_key: string
  claim_type: EvidenceClaimType
  predicate: EvidenceClaimPredicate
  statement: string
  evidence_refs: string[]
  contradiction_refs?: string[]
  independent_confirmation_refs?: string[]
  visual_page_refs?: string[]
}

export interface SynthesizedEvidenceClaim {
  claim_key: string
  claim_type: EvidenceClaimType
  predicate: EvidenceClaimPredicate
  statement: string
  status: EvidenceClaimStatus
  evidence_refs: string[]
  contradiction_refs: string[]
  independent_confirmation_refs: string[]
  visual_page_refs: string[]
  coverage: {
    requested_evidence_count: number
    resolved_evidence_count: number
    source_chain_completeness: SourceChainCompleteness[]
  }
  limitations: string[]
}

export interface EvidenceSynthesisResult {
  schema: typeof EVIDENCE_SYNTHESIS_SCHEMA
  claims: SynthesizedEvidenceClaim[]
  coverage: {
    trace_count: number
    complete_trace_count: number
    partial_trace_count: number
    available_visual_page_count: number
    visually_verified_page_count: number
  }
  limitations: string[]
}

export interface EvidenceVisualVerification {
  page_ref: string
  verification_status:
    | 'visibly_signed'
    | 'visibly_stamped'
    | 'unsigned_in_inspected_version'
    | 'not_visually_verified'
    | 'unknown'
  current: boolean
}

export interface SynthesizableSourceChainTrace {
  start_ref: string
  root_ref: string
  status: SourceChainTraceStatus
  completeness: SourceChainCompleteness
  edges: Array<
    Pick<
      PreparedSourceChainEdge,
      'from_ref' | 'to_ref' | 'edge_type' | 'resolution_method' | 'confidence_kind' | 'status'
    >
  >
  visual_pages: Array<Pick<PreparedVisualEvidencePage, 'ref' | 'status'>>
  limitations: string[]
}

const INDEPENDENT_CONFIRMATION_PREDICATES = new Set<EvidenceClaimPredicate>([
  'delivered',
  'received',
  'read',
  'accepted',
])

const VISUAL_PREDICATES = new Set<EvidenceClaimPredicate>([
  'visibly_signed',
  'visibly_stamped',
  'unsigned_in_inspected_version',
])

function unique(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))]
}

function traceRefs(trace: SynthesizableSourceChainTrace): Set<string> {
  const refs = new Set<string>([trace.start_ref, trace.root_ref])
  for (const edge of trace.edges) {
    if (edge.status !== 'blocked_by_policy') {
      refs.add(edge.from_ref)
      refs.add(edge.to_ref)
    }
  }
  for (const page of trace.visual_pages) refs.add(page.ref)
  return refs
}

function allTraceRefs(traces: SynthesizableSourceChainTrace[]): Set<string> {
  const refs = new Set<string>()
  for (const trace of traces) {
    for (const ref of traceRefs(trace)) refs.add(ref)
  }
  return refs
}

function probabilisticOnlyRefs(traces: SynthesizableSourceChainTrace[]): Set<string> {
  const deterministic = new Set<string>()
  const probabilistic = new Set<string>()
  for (const trace of traces) {
    for (const edge of trace.edges) {
      if (edge.status === 'blocked_by_policy') continue
      const target = edge.confidence_kind === 'probabilistic' ? probabilistic : deterministic
      target.add(edge.from_ref)
      target.add(edge.to_ref)
    }
  }
  return new Set([...probabilistic].filter((ref) => !deterministic.has(ref)))
}

function availableVisualPageRefs(traces: SynthesizableSourceChainTrace[]): Set<string> {
  return new Set(
    traces.flatMap((trace) =>
      trace.visual_pages.filter((page) => page.status === 'available').map((page) => page.ref)
    )
  )
}

function visualVerificationSupports(
  proposal: EvidenceClaimProposal,
  verification: EvidenceVisualVerification | undefined
): boolean {
  if (!verification?.current) return false
  if (proposal.predicate === 'visibly_signed') {
    return verification.verification_status === 'visibly_signed'
  }
  if (proposal.predicate === 'visibly_stamped') {
    return verification.verification_status === 'visibly_stamped'
  }
  if (proposal.predicate === 'unsigned_in_inspected_version') {
    return verification.verification_status === 'unsigned_in_inspected_version'
  }
  if (proposal.predicate === 'not_visually_verified') {
    return verification.verification_status === 'not_visually_verified'
  }
  if (proposal.claim_type === 'visual_signature') {
    return verification.verification_status === 'visibly_signed'
  }
  if (proposal.claim_type === 'visual_stamp') {
    return verification.verification_status === 'visibly_stamped'
  }
  return false
}

function hasIncompleteCoverage(traces: SynthesizableSourceChainTrace[]): boolean {
  return traces.some(
    (trace) =>
      trace.status !== 'active' ||
      trace.completeness === 'partial' ||
      trace.completeness === 'metadata_only' ||
      trace.completeness === 'visual_pending' ||
      trace.completeness === 'unavailable'
  )
}

export class EvidenceSynthesizerService {
  synthesize(input: {
    traces: SynthesizableSourceChainTrace[]
    claims: EvidenceClaimProposal[]
    visualVerifications?: EvidenceVisualVerification[]
  }): EvidenceSynthesisResult {
    const refs = allTraceRefs(input.traces)
    const probabilisticRefs = probabilisticOnlyRefs(input.traces)
    const visualRefs = availableVisualPageRefs(input.traces)
    const visualVerifications = new Map(
      (input.visualVerifications ?? []).map((verification) => [verification.page_ref, verification])
    )
    const incompleteCoverage = hasIncompleteCoverage(input.traces)

    const claims = input.claims.map((proposal) => {
      const requestedEvidence = unique(proposal.evidence_refs)
      const requestedContradictions = unique(proposal.contradiction_refs)
      const requestedIndependent = unique(proposal.independent_confirmation_refs)
      const requestedVisual = unique(proposal.visual_page_refs)
      const resolvedEvidence = requestedEvidence.filter((ref) => refs.has(ref))
      const resolvedContradictions = requestedContradictions.filter((ref) => refs.has(ref))
      const resolvedIndependent = requestedIndependent.filter((ref) => refs.has(ref))
      const availableVisual = requestedVisual.filter((ref) => visualRefs.has(ref))
      const resolvedVisual = availableVisual.filter((ref) =>
        visualVerificationSupports(proposal, visualVerifications.get(ref))
      )
      const limitations: string[] = []

      let status: EvidenceClaimStatus = 'unknown'
      if (resolvedContradictions.length > 0) {
        status = 'contradicted'
      } else if (resolvedEvidence.length === 0) {
        limitations.push(
          'No requested supporting evidence reference resolved in the traced sources.'
        )
      } else {
        const unresolvedEvidence = resolvedEvidence.length < requestedEvidence.length
        const probabilisticAttachmentEvidence =
          proposal.claim_type === 'attachment_transmission' &&
          resolvedEvidence.some((ref) => probabilisticRefs.has(ref))
        const missingIndependentConfirmation =
          INDEPENDENT_CONFIRMATION_PREDICATES.has(proposal.predicate) &&
          resolvedIndependent.length === 0
        const visualClaim =
          proposal.claim_type === 'visual_signature' ||
          proposal.claim_type === 'visual_stamp' ||
          VISUAL_PREDICATES.has(proposal.predicate)
        const missingVisualEvidence = visualClaim && resolvedVisual.length === 0

        if (probabilisticAttachmentEvidence) {
          limitations.push(
            'A probabilistic mirrored-source relation cannot prove attachment transmission.'
          )
        }
        if (missingIndependentConfirmation) {
          limitations.push(
            'This transmission state requires an independent delivery, receipt, read, or acceptance confirmation.'
          )
        }
        if (missingVisualEvidence) {
          limitations.push(
            availableVisual.length === 0
              ? 'This visual document claim requires an available rendered page for the inspected version.'
              : 'The rendered page is available, but no current completed visual inspection supports this claim.'
          )
        }
        if (unresolvedEvidence) {
          limitations.push('One or more requested supporting evidence references are unavailable.')
        }
        if (incompleteCoverage) {
          limitations.push('One or more source chains have incomplete or unavailable coverage.')
        }

        const blocked =
          probabilisticAttachmentEvidence || missingIndependentConfirmation || missingVisualEvidence
        status =
          blocked || unresolvedEvidence || incompleteCoverage ? 'partially_supported' : 'supported'
      }

      return {
        claim_key: proposal.claim_key,
        claim_type: proposal.claim_type,
        predicate: proposal.predicate,
        statement: proposal.statement,
        status,
        evidence_refs: resolvedEvidence,
        contradiction_refs: resolvedContradictions,
        independent_confirmation_refs: resolvedIndependent,
        visual_page_refs: resolvedVisual,
        coverage: {
          requested_evidence_count: requestedEvidence.length,
          resolved_evidence_count: resolvedEvidence.length,
          source_chain_completeness: unique(
            input.traces.map((trace) => trace.completeness)
          ) as SourceChainCompleteness[],
        },
        limitations,
      }
    })

    const limitations = unique([
      ...input.traces.flatMap((trace) => trace.limitations),
      ...claims.flatMap((claim) => claim.limitations),
    ])

    return {
      schema: EVIDENCE_SYNTHESIS_SCHEMA,
      claims,
      coverage: {
        trace_count: input.traces.length,
        complete_trace_count: input.traces.filter((trace) => trace.completeness === 'complete')
          .length,
        partial_trace_count: input.traces.filter((trace) => trace.completeness !== 'complete')
          .length,
        available_visual_page_count: visualRefs.size,
        visually_verified_page_count: new Set(
          [...visualVerifications.values()]
            .filter(
              (verification) =>
                verification.current &&
                verification.verification_status !== 'not_visually_verified' &&
                verification.verification_status !== 'unknown'
            )
            .map((verification) => verification.page_ref)
        ).size,
      },
      limitations,
    }
  }
}
