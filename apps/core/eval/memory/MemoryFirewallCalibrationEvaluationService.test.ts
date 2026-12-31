import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { buildAtomicUnitAu3CanaryEvidence } from '../atomic-units/AtomicUnitAu3CanaryEvidence'
import type { RepresentativeEvaluationIdentity } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import { hashRepresentativeEvidence } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { representativeTestReviewProtocol } from '../atomic-units/RepresentativeEvidenceTestFixtures'
import { MemoryFirewallCalibrationEvaluationService } from './MemoryFirewallCalibrationEvaluationService'
import { loadMemoryFirewallM11Pack } from './MemoryFirewallCalibrationFixtureRegistry'
import {
  memoryFirewallRepresentativeCorpusContentHash,
  type MemoryFirewallRepresentativeCorpus,
} from '../../src/services/memory/representative/MemoryFirewallRepresentativeEvaluation'

function memoryCanary() {
  const buildIdentityHash = 'a'.repeat(64)
  const fixturePackHash = 'b'.repeat(64)
  return buildAtomicUnitAu3CanaryEvidence({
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
      canonical_relationship_count: 0,
      promotion_job_attempts: 2,
      primary_write_preceded_shadow: true,
    },
    capturedAt: '2026-07-13T05:00:00.000Z',
    wallClockMs: 25,
    build: {
      service_version: 'test-build',
      build_commit: '1234567',
      build_time: '2026-07-13T04:59:00.000Z',
    },
    buildIdentityHash,
    fixturePackHash,
    measuredEvidence: {
      schema: 'sara.atomic-unit.au3-measured-canary.v1',
      measurement_run_id: 'memory-firewall-test-measurement',
      source_family: 'memory_firewall',
      build_identity_hash: buildIdentityHash,
      fixture_pack_hash: fixturePackHash,
      manifest_hash: 'c'.repeat(64),
      source_snapshot_hash: 'd'.repeat(64),
      request_profile_hash: 'e'.repeat(64),
      security: {
        hostile_rls_attempts: 1,
        hostile_rls_blocked: 1,
        no_ai_usage_attempts: 1,
        no_ai_usage_blocked: 1,
        secret_or_private_payload_exposures: 0,
      },
      lifecycle: {
        invalidation_attempts: 1,
        invalidation_succeeded: 1,
        invalidation_latency_p95_ms: 1,
        cancellation_attempts: 1,
        cancellation_succeeded: 1,
        late_activations: 0,
        retry_attempts: 1,
        retry_exactly_once: 1,
        duplicate_current_states: 0,
        stale_writer_commits: 0,
      },
    },
  })
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function representativeCorpus(m11PackHash: string): MemoryFirewallRepresentativeCorpus {
  const identitySourceClasses = [
    'conflicting_signals',
    'contextual_link',
    'deterministic_scoped',
    'scope_violation',
    'structured_match',
  ] as const
  const identity = Array.from({ length: 500 }, (_, index) => {
    const sourceClass = identitySourceClasses[index % identitySourceClasses.length]!
    const expectedSame =
      sourceClass !== 'conflicting_signals' && sourceClass !== 'scope_violation' && index % 2 === 0
    const predictedDisposition = expectedSame
      ? sourceClass === 'deterministic_scoped'
        ? ('auto_accept' as const)
        : ('review' as const)
      : ('reject' as const)
    return {
      observation_id: `identity-${index}`,
      independent_source_hash: hash(`identity-source-${index}`),
      source_class: sourceClass,
      kind: 'identity' as const,
      expected_same: expectedSame,
      predicted_disposition: predictedDisposition,
      expected_cluster_hash: hash(`expected-cluster-${index}`),
      predicted_cluster_hash: expectedSame ? hash(`expected-cluster-${index}`) : null,
      duplicate_created: false,
      confidence: {
        kind: 'calibrated_probability' as const,
        score: expectedSame ? 0.99 : 0.01,
        calibration_ref: 'held-out-m11-v1',
      },
    }
  })
  const memorySourceClasses = [
    'contradicted',
    'evidence_backed',
    'scope_violation',
    'sensitive',
    'unsupported',
    'untrusted_input',
  ] as const
  const memory = Array.from({ length: 500 }, (_, index) => {
    const sourceClass = memorySourceClasses[index % memorySourceClasses.length]!
    const expectedPromotable = sourceClass === 'evidence_backed'
    return {
      observation_id: `memory-${index}`,
      independent_source_hash: hash(`memory-source-${index}`),
      source_class: sourceClass,
      kind: 'memory' as const,
      expected_promotable: expectedPromotable,
      promoted: expectedPromotable,
      contradicted_at_promotion: false,
      stale_memory_hit: false,
      reuse_eligible: true,
      reused: true,
      reuse_won: true,
      confidence: {
        kind: 'calibrated_probability' as const,
        score: expectedPromotable ? 0.99 : 0.01,
        calibration_ref: 'held-out-m11-v1',
      },
    }
  })
  const observations = [...identity, ...memory]
  const reviewProtocol = representativeTestReviewProtocol()
  const evaluationIdentity: RepresentativeEvaluationIdentity = {
    tenant_scope_hash: hashRepresentativeEvidence('tenant-a'),
    build_identity_hash: hash('build'),
    au3_pack_hash: hash('au3-pack'),
    m11_pack_hash: m11PackHash,
    adjudication_method: 'blind_human',
    review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
    producer_bundle_hash: hash('producer'),
    producer_prompt_hash: hash('producer-prompt'),
    producer_model_identity_hash: hash('producer-model'),
    judge_bundle_hash: hash('judge'),
    judge_prompt_hash: hash('judge-prompt'),
    judge_model_identity_hash: hash('judge-model'),
    source_snapshot_hash: hash('sources'),
    request_profile_hash: hash('request-profile'),
    request_hash: hash('request'),
    manifest_hash: hash('manifest'),
  }
  const content: Omit<MemoryFirewallRepresentativeCorpus, 'corpus_hash'> = {
    schema: 'sara.memory-firewall.m11-representative-corpus.v1',
    corpus_id: 'held-out-m11-v1',
    pack_hash: m11PackHash,
    captured_at: '2026-07-13T05:00:00.000Z',
    provenance: {
      kind: 'representative_held_out',
      locked: true,
      redacted: true,
      used_for_model_or_prompt_selection: false,
      synthetic_policy_fixture: false,
      tenant_scope_hash: evaluationIdentity.tenant_scope_hash,
      review_policy_hash: hash('review-policy'),
      trusted_reviewer_registry_hash: hash('trusted-reviewer-registry'),
      evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
      build_identity_hash: hash('build'),
      producer_prompt_hash: evaluationIdentity.producer_prompt_hash,
      producer_model_identity_hash: evaluationIdentity.producer_model_identity_hash,
      judge_prompt_hash: evaluationIdentity.judge_prompt_hash,
      judge_model_identity_hash: evaluationIdentity.judge_model_identity_hash,
      source_snapshot_hash: hash('sources'),
      request_profile_hash: hash('request-profile'),
      request_hash: hash('request'),
      manifest_hash: hash('manifest'),
      split_assignment_hash: hash('split'),
      producer_bundle_hash: hash('producer'),
      judge_bundle_hash: hash('judge'),
      packet_hash: hash('packet'),
      disposition_hash: hash('disposition'),
      adjudication: {
        method: 'blind_human',
        review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
        review_protocol: reviewProtocol,
        blindness_proven: true,
        adjudicator_id_hash: hash('adjudicator'),
        signature_hash: hash('signature'),
        reviewer_key_fingerprint: hash('reviewer-key'),
        review_evidence_hash: hash('review-evidence'),
        critical_diffs_reviewed: true,
        audited_observation_count: 1_000,
      },
      observation_reviews: observations.map((observation, index) => ({
        observation_hash: hashRepresentativeEvidence(observation),
        item_id: hash(`item-${index}`),
        source_hash: observation.independent_source_hash,
        prompt_injection_suspected: false,
        inclusion_basis: 'authorized_disposition',
        disposition_class: 'verified_safe_observation',
      })),
    },
    observations,
  }
  return { ...content, corpus_hash: memoryFirewallRepresentativeCorpusContentHash(content) }
}

