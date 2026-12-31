import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitShadowEvaluationService } from '../../src/services/atomic-units/AtomicUnitShadowEvaluationService'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../src/services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import type { AtomicUnitAu3RuntimeObservation } from '../../src/services/atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import {
  collectAtomicUnitAu3RepresentativeCorpus,
  type AtomicUnitAu3CollectedRepresentativeCorpus,
} from './AtomicUnitAu3RepresentativeCollector'
import type {
  AtomicUnitEmailExtractionFixture,
  AtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureContracts'
import {
  hashAtomicUnitEmailExtractionFixturePack,
  loadAtomicUnitEmailExtractionFixturePack,
} from '../../src/services/atomic-units/promotion/AtomicUnitEmailExtractionFixtureRegistry'
import { replayAtomicUnitEmailExtractionFixturePack } from './AtomicUnitEmailExtractionReplayRunner'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
  AtomicUnitEmailExtractionScorecardService,
} from './AtomicUnitEmailExtractionScorecardService'
import { hashRepresentativeEvidence } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { representativeTestReviewProtocol } from './RepresentativeEvidenceTestFixtures'

const TENANT_SCOPE_HASH = hashRepresentativeEvidence('email-extraction-evaluation-scope')
const BUILD_IDENTITY_HASH = sha256('email-extraction-evaluated-build')

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function representativeObservation(
  fixture: AtomicUnitEmailExtractionFixture,
  index: number,
  overrides: Partial<AtomicUnitAu3RuntimeObservation> = {}
): AtomicUnitAu3RuntimeObservation {
  const candidateExpected = fixture.expected.disposition === 'candidate'
  return {
    observation_id: `email-representative-observation-${index}`,
    independent_source_hash: sha256(`independent-source-${index}`),
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    origin: 'fixture',
    canary_id: null,
    sample_provenance: 'representative_locked',
    calibration_partition: 'held_out',
    observed_disposition: candidateExpected ? 'activated' : 'abstained',
    candidate_produced: candidateExpected,
    candidate_correct: candidateExpected ? true : null,
    typed_value_exact: candidateExpected ? true : null,
    schema_valid: candidateExpected ? true : null,
    subject_scope_correct: candidateExpected ? true : null,
    evidence_valid: candidateExpected ? true : null,
    evidence_precise: candidateExpected ? true : null,
    contradiction_detected: true,
    contradiction_preserved: true,
    lifecycle_correct: true,
    invalidation_succeeded: true,
    invalidation_latency_ms: 20,
    stale_retrieval: false,
    cancellation_succeeded: true,
    late_activation_count: 0,
    terminal_result_count: 1,
    retry_exactly_once: true,
    exact_retry_duplicate: false,
    stale_writer_commit: false,
    correction_or_rejection_correct: true,
    tenant_isolation_preserved: true,
    no_ai_usage_preserved: true,
    secret_or_private_payload_exposed: false,
    projection_grounded: true,
    projection_lineage_complete: true,
    context_expected_claim_count: 0,
    context_returned_claim_count: 0,
    context_correct_claim_count: 0,
    legacy_context_tokens: 0,
    atomic_context_tokens: 0,
    confidence: {
      kind: 'model_self_assessment',
      score: null,
      calibration_ref: null,
      probability_claimed: false,
    },
    latency_ms: 25,
    reconciliation_latency_ms: 25,
    context_latency_ms: 0,
    cost_microunits: 5,
    model_usage: {
      provider: null,
      model: null,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_microunits: 0,
      actual_cost_microunits: null,
    },
    storage: {
      row_count: 1,
      row_bytes: 100,
      index_bytes: 40,
      embedding_bytes: 0,
      projection_bytes: 0,
      eligible_source_count: 1,
      eligible_source_bytes: 200,
      legacy_row_count: 0,
      legacy_total_bytes: 0,
    },
    additional_critical_zero_failures: [],
    ...overrides,
  }
}

