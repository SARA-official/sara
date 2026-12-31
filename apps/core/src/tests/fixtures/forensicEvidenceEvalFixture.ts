import type { CreateEvidenceDossierInput } from '../../services/evidence/EvidenceDossierService'
import type {
  EvidenceClaimProposal,
  SynthesizableSourceChainTrace,
} from '../../services/evidence/EvidenceSynthesizerService'
import type {
  PreparedSourceChainEdge,
  PreparedVisualEvidencePage,
  SourceChainCompleteness,
  VisualEvidencePageStatus,
} from '../../services/prepared-metadata/PreparedSourceChainService'

export type ForensicMirrorConfidence = 'deterministic' | 'probabilistic'

export interface ForensicEvidenceEvalFixture {
  refs: {
    rootMessage: string
    mirrorMessage: string
    attachment: string
    asset: string
    assetVersion: string
    sourceFile: string
    extractedTextState: string
    visualPage: string
    independentConfirmation: string
    person: string
    falsePositive: string
  }
  trace: SynthesizableSourceChainTrace
  claims: {
    attachmentSent: EvidenceClaimProposal
    messageRead: EvidenceClaimProposal
    signatureVisible: EvidenceClaimProposal
    sourceFileAvailable: EvidenceClaimProposal
  }
}

function edge(input: {
  key: string
  from: string
  to: string
  type: string
  confidence: ForensicMirrorConfidence | 'derived_status'
  status?: 'active' | 'partial'
}): PreparedSourceChainEdge {
  return {
    edge_key: input.key,
    from_ref: input.from,
    to_ref: input.to,
    edge_type: input.type,
    resolution_method: 'synthetic_eval_relation',
    confidence_kind: input.confidence,
    confidence_score: input.confidence === 'deterministic' ? 1 : 0.72,
    status: input.status ?? 'active',
    evidence: {},
    coverage: {},
  }
}

function visualPage(ref: string, status: VisualEvidencePageStatus): PreparedVisualEvidencePage {
  return {
    ref,
    asset_id: 'synthetic-asset',
    asset_version_id: 'synthetic-version',
    page_number: 2,
    render_profile_version: 'visual-evidence.page.v1',
    status,
    derivative_ref: status === 'available' ? 'asset_derivative:synthetic-page' : null,
    reason_code: status === 'available' ? null : 'visual_preview_processing_pending',
    metadata: {
      readiness_only: true,
      visual_inspection_performed: false,
    },
    source_hash: 'sha256:synthetic-visual-page',
  }
}

export function buildForensicEvidenceEvalFixture(
  input: {
    namespace?: string
    mirrorConfidence?: ForensicMirrorConfidence
    completeness?: SourceChainCompleteness
    visualStatus?: VisualEvidencePageStatus
    includeIndependentConfirmation?: boolean
  } = {}
): ForensicEvidenceEvalFixture {
  const namespace = input.namespace ?? 'scenario-alpha'
  const mirrorConfidence = input.mirrorConfidence ?? 'deterministic'
  const completeness = input.completeness ?? 'complete'
  const visualStatus = input.visualStatus ?? 'available'
  const refs = {
    rootMessage: `email_message:${namespace}-root`,
    mirrorMessage: `email_message:${namespace}-mirror`,
    attachment: `email_attachment:${namespace}-attachment`,
    asset: `asset:${namespace}-asset`,
    assetVersion: `asset_version:${namespace}-version`,
    sourceFile: `storage_file:${namespace}-version`,
    extractedTextState: `extracted_text_state:${namespace}-version`,
    visualPage: `visual_evidence_page:${namespace}-version:2`,
    independentConfirmation: `email_message:${namespace}-confirmation`,
    person: `person:${namespace}-person`,
    falsePositive: `email_message:${namespace}-false-positive`,
  }

  const edges: PreparedSourceChainEdge[] = [
    edge({
      key: `${namespace}:mirror`,
      from: refs.rootMessage,
      to: refs.mirrorMessage,
      type:
        mirrorConfidence === 'deterministic' ? 'mirrored_message' : 'mirrored_message_candidate',
      confidence: mirrorConfidence,
      status: mirrorConfidence === 'deterministic' ? 'active' : 'partial',
    }),
    edge({
      key: `${namespace}:attachment`,
      from: refs.mirrorMessage,
      to: refs.attachment,
      type: 'email_message_to_attachment',
      confidence: mirrorConfidence,
      status: mirrorConfidence === 'deterministic' ? 'active' : 'partial',
    }),
    edge({
      key: `${namespace}:asset`,
      from: refs.attachment,
      to: refs.asset,
      type: 'email_attachment_to_asset',
      confidence: 'deterministic',
    }),
    edge({
      key: `${namespace}:version`,
      from: refs.asset,
      to: refs.assetVersion,
      type: 'asset_to_asset_version',
      confidence: 'deterministic',
    }),
    edge({
      key: `${namespace}:source-file`,
      from: refs.assetVersion,
      to: refs.sourceFile,
      type: 'asset_version_to_source_file_metadata',
      confidence: 'deterministic',
    }),
    edge({
      key: `${namespace}:text-state`,
      from: refs.assetVersion,
      to: refs.extractedTextState,
      type: 'asset_version_to_extracted_text_state',
      confidence: 'derived_status',
      status: 'partial',
    }),
    edge({
      key: `${namespace}:visual-page`,
      from: refs.assetVersion,
      to: refs.visualPage,
      type: 'asset_version_to_visual_evidence_page',
      confidence: 'derived_status',
      status: visualStatus === 'available' ? 'active' : 'partial',
    }),
  ]
  if (input.includeIndependentConfirmation) {
    edges.push(
      edge({
        key: `${namespace}:confirmation`,
        from: refs.rootMessage,
        to: refs.independentConfirmation,
        type: 'independent_confirmation',
        confidence: 'deterministic',
      })
    )
  }

  const trace: SynthesizableSourceChainTrace = {
    start_ref: refs.rootMessage,
    root_ref: refs.rootMessage,
    status: 'active',
    completeness,
    edges,
    visual_pages: [visualPage(refs.visualPage, visualStatus)],
    limitations:
      completeness === 'complete'
        ? ['Indexed text is unavailable; source-file metadata remains available for fallback.']
        : ['The source chain has incomplete coverage.'],
  }

  return {
    refs,
    trace,
    claims: {
      attachmentSent: {
        claim_key: `${namespace}:attachment-sent`,
        claim_type: 'attachment_transmission',
        predicate: 'sent',
        statement: 'The file was attached to the sent message.',
        evidence_refs: [refs.mirrorMessage, refs.attachment],
      },
      messageRead: {
        claim_key: `${namespace}:message-read`,
        claim_type: 'transmission_state',
        predicate: 'read',
        statement: 'The recipient read the message.',
        evidence_refs: [refs.rootMessage],
        independent_confirmation_refs: [refs.independentConfirmation],
      },
      signatureVisible: {
        claim_key: `${namespace}:signature-visible`,
        claim_type: 'visual_signature',
        predicate: 'visibly_signed',
        statement: 'The inspected document version is visibly signed.',
        evidence_refs: [refs.assetVersion],
        visual_page_refs: [refs.visualPage],
      },
      sourceFileAvailable: {
        claim_key: `${namespace}:source-file-available`,
        claim_type: 'document_state',
        predicate: 'exists',
        statement: 'The original source file remains available as a fallback.',
        evidence_refs: [refs.sourceFile],
      },
    },
  }
}

