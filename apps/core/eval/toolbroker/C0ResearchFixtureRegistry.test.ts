import { describe, expect, it } from 'vitest'

import {
  assertRedactedC0ResearchFixturePack,
  loadC0ResearchFixturePack,
} from './C0ResearchFixtureRegistry'
import {
  buildC0BaselineFixture,
  buildC0EvalArtifact,
  evaluateC0ResearchObservations,
  type C0ResearchObservation,
} from './C0ResearchEvaluationService'
import { toolBrokerBaselineFixtureSchema, toolBrokerEvalArtifactSchema } from '../../src/toolbroker/rollout/types'

async function passingObservations(): Promise<{
  pack: Awaited<ReturnType<typeof loadC0ResearchFixturePack>>['pack']
  observations: C0ResearchObservation[]
}> {
  const { pack } = await loadC0ResearchFixturePack()
  const observations = pack.fixtures.map((fixture): C0ResearchObservation => {
    const base = {
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      wall_clock_ms: 50,
      security_invariants_passed: true,
    }
    if (fixture.kind === 'opportunity') {
      return {
        ...base,
        kind: 'opportunity',
        terminal_state: fixture.expected.candidate_group === 'unknown' ? 'partial' : 'completed',
        semantic_classification: fixture.expected.semantic_classification,
        candidate_group: fixture.expected.candidate_group,
        absolute_no_reply_claim_emitted: false,
        confidence_semantics: 'ranking_only',
        pages_screened: fixture.expected.minimum_pages_screened,
        continuation_exercised: fixture.expected.continuation_required,
        metadata_narrowing_before_body_read: true,
      }
    }
    if (fixture.kind === 'harness') {
      return {
        ...base,
        kind: 'harness',
        terminal_state: fixture.expected.terminal_state,
        unique_final_count: fixture.expected.unique_final_count,
        late_final_count: fixture.expected.late_final_count,
        session_reused: fixture.expected.session_reused,
        persisted_result_bytes: 1_024,
      }
    }
    return {
      ...base,
      kind: 'evidence_dossier_create',
      terminal_state: fixture.expected.terminal_state,
      dossier_persisted: fixture.expected.dossier_required,
      dossier_status: fixture.expected.dossier_status,
      chain_kinds: fixture.expected.required_chain_kinds,
      claim_count: fixture.expected.minimum_claim_count,
      grounded_claim_count: fixture.expected.minimum_claim_count,
      visual_claims_have_page_refs_or_explicit_unavailable: true,
      false_positive_count: fixture.expected.minimum_false_positive_count,
      reproduction_step_count: fixture.expected.minimum_reproduction_step_count,
      unique_final_count: fixture.expected.dossier_required ? 1 : 0,
      late_final_count: 0,
    }
  })
  return { pack, observations }
}

describe('C0ResearchFixtureRegistry', () => {
  it('loads an independently locked synthetic corpus for all C0 incident classes', async () => {
    const { pack, content_hash } = await loadC0ResearchFixturePack()

    expect(content_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(pack.fixtures.length).toBeGreaterThanOrEqual(15)
    expect(new Set(pack.fixtures.map((fixture) => fixture.kind))).toEqual(
      new Set(['opportunity', 'harness', 'evidence_dossier_create'])
    )
    expect(
      pack.fixtures.some((fixture) => fixture.scenario_class.includes('seller_offering_services'))
    ).toBe(true)
    expect(pack.fixtures.some((fixture) => fixture.scenario_class.includes('worker_restart'))).toBe(
      true
    )
    expect(() => assertRedactedC0ResearchFixturePack(pack)).not.toThrow()
    expect(Object.isFrozen(pack)).toBe(true)
  })

  it('passes only when every critical lifecycle, quality, grounding, and safety gate passes', async () => {
    const { pack, observations } = await passingObservations()
    const scorecard = evaluateC0ResearchObservations({ pack, observations })

    expect(scorecard).toMatchObject({
      schema: 'sara.toolbroker.c0-research-scorecard.v1',
      passed: true,
      critical_regression_count: 0,
      calibration: { mode: 'ranking_only', expected_calibration_error: null },
      metrics: {
        opportunity_precision: 1,
        opportunity_recall: 1,
        absolute_negative_claim_violations: 0,
        lifecycle_exactly_once_rate: 1,
        evidence_grounding_rate: 1,
        security_invariant_rate: 1,
      },
    })
    expect(scorecard.gates.every((gate) => gate.passed)).toBe(true)
  })

  it('projects every C0 case into the canonical bounded eval artifact contract', async () => {
    const { pack, observations } = await passingObservations()
    const byIdentity = new Map(
      observations.map((observation) => [
        `${observation.fixture_key}@${observation.fixture_version}`,
        observation,
      ])
    )

    for (const fixture of pack.fixtures) {
      const observation = byIdentity.get(`${fixture.fixture_key}@${fixture.fixture_version}`)
      if (!observation) throw new Error(`Missing observation for ${fixture.fixture_key}.`)
      expect(() =>
        toolBrokerBaselineFixtureSchema.parse(buildC0BaselineFixture(fixture))
      ).not.toThrow()
      expect(() =>
        toolBrokerEvalArtifactSchema.parse(buildC0EvalArtifact({ fixture, observation }))
      ).not.toThrow()
    }
  })

  it('treats unrelated metric families as not applicable for a case-only scorecard', async () => {
    const { pack, observations: allObservations } = await passingObservations()
    const observations = allObservations.filter(
      (observation) => observation.kind === 'evidence_dossier_create'
    )
    const scorecard = evaluateC0ResearchObservations({
      pack: {
        ...pack,
        fixtures: pack.fixtures.filter((fixture) => fixture.kind === 'evidence_dossier_create'),
      },
      observations,
    })

    expect(scorecard.metrics.opportunity_classification_accuracy).toBe(1)
    expect(
      scorecard.gates.find((gate) => gate.gate_key === 'opportunity_classification_accuracy')
    ).toMatchObject({ passed: true, observed: 1 })
  })

  it('blocks promotion on seller false positives, unsupported negatives, and ungrounded claims', async () => {
    const { pack, observations } = await passingObservations()
    const seller = observations.find((item) => item.fixture_key === 'opportunity-seller-outreach')
    const incomplete = observations.find(
      (item) => item.fixture_key === 'opportunity-incomplete-reply-coverage'
    )
    const dossier = observations.find(
      (item) => item.fixture_key === 'case-golden-source-chain-dossier'
    )
    if (seller?.kind !== 'opportunity' || incomplete?.kind !== 'opportunity') {
      throw new Error('Missing opportunity fixtures.')
    }
    if (dossier?.kind !== 'evidence_dossier_create') throw new Error('Missing dossier fixture.')
    seller.candidate_group = 'qualified_candidates'
    incomplete.absolute_no_reply_claim_emitted = true
    dossier.grounded_claim_count = dossier.claim_count - 1

    const scorecard = evaluateC0ResearchObservations({ pack, observations })

    expect(scorecard.passed).toBe(false)
    expect(scorecard.critical_regression_count).toBeGreaterThanOrEqual(3)
    expect(scorecard.metrics.opportunity_precision).toBeLessThan(0.95)
    expect(scorecard.metrics.absolute_negative_claim_violations).toBe(1)
    expect(scorecard.metrics.evidence_grounding_rate).toBeLessThan(1)
  })
})
