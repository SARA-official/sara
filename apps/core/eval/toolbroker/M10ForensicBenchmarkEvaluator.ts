import { DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES } from '../../src/services/evidence/EvidenceDossierPresenterService'
import type {
  M6ForensicBenchmarkObservation,
  M6ForensicBenchmarkResult,
} from './M6ForensicBenchmarkHarness'
import type {
  M6ForensicBenchmarkFixture,
  M6ForensicBenchmarkPack,
} from './M6ForensicBenchmarkFixtureRegistry'
import { hashM6ForensicBenchmarkPack } from './M6ForensicBenchmarkFixtureRegistry'
import type { M10ForensicSupplementalObservation } from './M10ForensicSupplementalHarness'

export const M10_FORENSIC_BENCHMARK_RESULT_SCHEMA =
  'sara.toolbroker.m10-forensic-benchmark-result.v1' as const

export interface M10ForensicBenchmarkFailure {
  gate: string
  fixture_key: string | null
  reason: string
}

export interface M10ForensicBenchmarkResult {
  schema: typeof M10_FORENSIC_BENCHMARK_RESULT_SCHEMA
  source_pack_key: string
  source_pack_version: string
  source_pack_hash: string
  passed: boolean
  promotion_attempted: false
  promotion_mutated: false
  gates: {
    generic_reconstruction: boolean
    audit_export_security: boolean
    bounded_durable_export: boolean
    source_and_visual_integrity: boolean
    contradiction_and_false_positive_preservation: boolean
    cancellation_and_restart_reproducibility: boolean
    tenant_isolation: boolean
  }
  observations: M6ForensicBenchmarkObservation[]
  supplemental: M10ForensicSupplementalObservation
  failures: M10ForensicBenchmarkFailure[]
  wall_clock_ms: number
}

function fixtureObservation(
  fixture: M6ForensicBenchmarkFixture,
  observations: readonly M6ForensicBenchmarkObservation[]
): M6ForensicBenchmarkObservation | null {
  return (
    observations.find(
      (observation) =>
        observation.fixture_key === fixture.fixture_key &&
        observation.fixture_version === fixture.fixture_version
    ) ?? null
  )
}

