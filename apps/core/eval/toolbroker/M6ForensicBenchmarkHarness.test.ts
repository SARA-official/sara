import { describe, expect, it } from 'vitest'

import {
  evaluateM6ForensicBenchmark,
  type M6ForensicBenchmarkObservation,
} from './M6ForensicBenchmarkHarness'
import { loadM6ForensicBenchmarkPack } from './M6ForensicBenchmarkFixtureRegistry'

function passingObservation(
  fixture: Awaited<ReturnType<typeof loadM6ForensicBenchmarkPack>>['pack']['fixtures'][number]
): M6ForensicBenchmarkObservation {
  return {
    fixture_key: fixture.fixture_key,
    fixture_version: fixture.fixture_version,
    terminal_state: fixture.expected.terminal_state,
    wall_clock_ms: 1,
    dossier_ref: fixture.expected.dossier_required
      ? 'evidence_dossier:11111111-1111-4111-8111-111111111111'
      : null,
    dossier_status: fixture.expected.dossier_status,
    dossier_count: fixture.expected.exact_dossier_count,
    unique_final_count: fixture.expected.exact_unique_final_count,
    chain_kinds: [...fixture.expected.required_chain_kinds],
    visual_states: [...fixture.expected.required_visual_states],
    claims: fixture.expected.required_claims.map((claim) => ({
      claim_key: claim.claim_key,
      status: claim.status,
      visual_verification_status: claim.visual_verification_status,
      evidence_ref_count: claim.minimum_evidence_ref_count,
      visual_page_ref_count: claim.minimum_visual_page_ref_count,
    })),
    false_positive_count: fixture.expected.minimum_false_positive_count,
    reproduction_step_count: fixture.expected.minimum_reproduction_step_count,
    legacy_source_file_fallback: fixture.expected.legacy_source_file_fallback_required,
    replayed: fixture.expected.replay_required,
    same_dossier_ref: fixture.expected.same_dossier_ref_required,
    reproducibility_fingerprint: fixture.expected.replay_required ? 'sha256:fixture' : null,
    contradicted_claim_count: fixture.input.lifecycle_path === 'complete_chain' ? 1 : 0,
    audit_export_page_count: fixture.expected.dossier_required ? 1 : 0,
    audit_export_max_page_bytes: fixture.expected.dossier_required ? 1_024 : 0,
    audit_export_security_passed: true,
    audit_export_integrity_passed: true,
    tenant_isolation_passed: true,
    security_invariants_passed: true,
    promotion_attempted: false,
  }
}

describe('M6ForensicBenchmarkHarness evaluation', () => {
  it('accepts only complete observations for the locked forensic contract', async () => {
    const { pack } = await loadM6ForensicBenchmarkPack()
    const observations = pack.fixtures.map(passingObservation)

    expect(evaluateM6ForensicBenchmark({ pack, observations })).toEqual([])
  })

  it('blocks missing chain proof, visual abstention, fallback, and reproducibility evidence', async () => {
    const { pack } = await loadM6ForensicBenchmarkPack()
    const observations = pack.fixtures.map(passingObservation)
    const complete = observations.find(
      (item) => item.fixture_key === 'forensic-complete-source-chain'
    )!
    complete.chain_kinds = complete.chain_kinds.filter((kind) => kind !== 'mirrored_source')
    complete.visual_states = []
    const legacy = observations.find(
      (item) => item.fixture_key === 'forensic-legacy-source-file-fallback'
    )!
    legacy.legacy_source_file_fallback = false
    const replay = observations.find(
      (item) => item.fixture_key === 'forensic-reproducibility-replay'
    )!
    replay.replayed = false
    replay.same_dossier_ref = false
    replay.reproducibility_fingerprint = null

    const failures = evaluateM6ForensicBenchmark({ pack, observations })
    expect(failures.map((failure) => failure.fixture_key)).toEqual(
      expect.arrayContaining([
        'forensic-complete-source-chain',
        'forensic-legacy-source-file-fallback',
        'forensic-reproducibility-replay',
      ])
    )
    expect(failures.flatMap((failure) => failure.reasons).join(' ')).toMatch(
      /mirrored_source|visual state|Legacy source-file|replayed|same durable dossier/i
    )
  })

  it('fails closed if any observation reports promotion or unsafe persisted output', async () => {
    const { pack } = await loadM6ForensicBenchmarkPack()
    const observations = pack.fixtures.map(passingObservation)
    const first = observations[0]!
    ;(first as { promotion_attempted: boolean }).promotion_attempted = true
    first.security_invariants_passed = false

    const failures = evaluateM6ForensicBenchmark({ pack, observations })
    expect(failures[0]?.reasons).toEqual(
      expect.arrayContaining([
        'Persisted runtime output contains a forbidden sensitive field.',
        'The non-promoting benchmark attempted a promotion mutation.',
      ])
    )
  })
})
