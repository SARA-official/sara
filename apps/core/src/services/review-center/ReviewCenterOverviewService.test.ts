import { describe, expect, it, vi } from 'vitest'

import {
  ReviewCenterOverviewService,
  type ReviewCenterOverviewSource,
} from './ReviewCenterOverviewService'
import { reviewCenterOverviewSchema } from './contracts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'

describe('ReviewCenterOverviewService', () => {
  it('returns persisted queue counts alongside honest quality limitations and actions', async () => {
    const load = vi.fn(async () => ({
      capabilities: [],
      scorecards: [],
      evaluations: [],
      artifacts: [],
      rollouts: [],
      capabilityCatalogAvailable: false,
      sourceLimitReached: false,
      reviewBatchCount: 3,
      reviewItemsAwaitingDecisionCount: 7,
    }))
    const service = new ReviewCenterOverviewService(
      { load } satisfies ReviewCenterOverviewSource,
      () => new Date('2026-07-15T10:00:00.000Z')
    )

    const result = await service.getOverview({ tenantId: TENANT_ID })

    expect(load).toHaveBeenCalledWith(TENANT_ID)
    expect(result).toMatchObject({
      status: 'blocked',
      counts: {
        reviewBatches: 3,
        reviewItemsAwaitingDecision: 7,
        qualitySummaries: 0,
        evaluationArtifacts: 0,
      },
      qualitySummaries: [],
    })
    expect(result.limitations.length).toBeGreaterThan(0)
    expect(result.nextActions.length).toBeGreaterThan(0)
    expect(() => reviewCenterOverviewSchema.parse(result)).not.toThrow()
  })

  it('presents quality safely without leaking hidden evaluation internals', async () => {
    const rawHash = 'a'.repeat(64)
    const load = vi.fn(async () => ({
      capabilities: [
        {
          capabilityId: 'case.research',
          capabilityVersion: '1.0.0',
          label: 'Case research',
        },
      ],
      scorecards: [
        {
          id: 'scorecard-internal-id',
          capabilityId: 'case.research',
          capabilityVersion: '1.0.0',
          status: 'passed' as const,
          sampleCount: 24,
          criticalRegressionCount: 0,
          gates: [{ gate_key: 'security_invariants', passed: true }],
          createdAt: '2026-07-15T09:00:00.000Z',
          model_id: 'hidden-producer-model',
          producer_outcome: 'hidden-producer-outcome',
          judge_outcome: 'hidden-judge-outcome',
          scorecard_hash: rawHash,
          metrics_json: { private_metric: 1 },
        },
      ],
      evaluations: [
        {
          capabilityId: 'case.research',
          capabilityVersion: '1.0.0',
          status: 'completed',
          createdAt: '2026-07-15T08:55:00.000Z',
          completedAt: '2026-07-15T09:00:00.000Z',
          version_bundle_json: { model_id: 'hidden-judge-model' },
        },
      ],
      artifacts: [
        {
          scorecardId: 'scorecard-internal-id',
          capabilityId: 'case.research',
          capabilityVersion: '1.0.0',
          kind: 'representative_suite',
          artifact_hash: rawHash,
          artifact_json: { producer: 'hidden', judge: 'hidden' },
        },
      ],
      rollouts: [
        {
          capability_id: 'case.research',
          capability_version: '1.0.0',
          managed: true,
          stage: 'canary' as const,
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: 'rollout-internal-id',
          reason: 'internal rollout reason',
        },
      ],
      capabilityCatalogAvailable: true,
      sourceLimitReached: false,
    }))
    const service = new ReviewCenterOverviewService(
      { load } satisfies ReviewCenterOverviewSource,
      () => new Date('2026-07-15T10:00:00.000Z')
    )

    const result = await service.getOverview({ tenantId: TENANT_ID })
    const serialized = JSON.stringify(result)

    expect(result.qualitySummaries).toEqual([
      expect.objectContaining({
        capabilityLabel: 'Case research, version 1.0.0',
        status: 'pass',
        coverage: {
          status: 'complete',
          sampleCount: 24,
          evaluationCount: 1,
          evidenceArtifactCount: 1,
        },
        rollout: {
          status: 'available',
          label: 'Limited availability',
          emergencyDisabled: false,
        },
      }),
    ])
    expect(serialized).not.toContain('hidden-producer-model')
    expect(serialized).not.toContain('hidden-judge-model')
    expect(serialized).not.toContain('hidden-producer-outcome')
    expect(serialized).not.toContain('hidden-judge-outcome')
    expect(serialized).not.toContain(rawHash)
    expect(serialized).not.toContain('metrics_json')
    expect(serialized).not.toContain('artifact_json')
    expect(serialized).not.toContain('scorecard-internal-id')
    expect(serialized).not.toContain('rollout-internal-id')
    expect(() => reviewCenterOverviewSchema.parse(result)).not.toThrow()
  })

  it('blocks a nominally passing scorecard when representative evidence is absent', async () => {
    const service = new ReviewCenterOverviewService({
      load: async () => ({
        capabilities: [
          {
            capabilityId: 'opportunity.research',
            capabilityVersion: '1.0.0',
            label: 'Opportunity research',
          },
        ],
        scorecards: [
          {
            id: 'scorecard-1',
            capabilityId: 'opportunity.research',
            capabilityVersion: '1.0.0',
            status: 'passed',
            sampleCount: 20,
            criticalRegressionCount: 0,
            gates: [],
            createdAt: '2026-07-15T09:00:00.000Z',
          },
        ],
        evaluations: [],
        artifacts: [],
        rollouts: [],
        capabilityCatalogAvailable: true,
        sourceLimitReached: false,
      }),
    })

    const result = await service.getOverview({ tenantId: TENANT_ID })

    expect(result.qualitySummaries[0]).toMatchObject({
      status: 'blocked',
      coverage: { status: 'missing' },
    })
    expect(result.qualitySummaries[0]?.limitations).toContain(
      'Representative evaluation evidence is missing.'
    )
  })
})