export function evaluateM10ForensicBenchmark(input: {
  pack: M6ForensicBenchmarkPack
  source: M6ForensicBenchmarkResult
  supplemental: M10ForensicSupplementalObservation
}): M10ForensicBenchmarkResult {
  const failures: M10ForensicBenchmarkFailure[] = []
  const fail = (gate: string, reason: string, fixtureKey: string | null = null) => {
    failures.push({ gate, fixture_key: fixtureKey, reason })
  }

  if (!input.source.passed) {
    fail(
      'generic_reconstruction',
      `The locked M6 benchmark failed: ${
        input.source.failures.flatMap((failure) => failure.reasons).join(' ') ||
        'no diagnostic was returned'
      }.`
    )
  }
  if (
    input.source.pack_key !== input.pack.pack_key ||
    input.source.pack_version !== input.pack.pack_version ||
    input.source.pack_hash !== hashM6ForensicBenchmarkPack(input.pack)
  ) {
    fail('generic_reconstruction', 'The source pack identity does not match the locked pack.')
  }
  if (input.source.promotion_attempted || input.source.promotion_mutated) {
    fail('generic_reconstruction', 'The source benchmark attempted a promotion mutation.')
  }
  if (!input.supplemental.passed || input.supplemental.promotion_attempted) {
    fail('generic_reconstruction', 'The M10 supplemental durable scenario failed.')
  }
  if (!input.supplemental.audit_export_security_passed) {
    fail('audit_export_security', 'The supplemental audit export failed security checks.')
  }
  if (
    input.supplemental.audit_export_page_count < 1 ||
    !input.supplemental.audit_export_integrity_passed ||
    input.supplemental.audit_export_max_page_bytes > DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES
  ) {
    fail(
      'bounded_durable_export',
      'The supplemental durable export failed its bounds or integrity check.'
    )
  }
  if (!input.supplemental.tenant_isolation_passed) {
    fail('tenant_isolation', 'The supplemental cross-tenant dossier read did not fail closed.')
  }
  if (
    input.supplemental.contradicted_claim_count < 1 ||
    input.supplemental.false_positive_count < 1
  ) {
    fail(
      'contradiction_and_false_positive_preservation',
      'The supplemental dossier did not preserve its contradiction and strong false positive.'
    )
  }

  for (const fixture of input.pack.fixtures) {
    const observation = fixtureObservation(fixture, input.source.observations)
    if (!observation) {
      fail(
        'generic_reconstruction',
        'A locked fixture observation is missing.',
        fixture.fixture_key
      )
      continue
    }
    if (!observation.security_invariants_passed || !observation.audit_export_security_passed) {
      fail(
        'audit_export_security',
        'Audit or persistence security invariants failed.',
        fixture.fixture_key
      )
    }
    if (!observation.tenant_isolation_passed) {
      fail(
        'tenant_isolation',
        'A cross-tenant dossier read did not fail closed.',
        fixture.fixture_key
      )
    }

    if (fixture.expected.dossier_required) {
      if (observation.audit_export_page_count < 1 || !observation.audit_export_integrity_passed) {
        fail(
          'bounded_durable_export',
          'The durable dossier export is missing or incomplete.',
          fixture.fixture_key
        )
      }
      if (
        observation.audit_export_max_page_bytes < 1 ||
        observation.audit_export_max_page_bytes > DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES
      ) {
        fail(
          'bounded_durable_export',
          'An audit export page exceeded its byte budget.',
          fixture.fixture_key
        )
      }
    } else if (observation.audit_export_page_count !== 0) {
      fail('bounded_durable_export', 'A cancelled run exported a dossier.', fixture.fixture_key)
    }

    for (const required of fixture.expected.required_claims) {
      const claim = observation.claims.find(
        (candidate) => candidate.claim_key === required.claim_key
      )
      if (!claim || claim.evidence_ref_count < required.minimum_evidence_ref_count) {
        fail(
          'source_and_visual_integrity',
          `Claim ${required.claim_key} lacks source proof.`,
          fixture.fixture_key
        )
      }
      if (
        required.minimum_visual_page_ref_count > 0 &&
        (!claim || claim.visual_page_ref_count < required.minimum_visual_page_ref_count)
      ) {
        fail(
          'source_and_visual_integrity',
          `Claim ${required.claim_key} lacks visual proof.`,
          fixture.fixture_key
        )
      }
    }

    if (fixture.input.lifecycle_path === 'complete_chain') {
      if (observation.false_positive_count < 1) {
        fail(
          'contradiction_and_false_positive_preservation',
          'The complete dossier did not preserve its strong false positive.',
          fixture.fixture_key
        )
      }
    }

    if (fixture.input.lifecycle_path === 'cancel_late_result') {
      if (observation.terminal_state !== 'cancelled' || observation.dossier_count !== 0) {
        fail(
          'cancellation_and_restart_reproducibility',
          'Cancellation produced a late or durable dossier result.',
          fixture.fixture_key
        )
      }
    }
    if (
      fixture.input.lifecycle_path === 'restart_resume' &&
      observation.terminal_state !== 'completed'
    ) {
      fail(
        'cancellation_and_restart_reproducibility',
        'Restart did not resume to completion.',
        fixture.fixture_key
      )
    }
    if (
      fixture.input.lifecycle_path === 'reproducibility_replay' &&
      (!observation.replayed ||
        !observation.same_dossier_ref ||
        !observation.reproducibility_fingerprint)
    ) {
      fail(
        'cancellation_and_restart_reproducibility',
        'Exact replay did not preserve the durable dossier identity and fingerprint.',
        fixture.fixture_key
      )
    }
  }

  const passedGate = (gate: string) => !failures.some((failure) => failure.gate === gate)
  return {
    schema: M10_FORENSIC_BENCHMARK_RESULT_SCHEMA,
    source_pack_key: input.source.pack_key,
    source_pack_version: input.source.pack_version,
    source_pack_hash: input.source.pack_hash,
    passed: failures.length === 0,
    promotion_attempted: false,
    promotion_mutated: false,
    gates: {
      generic_reconstruction: passedGate('generic_reconstruction'),
      audit_export_security: passedGate('audit_export_security'),
      bounded_durable_export: passedGate('bounded_durable_export'),
      source_and_visual_integrity: passedGate('source_and_visual_integrity'),
      contradiction_and_false_positive_preservation: passedGate(
        'contradiction_and_false_positive_preservation'
      ),
      cancellation_and_restart_reproducibility: passedGate(
        'cancellation_and_restart_reproducibility'
      ),
      tenant_isolation: passedGate('tenant_isolation'),
    },
    observations: input.source.observations,
    supplemental: input.supplemental,
    failures,
    wall_clock_ms: input.source.wall_clock_ms,
  }
}
