import { describe, expect, it } from 'vitest'

import { loadC0ResearchFixturePack } from '../../toolbroker/C0ResearchFixtureRegistry'
import {
  validateEvidenceDossierInput,
  type CreateEvidenceDossierInput,
} from '../../../src/services/evidence/EvidenceDossierService'

describe('Evidence dossier C0 golden fixture gate', () => {
  it('represents the generic source chain, visual distinction, exclusions, and reproduction path', async () => {
    const { pack } = await loadC0ResearchFixturePack()
    const fixture = pack.fixtures.find(
      (candidate) =>
        candidate.kind === 'evidence_dossier_create' &&
        candidate.fixture_key === 'case-golden-source-chain-dossier'
    )
    if (!fixture || fixture.kind !== 'evidence_dossier_create') {
      throw new Error('Missing generic case-research golden fixture.')
    }
    const chainRefs = fixture.expected.required_chain_kinds.map(
      (kind) => `${kind}:synthetic-source`
    )
    const visualRef = 'visual_page:synthetic-source'
    const sourceRefs = [...new Set([...chainRefs, visualRef, 'source_file:synthetic-unrelated'])]
    const input: CreateEvidenceDossierInput = {
      tenant_id: 'fixture:tenant',
      dossier_key: 'fixture:generic-forensic-case',
      case_type: 'forensic_evidence',
      goal: 'Verify a document transmission and the visible signature state of one inspected version.',
      status: 'completed',
      budget_profile: 'forensic',
      source_snapshots: sourceRefs.map((sourceRef, index) => ({
        source_ref: sourceRef,
        source_hash: `sha256:synthetic-${index}`,
        source_version: '1',
      })),
      claims: [
        {
          claim_key: 'message-sent',
          claim_type: 'transmission_state',
          claim_text: 'The inspected message was sent.',
          status: 'supported',
          evidence_refs: ['email_event:synthetic-source'],
          visual_verification_status: 'not_applicable',
        },
        {
          claim_key: 'attachment-linked',
          claim_type: 'attachment_transmission',
          claim_text: 'The inspected message links to the identified source file.',
          status: 'supported',
          evidence_refs: ['attachment:synthetic-source', 'source_file:synthetic-source'],
          visual_verification_status: 'not_applicable',
        },
        {
          claim_key: 'visible-signature-state',
          claim_type: 'visual_signature',
          claim_text: 'The inspected document version is visibly signed.',
          status: 'supported',
          evidence_refs: ['asset_version:synthetic-source'],
          visual_page_refs: [visualRef],
          visual_verification_status: 'verified',
        },
      ],
      chains: [
        {
          chain_key: 'generic-source-chain',
          root_ref: 'email_event:synthetic-source',
          chain_quality: 'complete',
          source_refs: chainRefs,
          steps: fixture.expected.required_chain_kinds.map((kind) => ({
            operation: kind,
            source_ref: `${kind}:synthetic-source`,
          })),
        },
      ],
      files: [
        {
          file_key: 'primary-document',
          source_ref: 'source_file:synthetic-source',
          display_name: 'Synthetic agreement.pdf',
          relevance: 'primary',
          verification_status: 'verified',
          evidence_refs: ['attachment:synthetic-source'],
          visual_page_refs: [visualRef],
        },
      ],
      people: [
        {
          person_key: 'recipient',
          source_ref: 'email_event:synthetic-source',
          display_name: 'Synthetic Recipient',
          relevance: 'primary',
          evidence_refs: ['email_event:synthetic-source'],
        },
      ],
      false_positives: [
        {
          candidate_ref: 'source_file:synthetic-unrelated',
          candidate_label: 'Similar but unrelated document',
          disposition: 'excluded',
          exclusion_reason: 'The immutable source chain does not link this file to the mail event.',
          evidence_refs: ['email_event:synthetic-source'],
        },
      ],
      limitations: [
        {
          limitation_key: 'read-state-unproven',
          category: 'transmission_state',
          severity: 'medium',
          statement: 'No independent evidence establishes that the recipient read the message.',
          source_refs: ['email_event:synthetic-source'],
        },
      ],
      reproduction_steps: [
        {
          step_number: 1,
          operation_key: 'trace-source-chain',
          instruction:
            'Start from the immutable mail event and follow each stored source-chain edge.',
          status: 'completed',
          input_refs: ['email_event:synthetic-source'],
        },
      ],
    }

    expect(() => validateEvidenceDossierInput(input)).not.toThrow()
    expect(input.claims).toHaveLength(fixture.expected.minimum_claim_count)
    expect(input.claims?.every((claim) => (claim.evidence_refs?.length ?? 0) > 0)).toBe(true)
    expect(
      input.claims?.every(
        (claim) =>
          claim.claim_type !== 'visual_signature' ||
          (claim.visual_page_refs?.length ?? 0) > 0 ||
          claim.visual_verification_status === 'unavailable'
      )
    ).toBe(true)
    expect(input.chains?.[0]?.steps?.map((step) => step.operation)).toEqual(
      fixture.expected.required_chain_kinds
    )
    expect(input.false_positives?.length).toBeGreaterThanOrEqual(
      fixture.expected.minimum_false_positive_count
    )
    expect(input.reproduction_steps?.length).toBeGreaterThanOrEqual(
      fixture.expected.minimum_reproduction_step_count
    )
  })
})
