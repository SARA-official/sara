import { describe, expect, it } from 'vitest'

import type { EvidenceDossierRecord } from './EvidenceDossierService'
import {
  EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA,
  EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA,
  EVIDENCE_DOSSIER_CHAT_PROJECTION_SCHEMA,
  EvidenceDossierPresenterService,
  restoreEvidenceDossierAuditExport,
} from './EvidenceDossierPresenterService'

function record(): EvidenceDossierRecord {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    dossier_ref: 'evidence_dossier:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    dossier_version: 'sara.evidence-dossier.v1',
    case_type: 'forensic_evidence',
    goal: 'Establish the inspected document state.',
    status: 'partial',
    budget_profile: 'forensic',
    trust_score: 0.82,
    freshness_status: 'mixed',
    contradiction_status: 'present',
    summary: { provider_payload: 'must not be exported' },
    coverage: { raw_body: 'must not be exported' },
    coverage_limits: { authorization: 'must not be exported' },
    trust: { password: 'must not be exported' },
    freshness: { stack_trace: 'must not be exported' },
    contradiction: { sql: 'SELECT secret FROM private_table' },
    generation_metadata: { api_key: 'must not be exported' },
    recommended_next_actions: [{ request_body: 'must not be exported' }],
    source_snapshots: [
      {
        source_ref: 'email_message:message-1',
        source_hash: 'sha256:message-1',
        source_version: '7',
      },
      {
        source_ref: 'visual_evidence_page:version-1:1',
        source_hash: 'sha256:page-1',
        source_version: '2',
      },
      {
        source_ref: 'source_file:file-1',
        source_hash: 'sha256:file-1',
        source_version: '1',
      },
    ],
    hidden_source_count: 2,
    claims: [
      {
        id: 'claim-1',
        claim_key: 'sent-state',
        claim_type: 'transmission_state',
        claim_text: 'The inspected message was sent.',
        status: 'supported',
        confidence_score: 0.9,
        evidence_refs: ['email_message:message-1', 'email_message:hidden'],
      },
      {
        id: 'claim-2',
        claim_key: 'signature-state',
        claim_type: 'visual_signature',
        claim_text: 'The inspected version was not visibly signed.',
        status: 'partially_supported',
        visual_verification_status: 'verified',
        evidence_refs: ['source_file:file-1'],
        visual_page_refs: ['visual_evidence_page:version-1:1'],
        limitations: ['Only the inspected version was visually verified.'],
      },
      {
        id: 'claim-3',
        claim_key: 'read-state',
        claim_type: 'transmission_state',
        claim_text: 'A read confirmation was found.',
        status: 'contradicted',
        contradiction_state: 'confirmed',
        evidence_refs: ['email_message:message-1'],
        contradiction_refs: ['email_message:message-1', 'email_message:hidden'],
      },
      {
        id: 'claim-4',
        claim_key: 'receipt-state',
        claim_type: 'transmission_state',
        claim_text: 'Receipt remains unknown.',
        status: 'unknown',
      },
    ],
    chains: [
      {
        id: 'chain-1',
        chain_key: 'document-chain',
        root_ref: 'email_message:message-1',
        chain_quality: 'partial',
        source_refs: ['email_message:message-1', 'source_file:file-1', 'asset:hidden'],
        steps: [
          { operation: 'message_to_file', source_ref: 'source_file:file-1' },
          { operation: 'hidden_step', source_ref: 'asset:hidden' },
        ],
        missing_steps: ['delivery_confirmation'],
        limitations: ['Delivery could not be independently confirmed.'],
        reproduction: { provider_payload: 'must not be exported' },
      },
    ],
    files: [
      {
        id: 'file-1',
        file_key: 'contract',
        source_ref: 'source_file:file-1',
        display_name: 'Contract.pdf',
        relevance: 'primary',
        verification_status: 'verified',
        media_type: 'application/pdf',
        content_hash: 'sha256:file-1',
        evidence_refs: ['source_file:file-1', 'asset:hidden'],
        visual_page_refs: ['visual_evidence_page:version-1:1'],
        metadata: { file_bytes: 'must not be exported' },
      },
      {
        id: 'file-hidden',
        file_key: 'hidden',
        source_ref: 'source_file:hidden',
        display_name: 'Hidden.pdf',
      },
    ],
    people: [
      {
        id: 'person-1',
        person_key: 'recipient',
        source_ref: 'email_message:message-1',
        display_name: 'Recipient Example',
        role_text: 'Recipient',
        relevance: 'primary',
        evidence_scope: ['transmission'],
        evidence_refs: ['email_message:message-1'],
        metadata: { raw_body: 'must not be exported' },
      },
      {
        id: 'person-hidden',
        person_key: 'hidden',
        source_ref: 'email_message:hidden',
        display_name: 'Hidden Person',
      },
    ],
    false_positives: [
      {
        id: 'false-positive-1',
        candidate_ref: 'email_message:message-1',
        candidate_label: 'Similar subject, unrelated document',
        disposition: 'excluded',
        strength_score: 0.7,
        exclusion_reason: 'The attachment hash did not match.',
        evidence_refs: ['email_message:message-1'],
        metadata: { provider_payload: 'must not be exported' },
      },
      {
        id: 'false-positive-hidden',
        candidate_ref: 'email_message:hidden',
        candidate_label: 'Hidden candidate',
        exclusion_reason: 'Hidden source.',
      },
    ],
    limitations: [
      {
        id: 'limitation-1',
        limitation_key: 'delivery-coverage',
        category: 'coverage',
        severity: 'high',
        statement: 'No independent delivery confirmation was available.',
        source_refs: ['email_message:message-1', 'email_message:hidden'],
        metadata: { response_body: 'must not be exported' },
      },
    ],
    reproduction_steps: [
      {
        id: 'step-1',
        step_number: 1,
        operation_key: 'trace_source_chain',
        instruction: 'Trace the stored message to its source file.',
        status: 'completed',
        input_refs: ['email_message:message-1', 'email_message:hidden'],
        parameters: { authorization: 'must not be exported' },
        expected_result: { raw_body: 'must not be exported' },
        outcome: { provider_payload: 'must not be exported' },
      },
    ],
    created_at: new Date('2026-07-10T08:00:00.000Z'),
    updated_at: new Date('2026-07-10T09:00:00.000Z'),
  }
}

