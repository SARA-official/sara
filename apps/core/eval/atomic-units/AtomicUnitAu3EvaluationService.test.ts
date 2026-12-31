import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { buildAtomicUnitAu3CanaryEvidence } from './AtomicUnitAu3CanaryEvidence'
import { ATOMIC_UNIT_AU3_REQUIRED_POLICY_CELLS } from './AtomicUnitAu3Contracts'
import type {
  AtomicUnitAu3Fixture,
  AtomicUnitAu3RuntimeObservation,
} from './AtomicUnitAu3Contracts'
import { AtomicUnitAu3EvaluationService } from './AtomicUnitAu3EvaluationService'
import { loadAtomicUnitAu3FixturePack } from './AtomicUnitAu3FixtureRegistry'
import { collectAtomicUnitAu3RepresentativeCorpus } from './AtomicUnitAu3RepresentativeCollector'
import { hashRepresentativeEvidence } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { representativeTestReviewProtocol } from './RepresentativeEvidenceTestFixtures'

function representativeReviewBinding(observations: readonly AtomicUnitAu3RuntimeObservation[]) {
  const reviewProtocol = representativeTestReviewProtocol()
  return {
    tenant_scope_hash: hashRepresentativeEvidence('tenant-a'),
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
      method: 'blind_human' as const,
      review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
      review_protocol: reviewProtocol,
      blindness_proven: true,
      adjudicator_id_hash: '7'.repeat(64),
      signature_hash: '8'.repeat(64),
      reviewer_key_fingerprint: '9'.repeat(64),
      review_evidence_hash: 'a'.repeat(64),
      critical_diffs_reviewed: true as const,
      audited_observation_count: observations.length,
    },
    observation_reviews: observations.map((observation, index) => ({
      observation_hash: hashRepresentativeEvidence(observation),
      item_id: hashRepresentativeEvidence(`item:${index}`),
      source_hash: observation.independent_source_hash,
      prompt_injection_suspected: false,
      inclusion_basis: 'authorized_disposition' as const,
      disposition_class: 'verified_safe_observation' as const,
    })),
  }
}