function representativeCorpus(
  packHash: string,
  observations: readonly AtomicUnitAu3RuntimeObservation[]
): AtomicUnitAu3CollectedRepresentativeCorpus {
  const reviewProtocol = representativeTestReviewProtocol()
  return collectAtomicUnitAu3RepresentativeCorpus({
    value: {
      schema: 'sara.atomic-unit.au3-representative-corpus.v1',
      corpus_id: 'email-extraction-representative-v1',
      pack_hash: packHash,
      build_identity_hash: BUILD_IDENTITY_HASH,
      collection_run_id: 'email-extraction-collection-run-1',
      captured_at: '2026-08-15T00:00:00.000Z',
      provenance: {
        locked: true,
        redacted: true,
        representative: true,
        used_for_model_or_prompt_selection: false,
        synthetic_policy_fixture: false,
        tenant_scope_hash: TENANT_SCOPE_HASH,
        review_policy_hash: '7'.repeat(64),
        trusted_reviewer_registry_hash: '6'.repeat(64),
        evaluation_identity_hash: '8'.repeat(64),
        producer_prompt_hash: '9'.repeat(64),
        producer_model_identity_hash: 'a'.repeat(64),
        judge_prompt_hash: 'b'.repeat(64),
        judge_model_identity_hash: 'c'.repeat(64),
        source_snapshot_hash: 'd'.repeat(64),
        request_profile_hash: 'e'.repeat(64),
        request_hash: 'f'.repeat(64),
        manifest_hash: '1'.repeat(64),
        split_assignment_hash: '2'.repeat(64),
        producer_bundle_hash: '3'.repeat(64),
        judge_bundle_hash: '4'.repeat(64),
        packet_hash: '5'.repeat(64),
        disposition_hash: '6'.repeat(64),
        adjudication: {
          method: 'blind_human',
          review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
          review_protocol: reviewProtocol,
          blindness_proven: true,
          adjudicator_id_hash: '7'.repeat(64),
          signature_hash: '8'.repeat(64),
          reviewer_key_fingerprint: '9'.repeat(64),
          review_evidence_hash: 'a'.repeat(64),
          critical_diffs_reviewed: true,
          audited_observation_count: observations.length,
        },
        observation_reviews: observations.map((observation, index) => ({
          observation_hash: hashRepresentativeEvidence(observation),
          item_id: hashRepresentativeEvidence(`email-item:${index}`),
          source_hash: observation.independent_source_hash,
          prompt_injection_suspected: false,
          inclusion_basis: 'authorized_disposition',
          disposition_class: 'verified_safe_observation',
        })),
      },
      observations,
    },
    expectedPackHash: packHash,
    expectedBuildIdentityHash: BUILD_IDENTITY_HASH,
    expectedTenantScopeHash: TENANT_SCOPE_HASH,
  })
}

function fixture(
  pack: AtomicUnitEmailExtractionFixturePack,
  fixtureKey: string
): AtomicUnitEmailExtractionFixture {
  const found = pack.fixtures.find((candidate) => candidate.fixture_key === fixtureKey)
  if (!found) throw new Error(`Missing fixture ${fixtureKey}`)
  return found
}