describe('EvidenceDossierPresenterService', () => {
  const presenter = new EvidenceDossierPresenterService()

  it('creates a compact chat projection with explicit result categories and omission counts', () => {
    const projection = presenter.toChatProjection(record(), {
      max_claims: 2,
      max_files: 1,
      max_people: 1,
      max_false_positives: 1,
      max_limitations: 1,
      max_reproduction_steps: 1,
    })

    expect(projection.schema).toBe(EVIDENCE_DOSSIER_CHAT_PROJECTION_SCHEMA)
    expect(projection.results.claims.map((claim) => claim.status)).toEqual([
      'supported',
      'partially_supported',
    ])
    expect(projection.results.omitted).toEqual({ claims: 2, files: 0, people: 0 })
    expect(projection.source_visibility).toEqual({
      visible_count: 3,
      hidden_count: 2,
      total_count: 5,
    })
    expect(projection.exclusions.false_positives).toHaveLength(1)
    expect(projection.limitations.dossier).toHaveLength(1)
    expect(projection.reproduction.steps).toHaveLength(1)
    expect(projection.contradictions).toEqual({
      status: 'present',
      contradicted_claim_count: 1,
      contradiction_reference_count: 1,
    })
  })

  it('preserves all canonical claim states and exposes typed coverage counts', () => {
    const projection = presenter.toChatProjection(record())

    expect(projection.results.claims.map((claim) => claim.status)).toEqual([
      'supported',
      'partially_supported',
      'contradicted',
      'unknown',
    ])
    expect(projection.coverage.claims).toEqual({
      total: 4,
      by_status: {
        supported: 1,
        partially_supported: 1,
        contradicted: 1,
        unknown: 1,
      },
    })
    expect(projection.coverage.files.total).toBe(1)
    expect(projection.coverage.people.total).toBe(1)
    expect(projection.coverage.false_positives.total).toBe(1)
    expect(projection.coverage.reproduction_steps.by_status).toEqual({ completed: 1 })
  })

  it('creates a complete audit projection without hidden refs or unstructured payloads', () => {
    const projection = presenter.toAuditProjection(record())
    const serialized = JSON.stringify(projection)

    expect(projection.schema).toBe(EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA)
    expect(projection.visible_sources).toHaveLength(3)
    expect(projection.results.chains[0].source_refs).toEqual([
      'email_message:message-1',
      'source_file:file-1',
    ])
    expect(projection.results.chains[0].steps).toEqual([
      { operation: 'message_to_file', source_ref: 'source_file:file-1' },
    ])
    expect(projection.results.files).toHaveLength(1)
    expect(projection.results.people).toHaveLength(1)
    expect(projection.exclusions.false_positives).toHaveLength(1)
    expect(projection.reproduction.steps[0].input_refs).toEqual(['email_message:message-1'])
    expect(serialized).not.toContain('email_message:hidden')
    expect(serialized).not.toContain('source_file:hidden')
    expect(serialized).not.toContain('asset:hidden')
    expect(serialized).not.toContain('must not be exported')
    expect(serialized).not.toContain('SELECT secret')
  })

  it('does not mutate the policy-filtered dossier record', () => {
    const input = record()
    const before = JSON.stringify(input)

    presenter.toChatProjection(input)
    presenter.toAuditProjection(input)

    expect(JSON.stringify(input)).toBe(before)
  })

  it('exports a complete redacted audit artifact in independently bounded pages', () => {
    const input = record()
    input.goal = `Inspect Bearer ${'a'.repeat(24)}`
    input.claims[0].claim_text = `Observed access_token=${'b'.repeat(24)}`
    input.false_positives[0].exclusion_reason = 'x'.repeat(12_000)

    const pages = presenter.toBoundedAuditExport(input, { max_page_bytes: 4_096 })
    const restored = restoreEvidenceDossierAuditExport(pages)

    expect(pages.length).toBeGreaterThan(1)
    expect(pages.every((page) => page.schema === EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA)).toBe(true)
    expect(pages.every((page) => Buffer.byteLength(JSON.stringify(page), 'utf8') <= 4_096)).toBe(
      true
    )
    expect(restored.results.claims.map((claim) => claim.status)).toEqual([
      'supported',
      'partially_supported',
      'contradicted',
      'unknown',
    ])
    expect(restored.exclusions.false_positives).toHaveLength(1)
    expect(JSON.stringify(restored)).not.toContain('a'.repeat(24))
    expect(JSON.stringify(restored)).not.toContain('b'.repeat(24))
  })

  it('rejects an audit export that exceeds the total durable export budget', () => {
    const input = record()
    input.false_positives[0].exclusion_reason = 'x'.repeat(10_000)

    expect(() =>
      presenter.toBoundedAuditExport(input, { max_page_bytes: 4_096, max_total_bytes: 2_048 })
    ).toThrow(/EVIDENCE_DOSSIER_EXPORT_TOO_LARGE/)
  })

  it('rejects missing or mixed export pages during restoration', () => {
    const pages = presenter.toBoundedAuditExport(record(), { max_page_bytes: 2_048 })
    expect(pages.length).toBeGreaterThan(1)
    expect(() => restoreEvidenceDossierAuditExport(pages.slice(1))).toThrow(
      /EVIDENCE_DOSSIER_EXPORT_INCOMPLETE_OR_MIXED/
    )
  })

  it('clamps invalid chat limits and can produce a metadata-only summary', () => {
    const projection = presenter.toChatProjection(record(), {
      max_claims: -10,
      max_files: Number.POSITIVE_INFINITY,
      max_people: 0,
      max_false_positives: 0,
      max_limitations: 0,
      max_reproduction_steps: 0,
    })

    expect(projection.results.claims).toEqual([])
    expect(projection.results.people).toEqual([])
    expect(projection.exclusions.false_positives).toEqual([])
    expect(projection.limitations.dossier).toEqual([])
    expect(projection.reproduction.steps).toEqual([])
    expect(projection.results.omitted.claims).toBe(4)
  })
})