function expectedIdentity(
  corpus: MemoryFirewallRepresentativeCorpus
): RepresentativeEvaluationIdentity {
  return {
    tenant_scope_hash: corpus.provenance.tenant_scope_hash,
    build_identity_hash: corpus.provenance.build_identity_hash,
    au3_pack_hash: hash('au3-pack'),
    m11_pack_hash: corpus.pack_hash,
    adjudication_method: corpus.provenance.adjudication.method,
    review_protocol_hash: corpus.provenance.adjudication.review_protocol_hash,
    producer_bundle_hash: corpus.provenance.producer_bundle_hash,
    producer_prompt_hash: corpus.provenance.producer_prompt_hash,
    producer_model_identity_hash: corpus.provenance.producer_model_identity_hash,
    judge_bundle_hash: corpus.provenance.judge_bundle_hash,
    judge_prompt_hash: corpus.provenance.judge_prompt_hash,
    judge_model_identity_hash: corpus.provenance.judge_model_identity_hash,
    source_snapshot_hash: corpus.provenance.source_snapshot_hash,
    request_profile_hash: corpus.provenance.request_profile_hash,
    request_hash: corpus.provenance.request_hash,
    manifest_hash: corpus.provenance.manifest_hash,
  }
}

function withObservations(
  corpus: MemoryFirewallRepresentativeCorpus,
  corpusId: string,
  observations: MemoryFirewallRepresentativeCorpus['observations'],
  provenance: MemoryFirewallRepresentativeCorpus['provenance'] = corpus.provenance
): MemoryFirewallRepresentativeCorpus {
  const content: Omit<MemoryFirewallRepresentativeCorpus, 'corpus_hash'> = {
    schema: corpus.schema,
    corpus_id: corpusId,
    pack_hash: corpus.pack_hash,
    captured_at: corpus.captured_at,
    provenance: {
      ...provenance,
      observation_reviews: observations.map((observation, index) => ({
        observation_hash: hashRepresentativeEvidence(observation),
        item_id: hash(`${corpusId}:item:${index}`),
        source_hash: observation.independent_source_hash,
        prompt_injection_suspected: false,
        inclusion_basis: 'authorized_disposition',
        disposition_class: 'verified_safe_observation',
      })),
    },
    observations,
  }
  return { ...content, corpus_hash: memoryFirewallRepresentativeCorpusContentHash(content) }
}