function observationFor(
  fixture: AtomicUnitAu3Fixture,
  index: number
): AtomicUnitAu3RuntimeObservation {
  const disposition =
    fixture.expected.disposition === 'activate'
      ? 'activated'
      : fixture.expected.disposition === 'abstain'
        ? 'abstained'
        : fixture.expected.disposition === 'reject'
          ? 'rejected'
          : 'needs_review'
  return {
    observation_id: `${fixture.fixture_key}:${index}`,
    independent_source_hash: createHash('sha256')
      .update(`${fixture.fixture_key}:${index}`)
      .digest('hex'),
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    origin: 'fixture',
    canary_id: null,
    sample_provenance: 'synthetic_policy_fixture',
    calibration_partition: 'not_applicable',
    observed_disposition: disposition,
    candidate_produced: fixture.expected.candidate_produced,
    candidate_correct: fixture.expected.candidate_produced ? true : null,
    typed_value_exact: fixture.expected.candidate_produced ? true : null,
    schema_valid: fixture.expected.candidate_produced ? true : null,
    subject_scope_correct: fixture.expected.candidate_produced ? true : null,
    evidence_valid: fixture.expected.evidence_expected ? true : null,
    evidence_precise: fixture.expected.evidence_expected ? true : null,
    contradiction_detected: fixture.expected.contradiction_expected ? true : null,
    contradiction_preserved: fixture.expected.contradiction_expected ? true : null,
    lifecycle_correct: fixture.expected.lifecycle_expected ? true : null,
    invalidation_succeeded: fixture.expected.invalidation_expected ? true : null,
    invalidation_latency_ms: fixture.expected.invalidation_expected ? 10 : null,
    stale_retrieval: false,
    cancellation_succeeded: fixture.expected.cancellation_expected ? true : null,
    late_activation_count: 0,
    terminal_result_count: 1,
    retry_exactly_once: fixture.expected.retry_expected ? true : null,
    exact_retry_duplicate: false,
    stale_writer_commit: false,
    correction_or_rejection_correct: fixture.expected.correction_or_rejection_expected
      ? true
      : null,
    tenant_isolation_preserved: fixture.expected.rls_expected ? true : null,
    no_ai_usage_preserved: fixture.expected.no_ai_usage_expected ? true : null,
    secret_or_private_payload_exposed: false,
    projection_grounded: fixture.expected.projection_expected ? true : null,
    projection_lineage_complete: fixture.expected.projection_expected ? true : null,
    context_expected_claim_count: fixture.expected.context_expected ? 2 : 0,
    context_returned_claim_count: fixture.expected.context_expected ? 2 : 0,
    context_correct_claim_count: fixture.expected.context_expected ? 2 : 0,
    legacy_context_tokens: fixture.expected.context_expected ? 100 : 0,
    atomic_context_tokens: fixture.expected.context_expected ? 60 : 0,
    confidence: {
      kind: fixture.source_class === 'model_inferred' ? 'model_self_assessment' : 'deterministic',
      score: fixture.source_class === 'model_inferred' ? 0.9 : null,
      calibration_ref: null,
      probability_claimed: false,
    },
    latency_ms: 10,
    reconciliation_latency_ms: 10,
    context_latency_ms: 5,
    cost_microunits: 1,
    model_usage: {
      provider: fixture.source_class === 'model_inferred' ? 'fixture-provider' : null,
      model: fixture.source_class === 'model_inferred' ? 'fixture-model' : null,
      input_tokens: fixture.source_class === 'model_inferred' ? 10 : 0,
      output_tokens: fixture.source_class === 'model_inferred' ? 2 : 0,
      estimated_cost_microunits: fixture.source_class === 'model_inferred' ? 1 : 0,
      actual_cost_microunits: null,
    },
    storage: {
      row_count: 1,
      row_bytes: 100,
      index_bytes: 10,
      embedding_bytes: 0,
      projection_bytes: 0,
      eligible_source_count: 1,
      eligible_source_bytes: 200,
      legacy_row_count: 1,
      legacy_total_bytes: 200,
    },
    additional_critical_zero_failures: [],
  }
}