export function buildForensicDossierEvalInput(
  fixture: ForensicEvidenceEvalFixture,
  claimStatuses: Record<string, 'supported' | 'partially_supported' | 'unknown' | 'contradicted'>
): CreateEvidenceDossierInput {
  const refs = Object.values(fixture.refs)
  const sourceSnapshots = refs.map((sourceRef, index) => ({
    source_ref: sourceRef,
    source_hash: `sha256:synthetic-${index + 1}`,
    source_version: '1',
  }))

  return {
    tenant_id: '11111111-1111-4111-8111-111111111111',
    dossier_key: `forensic-eval:${fixture.refs.rootMessage}`,
    case_type: 'forensic_evidence',
    goal: 'Build an auditable source-linked dossier from synthetic evidence.',
    status: 'partial',
    budget_profile: 'forensic',
    coverage: { source_chain: fixture.trace.completeness },
    coverage_limits: { indexed_text_available: false },
    source_snapshots: sourceSnapshots,
    claims: Object.values(fixture.claims).map((claim) => ({
      claim_key: claim.claim_key,
      claim_type: claim.claim_type,
      claim_text: claim.statement,
      status: claimStatuses[claim.claim_key] ?? 'unknown',
      evidence_refs: claim.evidence_refs,
      visual_page_refs: claim.visual_page_refs ?? [],
      visual_verification_status:
        claim.claim_type === 'visual_signature' ? 'verified' : 'not_applicable',
    })),
    chains: [
      {
        chain_key: 'primary-chain',
        root_ref: fixture.refs.rootMessage,
        chain_quality:
          fixture.trace.completeness === 'complete'
            ? 'complete'
            : fixture.trace.completeness === 'metadata_only'
              ? 'metadata_only'
              : 'partial',
        source_refs: refs,
        steps: fixture.trace.edges.map((item) => ({
          operation: item.edge_type,
          source_ref: item.to_ref,
        })),
        coverage: { completeness: fixture.trace.completeness },
        limitations: fixture.trace.limitations,
      },
    ],
    files: [
      {
        file_key: 'primary-source-file',
        source_ref: fixture.refs.sourceFile,
        display_name: 'Synthetic source document',
        relevance: 'primary',
        verification_status: 'metadata_only',
        evidence_refs: [fixture.refs.assetVersion, fixture.refs.sourceFile],
        limitations: [
          'Prepared text is unavailable; inspect the selected source file if required.',
        ],
      },
    ],
    people: [
      {
        person_key: 'primary-recipient',
        source_ref: fixture.refs.person,
        display_name: 'Synthetic Recipient',
        role_text: 'Recipient',
        relevance: 'primary',
        evidence_scope: ['message transmission'],
        evidence_refs: [fixture.refs.rootMessage],
      },
    ],
    false_positives: [
      {
        candidate_ref: fixture.refs.falsePositive,
        candidate_label: 'Strong same-concept candidate in a different entity context',
        disposition: 'excluded',
        strength_score: 0.91,
        exclusion_reason: 'The candidate belongs to a different company and source chain.',
        evidence_refs: [fixture.refs.falsePositive],
      },
    ],
    limitations: [
      {
        limitation_key: 'read-state-coverage',
        category: 'delivery_state',
        severity: 'high',
        statement: 'Sending does not prove reading or acceptance.',
        source_refs: [fixture.refs.rootMessage],
      },
    ],
    reproduction_steps: [
      {
        step_number: 1,
        operation_key: 'source_chain_trace',
        instruction: 'Trace the exact source reference through prepared evidence.',
        status: 'completed',
        input_refs: [fixture.refs.rootMessage],
        expected_result: { source_chain_resolved: true },
      },
      {
        step_number: 2,
        operation_key: 'visual_page_verify',
        instruction: 'Inspect the selected rendered page before making a visual claim.',
        status: 'completed',
        input_refs: [fixture.refs.visualPage],
        expected_result: { rendered_page_available: true },
      },
    ],
  }
}
