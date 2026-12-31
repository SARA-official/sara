import { describe, expect, it } from 'vitest'

import type {
  M6ForensicBenchmarkObservation,
  M6ForensicBenchmarkResult,
} from './M6ForensicBenchmarkHarness'
import { loadM6ForensicBenchmarkPack } from './M6ForensicBenchmarkFixtureRegistry'
import { evaluateM10ForensicBenchmark } from './M10ForensicBenchmarkEvaluator'
import {
  M10_FORENSIC_SUPPLEMENTAL_SCHEMA,
  type M10ForensicSupplementalObservation,
} from './M10ForensicSupplementalHarness'

function supplemental(): M10ForensicSupplementalObservation {
  return {
    schema: M10_FORENSIC_SUPPLEMENTAL_SCHEMA,
    passed: true,
    contradicted_claim_count: 1,
    false_positive_count: 1,
    audit_export_page_count: 1,
    audit_export_max_page_bytes: 4_096,
    audit_export_security_passed: true,
    audit_export_integrity_passed: true,
    tenant_isolation_passed: true,
    promotion_attempted: false,
  }
}

function observation(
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
    reproducibility_fingerprint: fixture.expected.replay_required ? 'sha256:stable' : null,
    contradicted_claim_count: 0,
    audit_export_page_count: fixture.expected.dossier_required ? 1 : 0,
    audit_export_max_page_bytes: fixture.expected.dossier_required ? 4_096 : 0,
    audit_export_security_passed: true,
    audit_export_integrity_passed: true,
    tenant_isolation_passed: true,
    security_invariants_passed: true,
    promotion_attempted: false,
  }
}

describe('M10ForensicBenchmarkEvaluator', () => {
  it('passes only the complete locked, non-promoting forensic evidence set', async () => {
    const { pack, content_hash } = await loadM6ForensicBenchmarkPack()
    const source: M6ForensicBenchmarkResult = {
      schema: 'sara.toolbroker.m6-forensic-benchmark-result.v1',
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: content_hash,
      passed: true,
      promotion_attempted: false,
      promotion_mutated: false,
      observations: pack.fixtures.map(observation),
      failures: [],
      wall_clock_ms: 10,
    }

    const result = evaluateM10ForensicBenchmark({ pack, source, supplemental: supplemental() })
    expect(result.passed).toBe(true)
    expect(Object.values(result.gates).every(Boolean)).toBe(true)
    expect(result.promotion_mutated).toBe(false)
  })

  it('fails closed on export, contradiction, lifecycle, and tenant-isolation regressions', async () => {
    const { pack, content_hash } = await loadM6ForensicBenchmarkPack()
    const observations = pack.fixtures.map(observation)
    const complete = observations.find(
      (item) => item.fixture_key === 'forensic-complete-source-chain'
    )!
    complete.audit_export_max_page_bytes = 65_537
    complete.audit_export_security_passed = false
    complete.false_positive_count = 0
    complete.tenant_isolation_passed = false
    const cancellation = observations.find((item) => item.terminal_state === 'cancelled')!
    cancellation.dossier_count = 1
    cancellation.audit_export_page_count = 1
    const source: M6ForensicBenchmarkResult = {
      schema: 'sara.toolbroker.m6-forensic-benchmark-result.v1',
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: content_hash,
      passed: true,
      promotion_attempted: false,
      promotion_mutated: false,
      observations,
      failures: [],
      wall_clock_ms: 10,
    }

    const brokenSupplemental = supplemental()
    brokenSupplemental.contradicted_claim_count = 0
    brokenSupplemental.false_positive_count = 0
    brokenSupplemental.tenant_isolation_passed = false
    const result = evaluateM10ForensicBenchmark({
      pack,
      source,
      supplemental: brokenSupplemental,
    })
    expect(result.passed).toBe(false)
    expect(result.gates).toMatchObject({
      audit_export_security: false,
      bounded_durable_export: false,
      contradiction_and_false_positive_preservation: false,
      cancellation_and_restart_reproducibility: false,
      tenant_isolation: false,
    })
  })

  it('rejects evidence collected from a different pack hash', async () => {
    const { pack } = await loadM6ForensicBenchmarkPack()
    const source: M6ForensicBenchmarkResult = {
      schema: 'sara.toolbroker.m6-forensic-benchmark-result.v1',
      pack_key: pack.pack_key,
      pack_version: pack.pack_version,
      pack_hash: 'sha256:mismatched',
      passed: true,
      promotion_attempted: false,
      promotion_mutated: false,
      observations: pack.fixtures.map(observation),
      failures: [],
      wall_clock_ms: 10,
    }

    const result = evaluateM10ForensicBenchmark({ pack, source, supplemental: supplemental() })
    expect(result.passed).toBe(false)
    expect(result.gates.generic_reconstruction).toBe(false)
  })
})