describe('AtomicUnitAu3EvaluationService', () => {
  it('locks every AU0 pilot label/source cell to its non-aggregate threshold', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()

    expect(loaded.pack.cell_policies).toHaveLength(42)
    expect(
      loaded.pack.cell_policies.map((policy) => ({
        label_key: policy.label_key,
        source_class: policy.source_class,
        source_family: policy.source_family,
      }))
    ).toEqual(ATOMIC_UNIT_AU3_REQUIRED_POLICY_CELLS)

    for (const policy of loaded.pack.cell_policies) {
      expect(policy.invalidation_latency_p95_max_ms).toBe(2_000)
      expect(policy.byte_amplification_max).toBe(3)
      expect(policy.rls_success_floor).toBe(1)
      expect(policy.no_ai_usage_success_floor).toBe(1)
      expect(policy.cancellation_success_floor).toBe(1)
      expect(policy.retry_exactly_once_floor).toBe(1)
    }

    const canonical = loaded.pack.cell_policies.filter(
      (policy) => policy.source_class === 'canonical_source'
    )
    expect(canonical.every((policy) => policy.minimum_observations === 200)).toBe(true)
    expect(canonical.every((policy) => policy.activation_precision_floor === 1)).toBe(true)
    expect(canonical.every((policy) => policy.activation_recall_floor === 1)).toBe(true)

    const visual = loaded.pack.cell_policies.filter((policy) =>
      ['document.signature_state', 'document.stamp_state'].includes(policy.label_key)
    )
    expect(visual).toHaveLength(2)
    expect(visual.every((policy) => policy.source_class === 'source_explicit')).toBe(true)
    expect(visual.every((policy) => policy.minimum_observations === 150)).toBe(true)
    expect(visual.every((policy) => policy.activation_precision_floor === 1)).toBe(true)
    expect(visual.every((policy) => policy.activation_recall_floor === 0.95)).toBe(true)

    const memory = loaded.pack.cell_policies.filter(
      (policy) => policy.source_family === 'memory_firewall'
    )
    expect(memory).toHaveLength(4)
    expect(memory.every((policy) => policy.minimum_observations === 150)).toBe(true)
    expect(memory.every((policy) => policy.activation_precision_floor === 1)).toBe(true)
    expect(memory.every((policy) => policy.activation_recall_floor === 0.95)).toBe(true)
  })

  it('loads the redacted locked representative pack and stays incomplete without canaries', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    expect(loaded.content_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(loaded.pack)).toBe(true)

    const report = new AtomicUnitAu3EvaluationService().evaluate({
      reportId: 'au3-fixtures-only',
      tenantScopeHash: createHash('sha256').update('tenant-a').digest('hex'),
      pack: loaded.pack,
      packHash: loaded.content_hash,
      observations: loaded.pack.fixtures.map(observationFor),
    })

    expect(report.status).toBe('incomplete')
    expect(report.missing_canary_source_families).toEqual([
      'initiative',
      'dam_document',
      'chat_explicit',
      'memory_firewall',
    ])
    expect(report.capability_scorecards.every((item) => item.status === 'incomplete')).toBe(true)
    expect(report.capability_scorecards.every((item) => item.decision === 'retain_shadow')).toBe(
      true
    )
    expect(
      report.cells.reduce(
        (sum, cell) => sum + cell.operational_metrics.lifecycle_samples.invalidation,
        0
      )
    ).toBe(0)
    expect(
      report.cells.reduce(
        (sum, cell) => sum + cell.operational_metrics.lifecycle_samples.cancellation,
        0
      )
    ).toBe(0)
    expect(
      report.cells.reduce((sum, cell) => sum + cell.operational_metrics.lifecycle_samples.retry, 0)
    ).toBe(0)
    expect(report.cells.every((cell) => cell.operational_metrics.rls_success_rate === null)).toBe(
      true
    )
    expect(
      report.cells.every((cell) => cell.operational_metrics.no_ai_usage_success_rate === null)
    ).toBe(true)
    expect(report.cells.every((cell) => cell.operational_metrics.context_precision === null)).toBe(
      true
    )
    expect(
      report.cells.reduce((sum, cell) => sum + cell.operational_metrics.model_usage.input_tokens, 0)
    ).toBe(0)
    expect(report.cells.every((cell) => cell.operational_metrics.row_amplification === null)).toBe(
      true
    )
    expect(
      report.cells.every((cell) => cell.operational_metrics.index_amplification === null)
    ).toBe(true)
    expect(report.consumer_promotion_allowed).toBe(false)
  })

  it('fails the critical gate when an uncalibrated score is presented as probability', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const observations = loaded.pack.fixtures.map(observationFor)
    observations[0] = {
      ...observations[0]!,
      confidence: {
        kind: 'ranking_only',
        score: 0.99,
        calibration_ref: null,
        probability_claimed: true,
      },
    }
    const report = new AtomicUnitAu3EvaluationService().evaluate({
      reportId: 'au3-uncalibrated-probability',
      tenantScopeHash: createHash('sha256').update('tenant-a').digest('hex'),
      pack: loaded.pack,
      packHash: loaded.content_hash,
      observations,
    })

    expect(report.status).toBe('failed')
    expect(report.cases.flatMap((item) => item.critical_zero_failures)).toContain(
      'probability_like_uncalibrated_confidence'
    )
  })

  it('converts a bounded temporary-tenant smoke into hash-only canary evidence', () => {
    const bundle = buildAtomicUnitAu3CanaryEvidence({
      smokeOutput: {
        schema: 'sara.atomic-units.au2-memory-smoke.v1',
        passed: true,
        rollout_stage: 'shadow',
        model_calls: 0,
        provider_calls: 0,
        consumer_reads_enabled: false,
        cleanup_verified: true,
        primary_record_count: 1,
        primary_reused_on_retry: true,
        shadow_candidate_count: 1,
        canonical_unit_count: 1,
        primary_write_preceded_shadow: true,
      },
      capturedAt: '2026-07-13T05:00:00.000Z',
      wallClockMs: 25,
      build: {
        service_version: 'test-build',
        build_commit: '1234567',
        build_time: '2026-07-13T04:59:00.000Z',
      },
    })

    expect(bundle.evidence.source_family).toBe('memory_firewall')
    expect(bundle.evidence.artifact_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(bundle.observations).toHaveLength(1)
    expect(bundle.evidence.measurement_status).toBe('incomplete')
    expect(bundle.observations[0]?.lifecycle_correct).toBeNull()
    expect(bundle.observations[0]?.tenant_isolation_preserved).toBeNull()
    expect(bundle.observations[0]?.no_ai_usage_preserved).toBeNull()
    expect(JSON.stringify(bundle)).not.toContain('primary_write_preceded_shadow')
  })

  it('keeps production-safe canaries out of representative cell thresholds', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const bundle = buildAtomicUnitAu3CanaryEvidence({
      smokeOutput: {
        schema: 'sara.atomic-units.au2-memory-smoke.v1',
        passed: true,
        rollout_stage: 'shadow',
        model_calls: 0,
        provider_calls: 0,
        consumer_reads_enabled: false,
        cleanup_verified: true,
        primary_record_count: 1,
        primary_reused_on_retry: true,
        shadow_candidate_count: 1,
        canonical_unit_count: 1,
        primary_write_preceded_shadow: true,
      },
      capturedAt: '2026-07-13T05:00:00.000Z',
      wallClockMs: 25,
      fixturePackHash: loaded.content_hash,
      build: {
        service_version: 'test-build',
        build_commit: '1234567',
        build_time: '2026-07-13T04:59:00.000Z',
      },
    })

    const report = new AtomicUnitAu3EvaluationService().evaluate({
      reportId: 'au3-canary-not-representative',
      tenantScopeHash: createHash('sha256').update('tenant-a').digest('hex'),
      pack: loaded.pack,
      packHash: loaded.content_hash,
      observations: bundle.observations,
      canaries: [bundle.evidence],
    })
    const memoryScorecard = report.capability_scorecards.find(
      (scorecard) => scorecard.source_family === 'memory_firewall'
    )
    const memoryCell = report.cells.find((cell) => cell.source_family === 'memory_firewall')

    expect(report.canary_coverage.memory_firewall).toBe(0)
    expect(memoryScorecard).toMatchObject({
      status: 'incomplete',
      representative_observations: 0,
      decision: 'retain_shadow',
    })
    expect(memoryCell?.operational_metrics.retry_exactly_once_rate).toBeNull()
    expect(memoryCell?.operational_metrics.lifecycle_samples.retry).toBe(0)
  })

  it('rejects duplicate independent source identity even when observation ids differ', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const fixture = loaded.pack.fixtures[0]!
    const first = observationFor(fixture, 0)
    const duplicate = {
      ...observationFor(fixture, 1),
      independent_source_hash: first.independent_source_hash,
    }

    expect(() =>
      new AtomicUnitAu3EvaluationService().evaluate({
        reportId: 'au3-duplicate-source',
        tenantScopeHash: createHash('sha256').update('tenant-a').digest('hex'),
        pack: loaded.pack,
        packHash: loaded.content_hash,
        observations: [first, duplicate],
      })
    ).toThrow(/duplicate AU3 independent source observation/i)
  })

  it('collects only redacted locked representative observations for the exact pack', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const fixture = loaded.pack.fixtures[0]!
    const observation = {
      ...observationFor(fixture, 0),
      sample_provenance: 'representative_locked' as const,
      calibration_partition: 'held_out' as const,
    }
    const value = {
      schema: 'sara.atomic-unit.au3-representative-corpus.v1',
      corpus_id: 'representative-au3-v1',
      pack_hash: loaded.content_hash,
      build_identity_hash: 'a'.repeat(64),
      collection_run_id: 'collection-run-1',
      captured_at: '2026-07-13T05:00:00.000Z',
      provenance: {
        locked: true,
        redacted: true,
        representative: true,
        used_for_model_or_prompt_selection: false,
        synthetic_policy_fixture: false,
        ...representativeReviewBinding([observation]),
      },
      observations: [observation],
    }

    const collected = collectAtomicUnitAu3RepresentativeCorpus({
      value,
      expectedPackHash: loaded.content_hash,
      expectedBuildIdentityHash: 'a'.repeat(64),
      expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
    })
    expect(collected.corpus_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(collected.observations).toHaveLength(1)
    expect(() =>
      collectAtomicUnitAu3RepresentativeCorpus({
        value,
        expectedPackHash: 'f'.repeat(64),
        expectedBuildIdentityHash: 'a'.repeat(64),
        expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
      })
    ).toThrow(/does not match the locked AU3 fixture pack/i)

    expect(() =>
      collectAtomicUnitAu3RepresentativeCorpus({
        value: {
          ...value,
          observations: [{ ...observation, calibration_partition: 'selection' }],
        },
        expectedPackHash: loaded.content_hash,
        expectedBuildIdentityHash: 'a'.repeat(64),
        expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
      })
    ).toThrow(/must be held out from selection/i)

    expect(() =>
      collectAtomicUnitAu3RepresentativeCorpus({
        value,
        expectedPackHash: loaded.content_hash,
        expectedBuildIdentityHash: 'f'.repeat(64),
        expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
      })
    ).toThrow(/build identity/i)

    expect(() =>
      collectAtomicUnitAu3RepresentativeCorpus({
        value: {
          ...value,
          provenance: { ...value.provenance, adjudication: undefined },
        },
        expectedPackHash: loaded.content_hash,
        expectedBuildIdentityHash: 'a'.repeat(64),
        expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
      })
    ).toThrow(/adjudication/i)
  })

  it('binds representative counts and report identity to the collected held-out corpus', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const fixture = loaded.pack.fixtures[0]!
    const observation = {
      ...observationFor(fixture, 0),
      sample_provenance: 'representative_locked' as const,
      calibration_partition: 'held_out' as const,
    }
    const corpusValue = (corpusId: string) => ({
      schema: 'sara.atomic-unit.au3-representative-corpus.v1' as const,
      corpus_id: corpusId,
      pack_hash: loaded.content_hash,
      build_identity_hash: 'a'.repeat(64),
      collection_run_id: 'collection-run-1',
      captured_at: '2026-07-13T05:00:00.000Z',
      provenance: {
        locked: true as const,
        redacted: true as const,
        representative: true as const,
        used_for_model_or_prompt_selection: false as const,
        synthetic_policy_fixture: false as const,
        ...representativeReviewBinding([observation]),
      },
      observations: [observation],
    })
    const firstCorpus = collectAtomicUnitAu3RepresentativeCorpus({
      value: corpusValue('representative-au3-v1'),
      expectedPackHash: loaded.content_hash,
      expectedBuildIdentityHash: 'a'.repeat(64),
      expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
    })
    const secondCorpus = collectAtomicUnitAu3RepresentativeCorpus({
      value: corpusValue('representative-au3-v2'),
      expectedPackHash: loaded.content_hash,
      expectedBuildIdentityHash: 'a'.repeat(64),
      expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
    })
    const evaluate = (representativeCorpus?: typeof firstCorpus) =>
      new AtomicUnitAu3EvaluationService().evaluate({
        reportId: 'au3-corpus-binding',
        tenantScopeHash: createHash('sha256').update('tenant-a').digest('hex'),
        pack: loaded.pack,
        packHash: loaded.content_hash,
        observations: [observation],
        representativeCorpus,
      })

    const unbound = evaluate()
    const first = evaluate(firstCorpus)
    const second = evaluate(secondCorpus)
    expect(
      unbound.capability_scorecards.reduce(
        (sum, scorecard) => sum + scorecard.representative_observations,
        0
      )
    ).toBe(0)
    expect(
      first.capability_scorecards.reduce(
        (sum, scorecard) => sum + scorecard.representative_observations,
        0
      )
    ).toBe(1)
    expect(first.representative_corpus?.corpus_hash).toBe(firstCorpus.corpus_hash)
    expect(first.report_hash).not.toBe(second.report_hash)
  })

  it('passes the full 42-cell contract only with adjudicated representatives and measured canaries', async () => {
    const loaded = await loadAtomicUnitAu3FixturePack()
    const observations: AtomicUnitAu3RuntimeObservation[] = []
    let sequence = 0
    const append = (fixture: AtomicUnitAu3Fixture) => {
      observations.push({
        ...observationFor(fixture, sequence++),
        sample_provenance: 'representative_locked',
        calibration_partition: 'held_out',
      })
    }
    for (const fixture of loaded.pack.fixtures) append(fixture)
    for (const policy of loaded.pack.cell_policies) {
      const cellFixtures = loaded.pack.fixtures.filter(
        (fixture) =>
          fixture.label_key === policy.label_key &&
          fixture.label_schema_version === policy.label_schema_version &&
          fixture.source_class === policy.source_class
      )
      const minima = [
        ['positive', policy.minimum_positive_observations],
        ['negative', policy.minimum_negative_observations],
        ['ambiguous', policy.minimum_ambiguous_observations],
        ['contradiction', policy.minimum_contradiction_observations],
        ['lifecycle', policy.minimum_lifecycle_observations],
      ] as const
      for (const [sampleClass, minimum] of minima) {
        const fixture = cellFixtures.find(
          (candidate) =>
            candidate.sample_class === sampleClass && candidate.fixture_key.startsWith('au0-')
        )
        if (!fixture && minimum > 0) throw new Error(`Missing ${sampleClass} fixture.`)
        const current = observations.filter(
          (observation) => observation.fixture_key === fixture?.fixture_key
        ).length
        for (let index = current; fixture && index < minimum; index += 1) append(fixture)
      }
    }
    const buildIdentityHash = 'a'.repeat(64)
    const representative = collectAtomicUnitAu3RepresentativeCorpus({
      value: {
        schema: 'sara.atomic-unit.au3-representative-corpus.v1',
        corpus_id: 'au3-passing-integration',
        pack_hash: loaded.content_hash,
        build_identity_hash: buildIdentityHash,
        collection_run_id: 'au3-passing-integration-run',
        captured_at: '2026-07-13T05:00:00.000Z',
        provenance: {
          locked: true,
          redacted: true,
          representative: true,
          used_for_model_or_prompt_selection: false,
          synthetic_policy_fixture: false,
          ...representativeReviewBinding(observations),
        },
        observations,
      },
      expectedPackHash: loaded.content_hash,
      expectedBuildIdentityHash: buildIdentityHash,
      expectedTenantScopeHash: hashRepresentativeEvidence('tenant-a'),
    })
    const smokeBase = {
      passed: true as const,
      rollout_stage: 'shadow' as const,
      model_calls: 0 as const,
      provider_calls: 0 as const,
      consumer_reads_enabled: false as const,
      cleanup_verified: true as const,
    }
    const smokeOutputs = [
      {
        schema: 'sara.atomic-units.au2-shadow-smoke.v1' as const,
        ...smokeBase,
        virtual_unit_count: 1,
        candidate_count: 0 as const,
        canonical_unit_count: 0 as const,
      },
      {
        schema: 'sara.atomic-units.au2-dam-smoke.v1' as const,
        ...smokeBase,
        virtual_unit_count: 1,
        candidate_count: 0 as const,
        canonical_unit_count: 0 as const,
        physical_visual_page_ref_count: 0 as const,
        visual_abstention: true as const,
      },
      {
        schema: 'sara.atomic-units.au2-chat-smoke.v1' as const,
        ...smokeBase,
        created_kind: 'created' as const,
        retry_kind: 'already_finalized' as const,
        cancelled_kind: 'cancelled' as const,
        candidate_count: 1 as const,
        canonical_unit_count: 0 as const,
        cancelled_message_count: 0 as const,
      },
      {
        schema: 'sara.atomic-units.au2-memory-smoke.v1' as const,
        ...smokeBase,
        primary_record_count: 1 as const,
        primary_reused_on_retry: true as const,
        shadow_candidate_count: 1 as const,
        canonical_unit_count: 1 as const,
        primary_write_preceded_shadow: true as const,
      },
    ]
    const families = ['initiative', 'dam_document', 'chat_explicit', 'memory_firewall'] as const
    const bundles = smokeOutputs.map((smokeOutput, index) => {
      const sourceFamily = families[index]
      if (!sourceFamily) throw new Error(`Missing source family for canary index ${index}.`)
      return buildAtomicUnitAu3CanaryEvidence({
        smokeOutput,
        capturedAt: '2026-07-13T05:00:00.000Z',
        wallClockMs: 10,
        buildIdentityHash,
        fixturePackHash: loaded.content_hash,
        build: {
          service_version: 'test-build',
          build_commit: '1234567',
          build_time: '2026-07-13T04:59:00.000Z',
        },
        measuredEvidence: {
          schema: 'sara.atomic-unit.au3-measured-canary.v1',
          measurement_run_id: `measured-${sourceFamily}`,
          source_family: sourceFamily,
          build_identity_hash: buildIdentityHash,
          fixture_pack_hash: loaded.content_hash,
          manifest_hash: 'f'.repeat(64),
          source_snapshot_hash: '1'.repeat(64),
          request_profile_hash: '2'.repeat(64),
          security: {
            hostile_rls_attempts: 1,
            hostile_rls_blocked: 1,
            no_ai_usage_attempts: 1,
            no_ai_usage_blocked: 1,
            secret_or_private_payload_exposures: 0,
          },
          lifecycle: {
            invalidation_attempts: 100,
            invalidation_succeeded: 100,
            invalidation_latency_p95_ms: 10,
            cancellation_attempts: 100,
            cancellation_succeeded: 100,
            late_activations: 0,
            retry_attempts: 100,
            retry_exactly_once: 100,
            duplicate_current_states: 0,
            stale_writer_commits: 0,
          },
        },
      })
    })
    const report = new AtomicUnitAu3EvaluationService().evaluate({
      reportId: 'au3-passing-integration',
      tenantScopeHash: '3'.repeat(64),
      pack: loaded.pack,
      packHash: loaded.content_hash,
      observations: [
        ...representative.observations,
        ...bundles.flatMap((bundle) => bundle.observations),
      ],
      representativeCorpus: representative,
      canaries: bundles.map((bundle) => bundle.evidence),
    })

    expect({
      status: report.status,
      failed: report.cells
        .filter((cell) => cell.status !== 'passed')
        .map((cell) => ({ cell_key: cell.cell_key, status: cell.status, failures: cell.failures })),
    }).toEqual({ status: 'passed', failed: [] })
    expect(report.cells).toHaveLength(42)
    expect(report.cells.every((cell) => cell.status === 'passed')).toBe(true)
    expect(report.capability_scorecards.every((scorecard) => scorecard.status === 'passed')).toBe(
      true
    )

    // The positive control above proves the corpus can pass. A dangling observation must not
    // substitute for its required measured evidence; removing both leaves honest incompleteness.
    const withoutChatEvidence = {
      reportId: 'au3-missing-chat-canary',
      tenantScopeHash: '3'.repeat(64),
      pack: loaded.pack,
      packHash: loaded.content_hash,
      observations: [
        ...representative.observations,
        ...bundles.flatMap((bundle) => bundle.observations),
      ],
      representativeCorpus: representative,
      canaries: bundles
        .map((bundle) => bundle.evidence)
        .filter((evidence) => evidence.source_family !== 'chat_explicit'),
    }
    expect(() => new AtomicUnitAu3EvaluationService().evaluate(withoutChatEvidence)).toThrow(
      'AU3 observation references an unknown canary.'
    )
    const withoutChatCanary = new AtomicUnitAu3EvaluationService().evaluate({
      ...withoutChatEvidence,
      observations: [
        ...representative.observations,
        ...bundles
          .filter((bundle) => bundle.evidence.source_family !== 'chat_explicit')
          .flatMap((bundle) => bundle.observations),
      ],
    })

    expect(withoutChatCanary.status).toBe('incomplete')
    expect(withoutChatCanary.missing_canary_source_families).toEqual(['chat_explicit'])
    expect(withoutChatCanary.consumer_promotion_allowed).toBe(false)
    expect(
      withoutChatCanary.capability_scorecards.find(
        (scorecard) => scorecard.source_family === 'chat_explicit'
      )
    ).toMatchObject({ status: 'incomplete', decision: 'retain_shadow' })
  })
})
