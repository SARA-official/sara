import { describe, expect, it } from 'vitest'
import type { PreparedSourceChainTrace } from '../prepared-metadata/PreparedSourceChainService'
import { EvidenceSynthesizerService } from './EvidenceSynthesizerService'

function trace(overrides: Partial<PreparedSourceChainTrace> = {}): PreparedSourceChainTrace {
  return {
    schema: 'sara.prepared-source-chain.v1',
    start_ref: 'email_message:message-1',
    root_ref: 'email_message:message-1',
    status: 'active',
    completeness: 'complete',
    policy: {
      raw_source_inspected: false,
      binary_accessed: false,
      no_ai_usage_respected: true,
    },
    materialization: { status: 'current', schema_ready: true },
    source_snapshots: [],
    edges: [
      {
        edge_key: 'edge-1',
        from_ref: 'email_message:message-1',
        to_ref: 'email_attachment:attachment-1',
        edge_type: 'message_has_attachment',
        resolution_method: 'provider_attachment_id',
        confidence_kind: 'deterministic',
        confidence_score: null,
        status: 'active',
        evidence: {},
        coverage: {},
      },
    ],
    visual_pages: [],
    coverage: {},
    limitations: [],
    ...overrides,
  }
}

describe('EvidenceSynthesizerService', () => {
  const service = new EvidenceSynthesizerService()

  it('requires evidence references before supporting a claim', () => {
    const result = service.synthesize({
      traces: [trace()],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'fact',
          predicate: 'exists',
          statement: 'The attachment exists.',
          evidence_refs: [],
        },
      ],
    })

    expect(result.claims[0]).toMatchObject({ status: 'unknown', evidence_refs: [] })
  })

  it('keeps partial source coverage from becoming a fully supported claim', () => {
    const result = service.synthesize({
      traces: [trace({ completeness: 'partial' })],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'fact',
          predicate: 'exists',
          statement: 'The attachment exists.',
          evidence_refs: ['email_attachment:attachment-1'],
        },
      ],
    })

    expect(result.claims[0].status).toBe('partially_supported')
  })

  it('requires independent confirmation for read and acceptance claims', () => {
    const result = service.synthesize({
      traces: [trace()],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'transmission_state',
          predicate: 'read',
          statement: 'The recipient read the message.',
          evidence_refs: ['email_message:message-1'],
        },
      ],
    })

    expect(result.claims[0].status).toBe('partially_supported')
    expect(result.claims[0].limitations.join(' ')).toContain('independent')
  })

  it('requires both an available page and a matching completed visual inspection', () => {
    const result = service.synthesize({
      traces: [
        trace({
          visual_pages: [
            {
              ref: 'visual_evidence_page:version-1:1',
              asset_id: 'asset-1',
              asset_version_id: 'version-1',
              page_number: 1,
              render_profile_version: 'visual-evidence.page.v1',
              status: 'queued',
              derivative_ref: null,
              reason_code: 'preview_pending',
              metadata: {},
              source_hash: 'hash',
            },
          ],
        }),
      ],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'visual_signature',
          predicate: 'visibly_signed',
          statement: 'The inspected version is visibly signed.',
          evidence_refs: ['email_attachment:attachment-1'],
          visual_page_refs: ['visual_evidence_page:version-1:1'],
        },
      ],
    })

    expect(result.claims[0].status).toBe('partially_supported')
    expect(result.claims[0].visual_page_refs).toEqual([])

    const available = trace({
      visual_pages: [
        {
          ref: 'visual_evidence_page:version-1:1',
          asset_id: 'asset-1',
          asset_version_id: 'version-1',
          page_number: 1,
          render_profile_version: 'visual-evidence.page.v1',
          status: 'available',
          derivative_ref: 'asset_derivative:page-1',
          reason_code: null,
          metadata: {},
          source_hash: 'hash',
        },
      ],
    })
    const withoutInspection = service.synthesize({
      traces: [available],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'visual_signature',
          predicate: 'visibly_signed',
          statement: 'The inspected version is visibly signed.',
          evidence_refs: ['email_attachment:attachment-1'],
          visual_page_refs: ['visual_evidence_page:version-1:1'],
        },
      ],
    })
    const inspected = service.synthesize({
      traces: [available],
      claims: withoutInspection.claims.map((claim) => ({
        claim_key: claim.claim_key,
        claim_type: claim.claim_type,
        predicate: claim.predicate,
        statement: claim.statement,
        evidence_refs: ['email_attachment:attachment-1'],
        visual_page_refs: ['visual_evidence_page:version-1:1'],
      })),
      visualVerifications: [
        {
          page_ref: 'visual_evidence_page:version-1:1',
          verification_status: 'visibly_signed',
          current: true,
        },
      ],
    })

    expect(withoutInspection.claims[0]).toMatchObject({
      status: 'partially_supported',
      visual_page_refs: [],
    })
    expect(withoutInspection.claims[0].limitations.join(' ')).toContain(
      'no current completed visual inspection'
    )
    expect(inspected.claims[0]).toMatchObject({
      status: 'supported',
      visual_page_refs: ['visual_evidence_page:version-1:1'],
    })
  })

  it('does not let a probabilistic mirror prove attachment transmission', () => {
    const result = service.synthesize({
      traces: [
        trace({
          edges: [
            {
              edge_key: 'edge-1',
              from_ref: 'email_message:message-1',
              to_ref: 'email_attachment:attachment-1',
              edge_type: 'possible_mirror_attachment',
              resolution_method: 'body_hash_candidate',
              confidence_kind: 'probabilistic',
              confidence_score: 0.7,
              status: 'active',
              evidence: {},
              coverage: {},
            },
          ],
        }),
      ],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'attachment_transmission',
          predicate: 'sent',
          statement: 'The attachment was sent with the message.',
          evidence_refs: ['email_attachment:attachment-1'],
        },
      ],
    })

    expect(result.claims[0].status).toBe('partially_supported')
    expect(result.claims[0].limitations.join(' ')).toContain('probabilistic')
  })

  it('uses source-linked contradictions instead of preserving a positive status', () => {
    const result = service.synthesize({
      traces: [trace()],
      claims: [
        {
          claim_key: 'claim-1',
          claim_type: 'document_state',
          predicate: 'exists',
          statement: 'The expected document version is present.',
          evidence_refs: ['email_attachment:attachment-1'],
          contradiction_refs: ['email_message:message-1'],
        },
      ],
    })

    expect(result.claims[0]).toMatchObject({
      status: 'contradicted',
      contradiction_refs: ['email_message:message-1'],
    })
  })
})
