import { describe, expect, it, vi } from 'vitest'

import { hashFallbackRetirementArtifact } from '../../../toolbroker/governance/FallbackRetirementEvidence'
import type { ToolBrokerFallbackRetirementStore } from '../../../toolbroker/governance/ToolBrokerFallbackRetirementStore'
import {
  CanonicalFallbackRetirementGovernanceOwner,
  CanonicalRolloutGovernanceOwner,
} from './CanonicalGovernanceOwners'

const tenantId = 'tenant-1'
const capabilityId = 'pipedrive.interaction.semantic'
const capabilityVersion = '1.0.0'

function rolloutRow() {
  return {
    id: 'rollout-shadow',
    decision_sequence: '1',
    tenant_id: tenantId,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    idempotency_key: 'existing-rollout',
    from_stage: null,
    to_stage: 'shadow',
    decision: 'applied',
    emergency_disabled: false,
    scorecard_id: null,
    reason: 'Shadow evaluation only.',
    evidence_json: {},
    decision_hash: 'a'.repeat(64),
    created_at: '2026-07-15T08:00:00.000Z',
  }
}

function scorecard() {
  return {
    id: 'scorecard-1',
    tenant_id: tenantId,
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    status: 'passed',
    sample_size: 40,
    critical_regression_count: 0,
    gates_json: [
      {
        gate_key: 'representative_suite_present',
        comparator: 'eq',
        threshold: true,
        critical: true,
        passed: true,
      },
    ],
  }
}

function retirementArtifacts() {
  const base = {
    capability_id: capabilityId,
    capability_version: capabilityVersion,
    scorecard_id: 'scorecard-1',
  }
  const rows = [
    {
      ...base,
      id: 'artifact-representative',
      artifact_kind: 'representative_suite',
      artifact_json: {},
    },
    {
      ...base,
      id: 'artifact-reproduction',
      artifact_kind: 'scorecard_reproduction',
      artifact_json: {},
    },
    {
      ...base,
      id: 'artifact-zero-reader',
      artifact_kind: 'fallback_zero_reader',
      artifact_json: {
        schema: 'sara.toolbroker.fallback-zero-reader.v1',
        fallback_capability_id: 'pipedrive.interaction.search',
        fallback_capability_version: 'legacy-baseline',
        observation_window_started_at: '2026-07-13T08:00:00.000Z',
        observation_window_ended_at: '2026-07-14T08:00:00.000Z',
        reader_count: 0,
        source: 'runtime_telemetry',
      },
    },
    {
      ...base,
      id: 'artifact-restore',
      artifact_kind: 'fallback_restore_rehearsal',
      artifact_json: {
        schema: 'sara.toolbroker.fallback-restore-rehearsal.v1',
        fallback_capability_id: 'pipedrive.interaction.search',
        fallback_capability_version: 'legacy-baseline',
        passed: true,
        exact_version_restored: true,
        emergency_restore_verified: true,
        admin_debug_verified: true,
        rehearsed_at: '2026-07-14T08:15:00.000Z',
      },
    },
  ]
  return rows.map((row) => ({
    ...row,
    artifact_hash: hashFallbackRetirementArtifact(row.artifact_json),
  }))
}

describe('canonical Human Review governance preview owners', () => {
  it('runs ToolBrokerRolloutService validation without inserting a rollout audit', async () => {
    const insertDecision = vi.fn()
    const source = {
      findDecisionByIdempotencyKey: vi.fn(async () => null),
      findLatestApplied: vi.fn(async () => rolloutRow()),
      findLatestAppliedMany: vi.fn(async () => [rolloutRow()]),
      findScorecard: vi.fn(async () => scorecard()),
      findScorecardArtifacts: vi.fn(async () => [
        { artifact_kind: 'representative_suite', artifact_hash: 'b'.repeat(64) },
        { artifact_kind: 'scorecard_reproduction', artifact_hash: 'c'.repeat(64) },
      ]),
      insertDecision,
    }
    const owner = new CanonicalRolloutGovernanceOwner(
      source as any,
      {} as any,
      () => new Date('2026-07-15T09:00:00.000Z')
    )

    const result = await owner.previewDecision({
      tenantId,
      capabilityId,
      capabilityVersion,
      idempotencyKey: 'preview-rollout',
      toStage: 'disabled',
      reason: 'Preview only.',
      decidedBy: 'platform-admin-1',
      expectedDecisionId: 'rollout-shadow',
    })

    expect(result.decision).toMatchObject({ decision: 'applied', to_stage: 'disabled' })
    expect(insertDecision).not.toHaveBeenCalled()
  })

  it('runs exact M15 retirement validation without inserting a retirement audit', async () => {
    const artifacts = retirementArtifacts()
    const insertDecision = vi.fn()
    const source: ToolBrokerFallbackRetirementStore = {
      withCapabilityLock: vi.fn(async (_tenant: string, _id: string, _version: string, run) =>
        run(source)
      ),
      findDecisionByIdempotencyKey: vi.fn(async () => null),
      findLatestDecision: vi.fn(async () => null),
      findLatestAppliedRollout: vi.fn(async () => ({
        id: 'rollout-default',
        capability_id: capabilityId,
        capability_version: capabilityVersion,
        to_stage: 'default',
        decision: 'applied',
        emergency_disabled: false,
        scorecard_id: 'scorecard-1',
        created_at: '2026-07-13T07:00:00.000Z',
      })),
      findScorecard: vi.fn(async () => scorecard()),
      findArtifactsByIds: vi.fn(async (_tenant: string, ids: readonly string[]) =>
        artifacts.filter((artifact) => ids.includes(artifact.id))
      ),
      insertDecision,
    }
    const owner = new CanonicalFallbackRetirementGovernanceOwner(
      source as any,
      () => new Date('2026-07-15T09:00:00.000Z')
    )

    const result = await owner.previewDecision({
      tenantId,
      capabilityId,
      capabilityVersion,
      fallbackCapabilityId: 'pipedrive.interaction.search',
      fallbackCapabilityVersion: 'legacy-baseline',
      action: 'retire',
      idempotencyKey: 'preview-retirement',
      expectedDecisionId: null,
      rolloutDecisionId: 'rollout-default',
      scorecardId: 'scorecard-1',
      evidenceArtifactIds: {
        representativeSuite: 'artifact-representative',
        scorecardReproduction: 'artifact-reproduction',
        zeroReader: 'artifact-zero-reader',
        restoreRehearsal: 'artifact-restore',
      },
      reason: 'Preview only.',
      decidedBy: 'platform-admin-1',
    })

    expect(result.effective).toMatchObject({
      action: 'retire',
      lifecycle: 'logically_retired',
    })
    expect(insertDecision).not.toHaveBeenCalled()
  })
})