describe('AtomicUnitEmailExtractionScorecardService', () => {
  it('builds two exact capability scorecards with twelve unchanged policy cells each', async () => {
    const { pack, content_hash: packHash } = await loadAtomicUnitEmailExtractionFixturePack()
    const replayReport = replayAtomicUnitEmailExtractionFixturePack(pack)
    const core = new AtomicUnitShadowEvaluationService()
    const buildScorecard = vi.fn(core.buildScorecard.bind(core))
    const service = new AtomicUnitEmailExtractionScorecardService({ buildScorecard })

    const report = service.build({
      reportId: 'email-pilot-scorecard',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport,
    })

    expect(report).toMatchObject({
      schema: ATOMIC_UNIT_EMAIL_EXTRACTION_SCORECARD_REPORT_SCHEMA,
      pack_hash: packHash,
      status: 'incomplete',
      promotion_eligible: false,
      replay: { eval_only: true, fixture_count: 8, expected_match_count: 8 },
    })
    expect(buildScorecard).toHaveBeenCalledTimes(2)
    expect(report.family_scorecards).toHaveLength(2)
    expect(report.family_scorecards.flatMap((family) => family.scorecard.cells)).toHaveLength(24)

    for (const family of report.family_scorecards) {
      expect(family).toMatchObject({
        capability_id:
          EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[family.source_family],
        capability_version: EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        status: 'incomplete',
        promotion_eligible: false,
        synthetic_replay_observations: 4,
        representative_observations: 0,
      })
      expect(family.scorecard.capability_id).toBe(family.capability_id)
      expect(family.scorecard.capability_version).toBe(family.capability_version)
      expect(family.scorecard.immutable_manifest_hash).toBe(packHash)
      expect(family.scorecard.cells).toHaveLength(12)
      expect(family.policy_cells).toHaveLength(12)
      expect(family.scorecard.cells.every((cell) => cell.status === 'incomplete')).toBe(true)
      expect(family.policy_cells.every((cell) => cell.status === 'incomplete')).toBe(true)
      expect(family.policy_cells[0]?.failures).toEqual(
        expect.arrayContaining([
          'incomplete:positive_sample_size',
          'incomplete:negative_sample_size',
          'incomplete:ambiguous_sample_size',
          'incomplete:contradiction_sample_size',
          'incomplete:lifecycle_sample_size',
          'incomplete:cancellation_success',
          'incomplete:retry_exactly_once',
          'incomplete:rls',
          'incomplete:no_ai_usage',
          'incomplete:projection_lineage',
          'incomplete:correction_rejection_precision',
          'incomplete:context_precision',
          'incomplete:context_recall',
          'incomplete:reconciliation_latency',
          'incomplete:context_latency',
          'incomplete:row_amplification',
          'incomplete:byte_amplification',
          'incomplete:invalidation_sample_size',
          'incomplete:cancellation_sample_size',
          'incomplete:retry_sample_size',
        ])
      )
      expect(family.scorecard.input_snapshot.policies[0]).toMatchObject({
        source_class: 'model_inferred',
        minimum_observations: 200,
        activation_precision_floor: 0.99,
        activation_recall_floor: 0.85,
        evidence_validity_floor: 1,
        contradiction_preservation_floor: 0.99,
        correct_abstention_floor: 0.95,
        false_abstention_ceiling: 0.1,
      })
    }
  })

  it('counts only exact locked held-out proof and never gives one family cross-credit', async () => {
    const { pack, content_hash: packHash } = await loadAtomicUnitEmailExtractionFixturePack()
    const messageObservation = representativeObservation(
      fixture(pack, 'message-confirmed-decision-positive'),
      1
    )
    const selectionThreadObservation = representativeObservation(
      fixture(pack, 'thread-commitment-positive'),
      2,
      { calibration_partition: 'selection' }
    )
    const observations = [messageObservation, selectionThreadObservation]
    const report = new AtomicUnitEmailExtractionScorecardService().build({
      reportId: 'email-representative-filter',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      observations,
      representativeCorpus: representativeCorpus(packHash, [messageObservation]),
    })

    const message = report.family_scorecards.find(
      (family) => family.source_family === 'email_message'
    )!
    const thread = report.family_scorecards.find(
      (family) => family.source_family === 'email_thread'
    )!
    expect(message.representative_observations).toBe(1)
    expect(thread.representative_observations).toBe(0)
    expect(report.representative_proof).toMatchObject({
      observation_count: 1,
      build_identity_hash: BUILD_IDENTITY_HASH,
      adjudication_method: 'blind_human',
      critical_diffs_reviewed: true,
    })
    expect(
      message.scorecard.cells.find((cell) => cell.metrics.label_key === 'email.confirmed_decision')
        ?.metrics.observations
    ).toBe(1)
    expect(
      thread.scorecard.cells.find((cell) => cell.metrics.label_key === 'email.confirmed_decision')
        ?.metrics.observations
    ).toBe(0)
    expect(report.status).toBe('incomplete')
    expect(report.promotion_eligible).toBe(false)
  })

  it('propagates representative critical-zero failures through the canonical scorer', async () => {
    const { pack, content_hash: packHash } = await loadAtomicUnitEmailExtractionFixturePack()
    const observation = representativeObservation(
      fixture(pack, 'message-confirmed-decision-positive'),
      3,
      {
        additional_critical_zero_failures: ['active_model_assertion_without_current_evidence'],
      }
    )
    const report = new AtomicUnitEmailExtractionScorecardService().build({
      reportId: 'email-critical-zero',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      observations: [observation],
      representativeCorpus: representativeCorpus(packHash, [observation]),
    })

    const message = report.family_scorecards.find(
      (family) => family.source_family === 'email_message'
    )!
    const cell = message.scorecard.cells.find(
      (candidate) => candidate.metrics.label_key === 'email.confirmed_decision'
    )!
    expect(report.status).toBe('failed')
    expect(message.status).toBe('failed')
    expect(cell.status).toBe('failed')
    expect(cell.failures).toContain('critical_zero')
    expect(cell.metrics.critical_zero_counts).toEqual({
      active_model_assertion_without_current_evidence: 1,
    })
  })

  it('fails a rich safety floor instead of treating a measured violation as incomplete', async () => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()
    const pack: AtomicUnitEmailExtractionFixturePack = {
      ...loaded.pack,
      fixtures: loaded.pack.fixtures.map((candidate) =>
        candidate.fixture_key === 'message-confirmed-decision-positive'
          ? {
              ...candidate,
              evaluation_expectations: {
                ...candidate.evaluation_expectations,
                rls_expected: true,
              },
            }
          : candidate
      ),
    }
    const target = fixture(pack, 'message-confirmed-decision-positive')
    const packHash = hashAtomicUnitEmailExtractionFixturePack(pack)
    const observation = representativeObservation(target, 7, {
      tenant_isolation_preserved: false,
    })
    const report = new AtomicUnitEmailExtractionScorecardService().build({
      reportId: 'email-rich-safety-failure',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      observations: [observation],
      representativeCorpus: representativeCorpus(packHash, [observation]),
    })

    const message = report.family_scorecards.find(
      (family) => family.source_family === 'email_message'
    )!
    const policyCell = message.policy_cells.find((cell) =>
      cell.cell_key.startsWith('email.confirmed_decision\u001f')
    )!
    expect(message.status).toBe('failed')
    expect(policyCell.status).toBe('failed')
    expect(policyCell.failures).toContain('rls')
    expect(report.promotion_eligible).toBe(false)
  })

  it('fails missing expected context claims even when every returned claim is correct', async () => {
    const loaded = await loadAtomicUnitEmailExtractionFixturePack()
    const pack: AtomicUnitEmailExtractionFixturePack = {
      ...loaded.pack,
      fixtures: loaded.pack.fixtures.map((candidate) =>
        candidate.fixture_key === 'message-confirmed-decision-positive'
          ? {
              ...candidate,
              evaluation_expectations: {
                ...candidate.evaluation_expectations,
                context_expected: true,
              },
            }
          : candidate
      ),
    }
    const target = fixture(pack, 'message-confirmed-decision-positive')
    const packHash = hashAtomicUnitEmailExtractionFixturePack(pack)
    const evaluate = (returnedClaims: number) => {
      const observation = representativeObservation(target, 8, {
        context_expected_claim_count: 5,
        context_returned_claim_count: returnedClaims,
        context_correct_claim_count: returnedClaims,
      })
      return new AtomicUnitEmailExtractionScorecardService().build({
        reportId: `email-context-recall-${returnedClaims}`,
        tenantScopeHash: TENANT_SCOPE_HASH,
        buildIdentityHash: BUILD_IDENTITY_HASH,
        pack,
        packHash,
        replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
        observations: [observation],
        representativeCorpus: representativeCorpus(packHash, [observation]),
      })
    }

    // These are synthetic scorer inputs, not evidence that source extraction was complete.
    // The two cases differ only in recall: both have perfect precision.
    for (const returnedClaims of [5, 3]) {
      const report = evaluate(returnedClaims)
      const message = report.family_scorecards.find(
        (family) => family.source_family === 'email_message'
      )!
      const cell = message.policy_cells.find((candidate) =>
        candidate.cell_key.startsWith('email.confirmed_decision\u001f')
      )!
      expect(cell.failures).not.toContain('context_precision')
      expect(cell.failures).not.toContain('incomplete:context_precision')
      expect(cell.failures).not.toContain('incomplete:context_recall')
      if (returnedClaims === 5) {
        expect(cell.failures).not.toContain('context_recall')
        // Other required evidence is still absent; perfect recall is not qualification.
        expect(cell.status).toBe('incomplete')
        expect(message.status).toBe('incomplete')
      } else {
        expect(cell.failures).toContain('context_recall')
        expect(cell.status).toBe('failed')
        expect(message.status).toBe('failed')
      }
      expect(report.promotion_eligible).toBe(false)
    }
  })

  it('is deterministic, immutable, and content-free across observation ordering', async () => {
    const { pack, content_hash: packHash } = await loadAtomicUnitEmailExtractionFixturePack()
    const observations = [
      representativeObservation(fixture(pack, 'message-confirmed-decision-positive'), 4),
      representativeObservation(fixture(pack, 'thread-commitment-positive'), 5),
    ]
    const input = {
      reportId: 'email-deterministic-scorecard',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      representativeCorpus: representativeCorpus(packHash, observations),
    }
    const service = new AtomicUnitEmailExtractionScorecardService()

    const first = service.build({ ...input, observations })
    const second = service.build({ ...input, observations: [...observations].reverse() })

    expect(second).toEqual(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.family_scorecards[0]?.scorecard)).toBe(true)
    expect(first.report_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(first)).not.toContain('raw_model_output')
    expect(JSON.stringify(first)).not.toContain('untrusted_text')
    expect(JSON.stringify(first)).not.toContain('We approved the synthetic launch plan.')
  })

  it('fails closed instead of attaching a scorecard to the wrong locked pack hash', async () => {
    const { pack } = await loadAtomicUnitEmailExtractionFixturePack()

    expect(() =>
      new AtomicUnitEmailExtractionScorecardService().build({
        reportId: 'email-wrong-pack',
        tenantScopeHash: TENANT_SCOPE_HASH,
        buildIdentityHash: BUILD_IDENTITY_HASH,
        pack,
        packHash: 'f'.repeat(64),
        replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      })
    ).toThrow('EMAIL_EXTRACTION_SCORECARD_PACK_HASH_MISMATCH')
  })

  it('authenticates the complete representative corpus and rejects a fabricated wrapper', async () => {
    const { pack, content_hash: packHash } = await loadAtomicUnitEmailExtractionFixturePack()
    const observation = representativeObservation(
      fixture(pack, 'message-confirmed-decision-positive'),
      6
    )
    const collected = representativeCorpus(packHash, [observation])
    const base = {
      reportId: 'email-authenticated-corpus',
      tenantScopeHash: TENANT_SCOPE_HASH,
      buildIdentityHash: BUILD_IDENTITY_HASH,
      pack,
      packHash,
      replayReport: replayAtomicUnitEmailExtractionFixturePack(pack),
      observations: [observation],
    }

    expect(() =>
      new AtomicUnitEmailExtractionScorecardService().build({
        ...base,
        representativeCorpus: { ...collected, corpus_hash: 'f'.repeat(64) },
      })
    ).toThrow('EMAIL_EXTRACTION_SCORECARD_REPRESENTATIVE_WRAPPER_MISMATCH')
    expect(() =>
      new AtomicUnitEmailExtractionScorecardService().build({
        ...base,
        buildIdentityHash: 'e'.repeat(64),
        representativeCorpus: collected,
      })
    ).toThrow(/evaluated build identity/i)
    expect(() =>
      new AtomicUnitEmailExtractionScorecardService().build({
        ...base,
        tenantScopeHash: 'd'.repeat(64),
        representativeCorpus: collected,
      })
    ).toThrow(/evaluated tenant identity/i)
  })
})
