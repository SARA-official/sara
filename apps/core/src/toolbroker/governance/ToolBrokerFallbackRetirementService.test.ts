import { describe, expect, it } from 'vitest'

import { ToolBrokerError } from '../errors/ToolBrokerError'
import type {
  InsertFallbackRetirementDecision,
  ToolBrokerFallbackArtifactRow,
  ToolBrokerFallbackRetirementDecisionRow,
  ToolBrokerFallbackRetirementStore,
  ToolBrokerFallbackRolloutRow,
  ToolBrokerFallbackScorecardRow,
} from './ToolBrokerFallbackRetirementStore'
import { ToolBrokerFallbackRetirementService } from './ToolBrokerFallbackRetirementService'
import { hashFallbackRetirementArtifact } from './FallbackRetirementEvidence'

function passingGates(): readonly Record<string, unknown>[] {
  return [
    { gate_key: 'representative', comparator: 'gte', threshold: 1, critical: true, passed: true },
  ]
}

function rollout(): ToolBrokerFallbackRolloutRow {
  return {
    id: 'rollout-default',
    capability_id: 'pipedrive.interaction.semantic',
    capability_version: '1.0.0',
    to_stage: 'default',
    decision: 'applied',
    emergency_disabled: false,
    scorecard_id: 'scorecard-1',
    created_at: '2026-07-13T07:00:00.000Z',
  }
}

function scorecard(): ToolBrokerFallbackScorecardRow {
  return {
    id: 'scorecard-1',
    capability_id: 'pipedrive.interaction.semantic',
    capability_version: '1.0.0',
    status: 'passed',
    sample_size: 100,
    critical_regression_count: 0,
    gates_json: passingGates(),
  }
}

