import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { migrationSql } from '../../../../database/archive/core-ts-chain-2026-05/migrations/20260712_atomic_units_shadow_foundation_v1'
import { repositoryPath } from './repositoryPath'

const SOURCE_POPULATION = 100_000
const DURABLE_ROW_PROMOTION_BUDGET = 1_500_000
const P95_WRITE_MUTATION_BUDGET = 40
const HARD_WRITE_MUTATION_BUDGET = 100

interface AmplificationFixture {
  sourcePopulation: number
  eligibleSources: number
  candidatesPerEligibleSource: number
  candidateSourcesPerCandidate: number
  candidateEvidencePerCandidate: number
  assertionsPerEligibleSource: number
  derivationsPerAssertion: number
  evidencePerAssertion: number
  assessmentsPerAssertion: number
  transitionsPerAssertion: number
  headsPerAssertion: number
  projections: number
  projectionLinksPerProjection: number
  projectionTransitionsPerProjection: number
}

function projectRows(fixture: AmplificationFixture) {
  const candidates = fixture.eligibleSources * fixture.candidatesPerEligibleSource
  const assertions = fixture.eligibleSources * fixture.assertionsPerEligibleSource
  const transient = {
    candidates,
    candidateSources: candidates * fixture.candidateSourcesPerCandidate,
    candidateEvidence: candidates * fixture.candidateEvidencePerCandidate,
  }
  const durable = {
    assertions,
    derivations: assertions * fixture.derivationsPerAssertion,
    evidence: assertions * fixture.evidencePerAssertion,
    assessments: assertions * fixture.assessmentsPerAssertion,
    transitions: assertions * fixture.transitionsPerAssertion,
    heads: assertions * fixture.headsPerAssertion,
    projections: fixture.projections,
    projectionLinks: fixture.projections * fixture.projectionLinksPerProjection,
    projectionTransitions: fixture.projections * fixture.projectionTransitionsPerProjection,
  }
  return {
    transient,
    durable,
    transientTotal: Object.values(transient).reduce((sum, value) => sum + value, 0),
    durableTotal: Object.values(durable).reduce((sum, value) => sum + value, 0),
  }
}

const representative: AmplificationFixture = {
  sourcePopulation: SOURCE_POPULATION,
  eligibleSources: 20_000,
  candidatesPerEligibleSource: 4,
  candidateSourcesPerCandidate: 1.25,
  candidateEvidencePerCandidate: 1.5,
  assertionsPerEligibleSource: 1.6,
  derivationsPerAssertion: 1.25,
  evidencePerAssertion: 1.5,
  assessmentsPerAssertion: 2,
  transitionsPerAssertion: 2,
  headsPerAssertion: 0.7,
  projections: 10_000,
  projectionLinksPerProjection: 8,
  projectionTransitionsPerProjection: 1,
}

const stress: AmplificationFixture = {
  sourcePopulation: SOURCE_POPULATION,
  eligibleSources: SOURCE_POPULATION,
  candidatesPerEligibleSource: 12,
  candidateSourcesPerCandidate: 1.25,
  candidateEvidencePerCandidate: 1.5,
  assertionsPerEligibleSource: 6,
  derivationsPerAssertion: 1.25,
  evidencePerAssertion: 3,
  assessmentsPerAssertion: 3,
  transitionsPerAssertion: 4,
  headsPerAssertion: 0.7,
  projections: 20_000,
  projectionLinksPerProjection: 12,
  projectionTransitionsPerProjection: 1,
}

function representativeMutationsPerEligibleSource(fixture: AmplificationFixture): number {
  const candidateFamily =
    fixture.candidatesPerEligibleSource *
    (1 + fixture.candidateSourcesPerCandidate + fixture.candidateEvidencePerCandidate)
  const assertionFamily =
    fixture.assertionsPerEligibleSource *
    (1 +
      fixture.derivationsPerAssertion +
      fixture.evidencePerAssertion +
      fixture.assessmentsPerAssertion +
      fixture.transitionsPerAssertion +
      fixture.headsPerAssertion)
  return candidateFamily + assertionFamily
}

describe('Atomic Units 100k scale and query budgets', () => {
  it('models the representative 100k-source projection without allocating source rows', () => {
    const projection = projectRows(representative)

    expect(projection.transient).toEqual({
      candidates: 80_000,
      candidateSources: 100_000,
      candidateEvidence: 120_000,
    })
    expect(projection.transientTotal).toBe(300_000)
    expect(projection.durableTotal).toBe(370_400)
    expect(projection.durableTotal / representative.sourcePopulation).toBe(3.704)
    expect(projection.durableTotal).toBeLessThanOrEqual(DURABLE_ROW_PROMOTION_BUDGET)
    expect(representativeMutationsPerEligibleSource(representative)).toBeLessThanOrEqual(
      P95_WRITE_MUTATION_BUDGET
    )
  })

  it('models the mandatory stress envelope and deterministically blocks broad promotion', () => {
    const projection = projectRows(stress)

    expect(projection.transientTotal).toBe(4_500_000)
    expect(projection.durableTotal).toBe(8_050_000)
    expect(projection.durableTotal).toBeGreaterThan(DURABLE_ROW_PROMOTION_BUDGET)
    expect(representativeMutationsPerEligibleSource(stress)).toBeGreaterThan(
      HARD_WRITE_MUTATION_BUDGET
    )
  })

  it('pins tenant-leading seek indexes for bounded context, invalidation, and audit reads', () => {
    const requiredIndexFragments = [
      'tenant_id, workspace_key, subject_object_ref_id,\n    primary_scope_object_ref_id, exposure_state, label_key, cardinality_key',
      'tenant_id, workspace_key, source_object_ref_id, source_version, unit_id, id',
      'tenant_id, workspace_key, evidence_object_ref_id, source_version, unit_id, id',
      'tenant_id, workspace_key, unit_id, created_at DESC, id',
      'tenant_id, workspace_key, unit_id, transaction_at, id',
    ]

    for (const fragment of requiredIndexFragments) expect(migrationSql).toContain(fragment)
    expect(migrationSql).not.toMatch(/CREATE[^;]+INDEX[^;]+(?:value_json|qualifiers_json)/is)
  })

  it('pins bounded service reads and keyset pagination instead of offset scans', () => {
    const storeSource = readFileSync(
      repositoryPath('apps/core/src/services/atomic-units/AtomicUnitStore.ts'),
      'utf8'
    )
    const viewSource = readFileSync(
      repositoryPath('apps/core/src/services/atomic-units/AtomicUnitViewService.ts'),
      'utf8'
    )
    const lifecycleSource = readFileSync(
      repositoryPath('apps/core/src/services/atomic-units/AtomicUnitLifecycleService.ts'),
      'utf8'
    )

    expect(viewSource).toContain('const MAX_SUBJECTS = 20')
    expect(viewSource).toContain('const MAX_SINGLE_SUBJECT_UNITS = 100')
    expect(viewSource).toContain('const MAX_MULTI_SUBJECT_UNITS = 500')
    expect(viewSource).toContain('limit: limit + 1')
    expect(lifecycleSource).toContain('const MAX_INVALIDATION_BATCH = 1_000')
    expect(lifecycleSource).toContain('limit: limit + 1')
    expect(storeSource).toContain(".orderBy('head_key_hash', 'asc')\n      .limit(query.limit)")
    expect(storeSource).toContain(".where('unit_id', '>', input.afterUnitId)")
    expect(storeSource).toContain('.slice(0, input.limit)')
    expect(storeSource).not.toMatch(/\.offset\s*\(/)
  })
})
