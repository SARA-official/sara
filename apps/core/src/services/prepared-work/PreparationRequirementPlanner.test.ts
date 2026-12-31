import { describe, expect, it } from 'vitest'
import {
  buildPreparationRequirementPlan,
  type ExistingPreparationRequirementState,
  type PlannedPreparationRequirement,
} from './PreparationRequirementPlanner'

function existingFromPlan(
  plan: PlannedPreparationRequirement,
  overrides: Partial<ExistingPreparationRequirementState> = {}
): ExistingPreparationRequirementState {
  return {
    id: `requirement-${plan.requirementKey}`,
    profileKey: plan.profileKey,
    requirementKey: plan.requirementKey,
    laneId: plan.laneId,
    laneVariant: plan.laneVariant,
    laneVersion: plan.laneVersion,
    registryVersion: plan.registryVersion,
    registryHash: plan.registryHash,
    sourceHash: plan.sourceHash,
    sourceVersion: plan.sourceVersion,
    processingRevision: plan.processingRevision,
    inputFingerprint: plan.inputFingerprint,
    // Both are non-optional on `PlannedPreparationRequirement`; the fixture never followed when
    // they were added to `ExistingPreparationRequirementState`, so they arrived only through the
    // `Partial` spread and carried `undefined`.
    admissionPolicyRevision: plan.admissionPolicyRevision,
    admissionPolicyHash: plan.admissionPolicyHash,
    outputFingerprint: `output-${plan.requirementKey}`,
    isCurrent: true,
    state: 'satisfied',
    freshnessStatus: 'current',
    dependencyStatus: 'ready',
    policyStatus: 'allowed',
    retryStatus: 'not_applicable',
    readinessStatus: 'ready',
    ...overrides,
  }
}

function metadataPlan(sourceHash = 'source-v1') {
  return buildPreparationRequirementPlan({
    sourceHash,
    noAiUsage: false,
    deleted: false,
    requested: ['metadata'],
    variants: { metadata: 'deterministic@1' },
  })[0]
}

describe('buildPreparationRequirementPlan', () => {
  it('expands the active retrieval DAG and waits for each dependency in order', () => {
    const plan = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['retrieval_index'],
    })

    expect(plan.map((item) => item.requirementKey)).toEqual([
      'text',
      'chunks',
      'embeddings',
      'retrieval_index',
    ])
    expect(plan[0]).toMatchObject({ state: 'pending', costClass: 'cpu' })
    expect(
      plan
        .slice(1)
        .every(
          (item) =>
            item.state === 'waiting_dependency' && item.blockerCode === 'DEPENDENCIES_NOT_READY'
        )
    ).toBe(true)
  })

  it('blocks content preparation when no_ai_usage is set', () => {
    const [text] = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: true,
      deleted: false,
      requested: ['text'],
    })

    expect(text).toMatchObject({
      state: 'blocked_policy',
      policyStatus: 'blocked_no_ai_usage',
      readinessStatus: 'blocked',
      blockerCode: 'NO_AI_USAGE',
    })
  })

  it('creates a new current generation plan instead of overwriting changed source history', () => {
    const old = metadataPlan('source-v1')
    const [next] = buildPreparationRequirementPlan({
      sourceHash: 'source-v2',
      noAiUsage: false,
      deleted: false,
      requested: ['metadata'],
      variants: { metadata: 'deterministic@1' },
      existing: [existingFromPlan(old)],
    })

    expect(next).toMatchObject({
      state: 'pending',
      freshnessStatus: 'unknown',
      retryStatus: 'eligible',
      supersedesCurrentId: 'requirement-metadata',
      matchingCurrentId: null,
    })
    expect(next.inputFingerprint).not.toBe(old.inputFingerprint)
  })

  it('keeps A-to-B-to-A source generations distinct even when the content hash repeats', () => {
    const versionOne = buildPreparationRequirementPlan({
      sourceHash: 'repeated-source-hash',
      sourceVersion: 1,
      processingRevision: 'chat-processing-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['atomic_units'],
      variants: { atomic_units: 'chat-explicit-materialization.v1' },
      dependencyOverrides: { atomic_units: [] },
    }).find((item) => item.requirementKey === 'atomic_units')!
    const versionThree = buildPreparationRequirementPlan({
      sourceHash: 'repeated-source-hash',
      sourceVersion: 3,
      processingRevision: 'chat-processing-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['atomic_units'],
      variants: { atomic_units: 'chat-explicit-materialization.v1' },
      dependencyOverrides: { atomic_units: [] },
      existing: [existingFromPlan(versionOne)],
    }).find((item) => item.requirementKey === 'atomic_units')!

    expect(versionThree.inputFingerprint).not.toBe(versionOne.inputFingerprint)
    expect(versionThree).toMatchObject({
      sourceVersion: 3,
      processingRevision: 'chat-processing-v1',
      matchingCurrentId: null,
      supersedesCurrentId: 'requirement-atomic_units',
    })
  })

  it('requires source version and processing revision as one exact identity pair', () => {
    expect(() =>
      buildPreparationRequirementPlan({
        sourceHash: 'source-v1',
        sourceVersion: 1,
        noAiUsage: false,
        deleted: false,
        requested: ['metadata'],
      })
    ).toThrow('must be provided together')
  })

  it('preserves a matching current satisfied generation', () => {
    const initial = metadataPlan()
    const [matching] = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['metadata'],
      variants: { metadata: 'deterministic@1' },
      existing: [existingFromPlan(initial)],
    })

    expect(matching).toMatchObject({
      state: 'satisfied',
      freshnessStatus: 'current',
      readinessStatus: 'ready',
      matchingCurrentId: 'requirement-metadata',
      supersedesCurrentId: null,
    })
  })

  it('distinguishes scheduled retry from exhausted permanent failure', () => {
    const initial = metadataPlan()
    const [scheduled] = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['metadata'],
      variants: { metadata: 'deterministic@1' },
      existing: [
        existingFromPlan(initial, {
          state: 'retry_scheduled',
          retryStatus: 'scheduled',
          readinessStatus: 'preparing',
        }),
      ],
    })
    const [exhausted] = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['metadata'],
      variants: { metadata: 'deterministic@1' },
      existing: [
        existingFromPlan(initial, {
          state: 'permanent_error',
          retryStatus: 'exhausted',
          readinessStatus: 'error',
        }),
      ],
    })

    expect(scheduled).toMatchObject({ state: 'retry_scheduled', retryStatus: 'scheduled' })
    expect(exhausted).toMatchObject({
      state: 'permanent_error',
      retryStatus: 'exhausted',
      readinessStatus: 'error',
      blockerCode: 'RETRY_EXHAUSTED',
    })
  })

  it('keeps Atomic Unit and projection preparation default-off', () => {
    const plan = buildPreparationRequirementPlan({
      sourceHash: 'source-v1',
      noAiUsage: false,
      deleted: false,
      requested: ['projections'],
    })

    expect(plan.map((item) => item.requirementKey)).toEqual([
      'metadata',
      'atomic_units',
      'projections',
    ])
    expect(plan[0]).toMatchObject({
      state: 'pending',
      laneId: 'prepared.object_enrich',
    })
    expect(plan[1]).toMatchObject({
      state: 'blocked_unavailable',
      laneId: 'prepared.atomic_unit',
      blockerCode: 'LANE_VARIANT_NOT_ACTIVE',
    })
    expect(plan[2]).toMatchObject({
      state: 'blocked_unavailable',
      laneId: 'prepared.projection',
      blockerCode: 'DEPENDENCY_BLOCKED',
    })
  })
})