function artifacts(): ToolBrokerFallbackArtifactRow[] {
  const base = {
    capability_id: 'pipedrive.interaction.semantic',
    capability_version: '1.0.0',
    scorecard_id: 'scorecard-1',
  }
  const values = [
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
  return values.map((value) => ({
    ...value,
    artifact_hash: hashFallbackRetirementArtifact(value.artifact_json),
  }))
}

class FakeStore implements ToolBrokerFallbackRetirementStore {
  readonly decisions: ToolBrokerFallbackRetirementDecisionRow[] = []
  rollout: ToolBrokerFallbackRolloutRow | null = rollout()
  scorecard: ToolBrokerFallbackScorecardRow | null = scorecard()
  artifacts: ToolBrokerFallbackArtifactRow[] = artifacts()

  async withCapabilityLock<T>(
    _tenantId: string,
    _capabilityId: string,
    _capabilityVersion: string,
    operation: (store: ToolBrokerFallbackRetirementStore) => Promise<T>
  ): Promise<T> {
    return operation(this)
  }

  async findDecisionByIdempotencyKey(
    _tenantId: string,
    idempotencyKey: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null> {
    return this.decisions.find((item) => item.idempotency_key === idempotencyKey) ?? null
  }

  async findLatestDecision(
    _tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null> {
    return (
      [...this.decisions]
        .reverse()
        .find(
          (item) =>
            item.capability_id === capabilityId && item.capability_version === capabilityVersion
        ) ?? null
    )
  }

  async findLatestDecisions(): Promise<ToolBrokerFallbackRetirementDecisionRow[]> {
    return [...this.decisions]
  }

  async findLatestAppliedRollout(): Promise<ToolBrokerFallbackRolloutRow | null> {
    return this.rollout
  }

  async findScorecard(): Promise<ToolBrokerFallbackScorecardRow | null> {
    return this.scorecard
  }

  async findArtifactsByIds(
    _tenantId: string,
    artifactIds: readonly string[]
  ): Promise<ToolBrokerFallbackArtifactRow[]> {
    return this.artifacts.filter((item) => artifactIds.includes(item.id))
  }

  async insertDecision(
    input: InsertFallbackRetirementDecision
  ): Promise<ToolBrokerFallbackRetirementDecisionRow> {
    const row: ToolBrokerFallbackRetirementDecisionRow = {
      id: `decision-${this.decisions.length + 1}`,
      decision_sequence: String(this.decisions.length + 1),
      tenant_id: input.tenantId,
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      fallback_capability_id: input.fallbackCapabilityId,
      fallback_capability_version: input.fallbackCapabilityVersion,
      idempotency_key: input.idempotencyKey,
      action: input.action,
      prior_decision_id: input.priorDecisionId,
      rollout_decision_id: input.rolloutDecisionId,
      scorecard_id: input.scorecardId,
      evidence_json: input.evidence,
      reason: input.reason,
      decided_by: input.decidedBy,
      decision_hash: input.decisionHash,
      created_at: '2026-07-14T09:00:00.000Z',
    }
    this.decisions.push(row)
    return row
  }
}

function retirementRequest() {
  return {
    tenantId: 'tenant-1',
    capabilityId: 'pipedrive.interaction.semantic',
    capabilityVersion: '1.0.0',
    fallbackCapabilityId: 'pipedrive.interaction.search',
    fallbackCapabilityVersion: 'legacy-baseline',
    action: 'retire' as const,
    idempotencyKey: 'retire-pipedrive-v1',
    expectedDecisionId: null,
    rolloutDecisionId: 'rollout-default',
    scorecardId: 'scorecard-1',
    evidenceArtifactIds: {
      representativeSuite: 'artifact-representative',
      scorecardReproduction: 'artifact-reproduction',
      zeroReader: 'artifact-zero-reader',
      restoreRehearsal: 'artifact-restore',
    },
    reason: 'Retire only after exact measured evidence passes.',
    decidedBy: 'operator-1',
  }
}

describe('ToolBrokerFallbackRetirementService', () => {
  it('rejects retirement when any required evidence is missing', async () => {
    const store = new FakeStore()
    store.artifacts = store.artifacts.filter(
      (item) => item.artifact_kind !== 'fallback_zero_reader'
    )

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects stale compare-and-set state', async () => {
    const store = new FakeStore()
    const service = new ToolBrokerFallbackRetirementService(store)
    await service.requestDecision(retirementRequest())

    await expect(
      service.requestDecision({
        ...retirementRequest(),
        idempotencyKey: 'stale-restore',
        action: 'restore',
        expectedDecisionId: null,
        rolloutDecisionId: null,
        scorecardId: null,
        evidenceArtifactIds: null,
      })
    ).rejects.toMatchObject({ code: 'ROLLOUT_STATE_CONFLICT', retryable: true })
  })

  it('returns the same decision for an identical idempotent request', async () => {
    const store = new FakeStore()
    const service = new ToolBrokerFallbackRetirementService(store)
    const first = await service.requestDecision(retirementRequest())
    const replay = await service.requestDecision(retirementRequest())

    expect(replay).toEqual(first)
    expect(store.decisions).toHaveLength(1)
  })

  it('appends an explicit restore that makes the exact fallback active', async () => {
    const store = new FakeStore()
    const service = new ToolBrokerFallbackRetirementService(store)
    const retired = await service.requestDecision(retirementRequest())
    const restored = await service.requestDecision({
      ...retirementRequest(),
      idempotencyKey: 'restore-pipedrive-v1',
      action: 'restore',
      expectedDecisionId: retired.decision.decision_id,
      rolloutDecisionId: null,
      scorecardId: null,
      evidenceArtifactIds: null,
      reason: 'Restore the exact fallback after operator review.',
    })

    expect(restored.effective).toMatchObject({ action: 'restore', lifecycle: 'active' })
    expect(store.decisions.map((item) => item.action)).toEqual(['retire', 'restore'])
  })

  it('rejects evidence from another capability version', async () => {
    const store = new FakeStore()
    store.artifacts = store.artifacts.map((item) =>
      item.id === 'artifact-zero-reader' ? { ...item, capability_version: '2.0.0' } : item
    )

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toBeInstanceOf(ToolBrokerError)
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects zero-reader evidence whose observation starts before the current default rollout', async () => {
    const store = new FakeStore()
    store.rollout = { ...rollout(), created_at: '2026-07-13T09:00:00.000Z' }

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects restore rehearsal evidence created before the current default rollout', async () => {
    const store = new FakeStore()
    store.rollout = { ...rollout(), created_at: '2026-07-14T09:00:00.000Z' }
    store.artifacts = store.artifacts.map((item) =>
      item.id === 'artifact-zero-reader'
        ? {
            ...item,
            artifact_json: {
              schema: 'sara.toolbroker.fallback-zero-reader.v1',
              fallback_capability_id: 'pipedrive.interaction.search',
              fallback_capability_version: 'legacy-baseline',
              observation_window_started_at: '2026-07-14T09:05:00.000Z',
              observation_window_ended_at: '2026-07-14T10:00:00.000Z',
              reader_count: 0,
              source: 'runtime_telemetry',
            },
          }
        : item
    )

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects a zero-reader window shorter than the registered minimum', async () => {
    const store = new FakeStore()
    store.artifacts = store.artifacts.map((item) => {
      if (item.id !== 'artifact-zero-reader') return item
      const artifact_json = {
        ...(item.artifact_json as Record<string, unknown>),
        observation_window_ended_at: '2026-07-13T08:00:01.000Z',
      }
      return {
        ...item,
        artifact_json,
        artifact_hash: hashFallbackRetirementArtifact(artifact_json),
      }
    })

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects an artifact whose stored hash does not match its content', async () => {
    const store = new FakeStore()
    store.artifacts = store.artifacts.map((item) =>
      item.id === 'artifact-zero-reader' ? { ...item, artifact_hash: 'a'.repeat(64) } : item
    )

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })

  it('rejects a zero-reader observation window that ends in the future', async () => {
    const store = new FakeStore()
    store.artifacts = store.artifacts.map((item) => {
      if (item.id !== 'artifact-zero-reader') return item
      const artifact_json = {
        ...(item.artifact_json as Record<string, unknown>),
        observation_window_ended_at: '2099-07-14T08:00:00.000Z',
      }
      return {
        ...item,
        artifact_json,
        artifact_hash: hashFallbackRetirementArtifact(artifact_json),
      }
    })

    await expect(
      new ToolBrokerFallbackRetirementService(store).requestDecision(retirementRequest())
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(store.decisions).toHaveLength(0)
  })
})
