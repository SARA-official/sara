import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerOperatorInspectionService } from './ToolBrokerOperatorInspectionService'

const now = new Date('2026-07-13T09:00:00.000Z')

function build() {
  return {
    service_version: '1.0.0',
    build_commit: '0123456789abcdef0123456789abcdef01234567',
    build_time: '2026-07-13T08:00:00.000Z',
    build_dirty: false,
    capability_registry_digest: 'a'.repeat(64),
    metadata_source: 'bundle_manifest' as const,
  }
}

function snapshot() {
  return {
    reference: {
      id: 'snapshot-1',
      graph_hash: 'graph-hash-1',
      schema: 'sara.toolbroker.capability-graph.v1',
    },
    snapshot: {
      capabilities: [
        { card: { id: 'case.research', version: '1.0.0' } },
        { card: { id: 'invoice.latest_n', version: '1.0.0' } },
      ],
    },
  }
}

describe('ToolBrokerOperatorInspectionService', () => {
  it('builds a bounded read-only snapshot from canonical owners and raises lifecycle alerts', async () => {
    const dependencies = {
      graph: { getPersistedHeadSnapshot: vi.fn(async () => snapshot()) },
      evaluations: {
        listCapabilityScorecards: vi.fn(async () => [
          {
            id: 'scorecard-1',
            capability_id: 'invoice.latest_n',
            capability_version: '1.0.0',
            status: 'passed',
            sample_size: 20,
            critical_regression_count: 0,
          },
        ]),
        listEvalRuns: vi.fn(async () => [
          {
            id: 'eval-stale',
            capability_id: 'case.research',
            capability_version: '1.0.0',
            mode: 'shadow',
            status: 'running',
            verdict: null,
            created_at: '2026-07-13T08:00:00.000Z',
          },
        ]),
      },
      rollouts: {
        getEffectiveRollouts: vi.fn(async () => [
          {
            capability_id: 'case.research',
            capability_version: '1.0.0',
            managed: true,
            stage: 'disabled',
            execution_allowed: false,
            emergency_disabled: true,
            decision_id: 'decision-disabled',
            reason: 'operator disabled',
          },
          {
            capability_id: 'invoice.latest_n',
            capability_version: '1.0.0',
            managed: true,
            stage: 'preferred',
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: 'decision-preferred',
            reason: null,
          },
        ]),
      },
      queues: {
        sample: vi.fn(async () => [
          {
            sampled_at: now.toISOString(),
            queue: 'queue.workplanner.run',
            waiting: 4,
            active: 1,
            delayed: 0,
            failed: 0,
            oldest_waiting_age_ms: 180_000,
          },
        ]),
      },
      now: () => now,
      loadBuild: build,
    }

    const result = await new ToolBrokerOperatorInspectionService(dependencies as any).inspect({
      tenantId: 'tenant-1',
      staleEvalRunAgeMs: 60_000,
      queueWarningAgeMs: 120_000,
    })

    expect(result).toMatchObject({
      mutations_performed: 0,
      summary: {
        capability_count: 2,
        executable_capability_count: 1,
        emergency_disabled_count: 1,
        passing_scorecard_count: 1,
        active_eval_run_count: 1,
        stale_eval_run_count: 1,
        alert_count: 3,
      },
    })
    expect(result.alerts.map((alert) => alert.code)).toEqual([
      'CAPABILITY_EMERGENCY_DISABLED',
      'STALE_EVALUATION_RUN',
      'QUEUE_WAIT_AGE_HIGH',
    ])
    expect(dependencies.rollouts.getEffectiveRollouts).toHaveBeenCalledTimes(1)
  })

  it('fails closed when immutable build provenance is unavailable', async () => {
    const service = new ToolBrokerOperatorInspectionService({
      graph: { getPersistedHeadSnapshot: vi.fn() } as any,
      evaluations: {} as any,
      rollouts: {} as any,
      queues: {} as any,
      loadBuild: () => ({ ...build(), metadata_source: 'environment' as any }),
    })

    await expect(service.inspect({ tenantId: 'tenant-1' })).rejects.toThrow(
      /immutable production build manifest/i
    )
  })

  it('does not treat a tenant-authorized verified connector read as rollout without a scorecard', async () => {
    const service = new ToolBrokerOperatorInspectionService({
      graph: {
        getPersistedHeadSnapshot: vi.fn(async () => ({
          ...snapshot(),
          snapshot: {
            capabilities: [{ card: { id: 'moco.invoice.semantic', version: '2.0.0' } }],
          },
        })),
      },
      evaluations: {
        listCapabilityScorecards: vi.fn(async () => []),
        listEvalRuns: vi.fn(async () => []),
      },
      rollouts: {
        getEffectiveRollouts: vi.fn(async () => [
          {
            capability_id: 'moco.invoice.semantic',
            capability_version: '2.0.0',
            managed: true,
            stage: null,
            execution_allowed: true,
            emergency_disabled: false,
            decision_id: null,
            reason: 'Verified tenant connection authorizes safe reads.',
          },
        ]),
      },
      queues: { sample: vi.fn(async () => []) },
      now: () => now,
      loadBuild: build,
    } as any)

    const result = await service.inspect({ tenantId: 'tenant-1' })

    expect(result.summary).toMatchObject({ executable_capability_count: 1, alert_count: 0 })
    expect(result.alerts).toEqual([])
  })

  it('fails without creating a Capability Graph when no persisted head exists', async () => {
    const service = new ToolBrokerOperatorInspectionService({
      graph: { getPersistedHeadSnapshot: vi.fn(async () => null) },
      evaluations: {} as any,
      rollouts: {} as any,
      queues: {} as any,
      loadBuild: build,
    })

    await expect(service.inspect({ tenantId: 'tenant-1' })).rejects.toThrow(
      /no persisted Capability Graph head/i
    )
  })
})