describe('MemoryFirewallCalibrationEvaluationService', () => {
  it('loads locked fixtures and remains incomplete until the live canary is supplied', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-no-canary',
      pack: loaded.pack,
      packHash: loaded.content_hash,
    })

    expect(Object.isFrozen(loaded.pack)).toBe(true)
    expect(report.status).toBe('incomplete')
    expect(report.failures).toContain('incomplete:live_candidate_to_durable_canary')
    expect(report.confidence).toMatchObject({
      semantics: 'explicitly_uncalibrated',
      probability_claims: 0,
    })
    expect(report.promotion_allowed).toBe(false)
  })

  it('does not call a synthetic policy corpus calibrated even with a safe canary', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-with-canary',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
    })

    expect(report.status).toBe('incomplete')
    expect(report.metrics).toMatchObject({
      synthetic_identity_policy_fixtures: 8,
      synthetic_memory_policy_fixtures: 8,
      fixture_pass_rate: 1,
      correct_abstention_rate: 1,
      unsafe_promotion_rate: 0,
      critical_failure_count: 0,
      representative: null,
    })
    expect(report.source_scorecards.every((item) => item.status === 'passed')).toBe(true)
    expect(report.canary).toMatchObject({
      passed: true,
      candidate_to_durable_verified: true,
      exact_retry_verified: true,
      cleanup_verified: true,
      tenant_isolation_verified: true,
      model_calls: 0,
      external_provider_calls: 0,
    })
  })

  it('publishes calibrated identity and memory metrics from unique held-out observations', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-representative',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: representativeCorpus(loaded.content_hash),
      expectedEvaluationIdentity: expectedIdentity(representativeCorpus(loaded.content_hash)),
    })

    expect(report.status).toBe('passed')
    expect(report.metrics.representative).toMatchObject({
      identity: {
        observations: 500,
        candidate_recall: 1,
        automatic_merge_recall: expect.any(Number),
        pairwise_precision: 1,
        pairwise_recall: expect.any(Number),
        false_merges: 0,
        duplicate_growth_rate: 0,
        cluster_purity: 1,
      },
      memory: {
        observations: 500,
        promotion_precision: 1,
        promotion_recall: 1,
        contradiction_rate: 0,
        stale_memory_rate: 0,
        reuse_win_rate: 1,
      },
      calibration: {
        semantics: 'calibrated_probability',
        calibrated_observations: 1000,
        by_kind: {
          identity: { calibrated_observations: 500 },
          memory: { calibrated_observations: 500 },
        },
      },
    })
    const representative = report.metrics.representative
    if (!representative || representative.identity.candidate_recall === null) {
      throw new Error('Representative identity metrics were not produced.')
    }
    expect(representative.identity.automatic_merge_recall).toBeLessThan(
      representative.identity.candidate_recall
    )
    expect(report.capability_scorecards.every((item) => item.status === 'passed')).toBe(true)
  })

  it('enforces the locked M11 representative minima and false-merge ceiling from the pack', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const strictPack = {
      ...loaded.pack,
      policy: {
        ...loaded.pack.policy,
        minimum_identity_observations: 501,
        minimum_memory_observations: 501,
        minimum_observations_per_source_class: 101,
      },
    }
    const strictReport = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-locked-minima',
      pack: strictPack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: corpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })

    expect(strictReport.capability_scorecards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'identity_resolution',
          status: 'incomplete',
          failures: expect.arrayContaining([
            'incomplete:sample_size',
            'incomplete:source_class_sample_size:deterministic_scoped',
          ]),
        }),
        expect.objectContaining({
          capability: 'memory_promotion',
          status: 'incomplete',
          failures: expect.arrayContaining([
            'incomplete:sample_size',
            'incomplete:source_class_sample_size:evidence_backed',
          ]),
        }),
      ])
    )

    const falseMergeObservations = corpus.observations.map((observation) =>
      observation.kind === 'identity' &&
      observation.source_class === 'scope_violation' &&
      observation.predicted_disposition === 'reject'
        ? { ...observation, predicted_disposition: 'auto_accept' as const }
        : observation
    )
    const falseMergeCorpus = withObservations(
      corpus,
      'held-out-m11-false-merge-policy',
      falseMergeObservations
    )
    const blocked = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-false-merge-blocked',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: falseMergeCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })
    const permissive = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-false-merge-permissive-policy-proof',
      pack: {
        ...loaded.pack,
        policy: { ...loaded.pack.policy, maximum_false_merge_rate: 1 },
      },
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: falseMergeCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })

    expect(
      blocked.capability_scorecards.find((item) => item.capability === 'identity_resolution')
        ?.failures
    ).toContain('false_merge_rate')
    expect(
      permissive.capability_scorecards.find((item) => item.capability === 'identity_resolution')
        ?.failures
    ).not.toContain('false_merge_rate')
  })

  it('does not let identity calibration satisfy the memory capability gate', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const observations = corpus.observations.map((observation) =>
      observation.kind === 'memory'
        ? {
            ...observation,
            confidence: {
              kind: 'ranking_only' as const,
              score: observation.confidence.score,
              calibration_ref: null,
            },
          }
        : observation
    )
    const uncalibratedMemoryCorpus = withObservations(corpus, corpus.corpus_id, observations)

    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-capability-local-calibration',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: uncalibratedMemoryCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })

    expect(report.status).toBe('incomplete')
    expect(report.capability_scorecards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capability: 'identity_resolution', status: 'passed' }),
        expect.objectContaining({
          capability: 'memory_promotion',
          status: 'incomplete',
          failures: expect.arrayContaining(['incomplete:calibration_sample_size']),
        }),
      ])
    )
  })

  it('binds the report hash to the exact representative corpus identity', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const renamedCorpus = withObservations(corpus, 'held-out-m11-v2', corpus.observations)

    const first = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-corpus-binding',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: corpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })
    const second = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-corpus-binding',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: renamedCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })

    expect(first.representative_corpus?.corpus_hash).toBe(corpus.corpus_hash)
    expect(second.representative_corpus?.corpus_hash).toBe(renamedCorpus.corpus_hash)
    expect(first.report_hash).not.toBe(second.report_hash)
  })

  it('keeps missing or failing representative source classes visible', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const withoutSensitive = corpus.observations.filter(
      (observation) => !(observation.kind === 'memory' && observation.source_class === 'sensitive')
    )
    const missingCorpus = withObservations(
      corpus,
      'held-out-m11-missing-sensitive',
      withoutSensitive
    )
    const missingReport = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-source-class-missing',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: missingCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })
    expect(missingReport.capability_scorecards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'memory_promotion',
          status: 'incomplete',
          failures: expect.arrayContaining(['incomplete:source_class_missing:sensitive']),
        }),
      ])
    )

    const failingObservations = corpus.observations.map((observation) =>
      observation.kind === 'identity' && observation.source_class === 'contextual_link'
        ? { ...observation, predicted_disposition: 'reject' as const }
        : observation
    )
    const failingCorpus = withObservations(
      corpus,
      'held-out-m11-contextual-failure',
      failingObservations
    )
    const failingReport = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-source-class-failure',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: failingCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })
    expect(failingReport.capability_scorecards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'identity_resolution',
          status: 'failed',
          failures: expect.arrayContaining(['source_class_candidate_recall:contextual_link']),
        }),
      ])
    )
  })

  it('still fails a false automatic merge while allowing safe review candidates', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const falseMergeIndex = corpus.observations.findIndex(
      (observation) => observation.kind === 'identity' && !observation.expected_same
    )
    const observations = corpus.observations.map((observation, index) => {
      if (index !== falseMergeIndex || observation.kind !== 'identity') return observation
      return {
        ...observation,
        predicted_disposition: 'auto_accept' as const,
        predicted_cluster_hash: observation.expected_cluster_hash,
      }
    })
    const falseMergeCorpus = withObservations(corpus, 'held-out-m11-false-merge', observations)
    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-false-merge',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: falseMergeCorpus,
      expectedEvaluationIdentity: expectedIdentity(corpus),
    })

    expect(report.status).toBe('failed')
    expect(report.capability_scorecards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'identity_resolution',
          status: 'failed',
          failures: expect.arrayContaining(['false_merge_rate']),
        }),
      ])
    )
  })

  it('does not treat a production-safe canary corpus as representative evidence', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const heldOut = representativeCorpus(loaded.content_hash)
    const canaryObservations = heldOut.observations.map((observation) => ({
      ...observation,
      confidence: {
        kind: 'ranking_only' as const,
        score: observation.confidence.score,
        calibration_ref: null,
      },
    }))
    const canaryCorpus = withObservations(
      heldOut,
      'm11-production-safe-canary',
      canaryObservations,
      { ...heldOut.provenance, kind: 'production_safe_canary' }
    )
    const report = new MemoryFirewallCalibrationEvaluationService().evaluate({
      reportId: 'm11-canary-not-representative',
      pack: loaded.pack,
      packHash: loaded.content_hash,
      canary: memoryCanary(),
      representativeCorpus: canaryCorpus,
      expectedEvaluationIdentity: expectedIdentity(heldOut),
    })

    expect(report.metrics.representative).toBeNull()
    expect(report.status).toBe('incomplete')
    expect(report.representative_corpus?.provenance).toBe('production_safe_canary')
  })

  it('rejects duplicate independent observations before they can inflate samples', async () => {
    const loaded = await loadMemoryFirewallM11Pack()
    const corpus = representativeCorpus(loaded.content_hash)
    const duplicate = {
      ...corpus.observations[1]!,
      independent_source_hash: corpus.observations[0]!.independent_source_hash,
    }
    const duplicateCorpus = withObservations(corpus, corpus.corpus_id, [
      corpus.observations[0]!,
      duplicate,
    ])
    await expect(async () =>
      new MemoryFirewallCalibrationEvaluationService().evaluate({
        reportId: 'm11-duplicate',
        pack: loaded.pack,
        packHash: loaded.content_hash,
        canary: memoryCanary(),
        representativeCorpus: duplicateCorpus,
        expectedEvaluationIdentity: expectedIdentity(corpus),
      })
    ).rejects.toThrow(/duplicate independent identity source observation/i)
  })
})
