import { describe, expect, it, vi } from 'vitest'

import type { WorkPlannerNodeSnapshot } from '../types'
import {
  WorkPlannerPoolCoordinatorAdapter,
  type WorkPlannerDispatchedNodeServicePort,
} from './WorkPlannerPoolCoordinatorAdapter'
import type { WorkPlannerTenantExecutionBoundary } from './WorkPlannerPoolProcessor'

const tenantId = '11111111-1111-4111-8111-111111111111'
const runId = '22222222-2222-4222-8222-222222222222'
const nodeId = '33333333-3333-4333-8333-333333333333'
const leaseOwner = 'pool-worker'
const leaseGeneration = '7'

function leaseInput() {
  return {
    tenantId,
    runId,
    nodeId,
    nodeLeaseOwner: leaseOwner,
    nodeLeaseGeneration: leaseGeneration,
  }
}

function snapshot(checkpoint: Record<string, unknown> = { cursor: 'server-owned' }) {
  return {
    id: nodeId,
    parent_node_id: null,
    expansion_key: null,
    node_key: 'search',
    node_type: 'email_retrieval',
    execution_pool: 'database',
    status: 'dispatched',
    required: true,
    priority: 0,
    attempt: 1,
    max_attempts: 3,
    depends_on: [],
    checkpoint,
    progress_fingerprint: null,
    consecutive_no_progress_slices: 0,
    dispatched_at: new Date(0).toISOString(),
    started_at: new Date(0).toISOString(),
    finished_at: null,
    error: null,
  } satisfies WorkPlannerNodeSnapshot
}

function harness(overrides: Partial<WorkPlannerDispatchedNodeServicePort> = {}) {
  const calls: string[] = []
  const service: WorkPlannerDispatchedNodeServicePort = {
    assertDispatchedNodeLease: vi.fn(async () => {
      calls.push('assert')
      return snapshot()
    }),
    renewDispatchedNodeLease: vi.fn(async () => {
      calls.push('renew')
      return true
    }),
    completeDispatchedNodeExecution: vi.fn(async () => {
      calls.push('complete')
    }),
    failDispatchedNodeExecution: vi.fn(async () => {
      calls.push('fail')
      return { ...snapshot(), status: 'retry_scheduled' as const }
    }),
    deferDispatchedNode: vi.fn(async () => {
      calls.push('defer')
    }),
    ...overrides,
  }
  const tenantBoundary: WorkPlannerTenantExecutionBoundary = {
    run: vi.fn(async (identity, operation) => {
      expect(identity).toEqual({ tenantId, userId: null })
      calls.push('tenant:start')
      try {
        return await operation()
      } finally {
        calls.push('tenant:end')
      }
    }),
  }
  const resumeCoordinator = {
    resumeAfterNodeMutation: vi.fn(async () => {
      calls.push('resume')
    }),
  }
  return {
    calls,
    service,
    resumeCoordinator,
    adapter: new WorkPlannerPoolCoordinatorAdapter({
      service,
      tenantBoundary,
      resumeCoordinator,
      now: () => Date.parse('2026-07-24T12:00:00.000Z'),
    }),
  }
}

describe('WorkPlannerPoolCoordinatorAdapter', () => {
  it('rechecks the durable dispatched lease inside tenant context', async () => {
    const { adapter, calls, service } = harness()

    await adapter.assertDispatchedLease({ ...leaseInput(), stage: 'before_execution' })

    expect(calls).toEqual(['tenant:start', 'assert', 'tenant:end'])
    expect(service.assertDispatchedNodeLease).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      leaseOwner,
      leaseGeneration,
    })
  })

  it('renews the generation-fenced node lease inside tenant context', async () => {
    const { adapter, calls, service } = harness()

    await expect(
      adapter.renewDispatchedLease({ ...leaseInput(), leaseTtlMs: 45_000 })
    ).resolves.toBe(true)

    expect(calls).toEqual(['tenant:start', 'renew', 'tenant:end'])
    expect(service.renewDispatchedNodeLease).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      leaseOwner,
      leaseGeneration,
      leaseMs: 45_000,
    })
  })

  it('projects successful pool output through the transactional completion fence', async () => {
    const { adapter, calls, service, resumeCoordinator } = harness()

    await adapter.completeDispatchedLease({
      ...leaseInput(),
      result: {
        status: 'completed',
        output: { evidence_refs: ['opaque:1'] },
        coverage: { status: 'partial' },
        safe_detail: { returned_count: 1 },
      },
      ingressReleaseSha: 'a'.repeat(40),
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })

    expect(calls).toEqual(['tenant:start', 'complete', 'resume', 'tenant:end'])
    expect(service.completeDispatchedNodeExecution).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      leaseOwner,
      leaseGeneration,
      result: {
        status: 'completed',
        output: { evidence_refs: ['opaque:1'] },
        coverage: { status: 'partial' },
        safe_detail: { returned_count: 1 },
      },
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })
    expect(resumeCoordinator.resumeAfterNodeMutation).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      nodeLeaseGeneration: leaseGeneration,
      outcome: 'completed',
    })
  })

  it('uses the server-owned checkpoint when deferring without an attempt', async () => {
    const durableCheckpoint = { cursor: 'durable-cursor', candidates_examined: 12 }
    const { adapter, calls, service } = harness({
      assertDispatchedNodeLease: vi.fn(async () => {
        calls.push('assert')
        return snapshot(durableCheckpoint)
      }),
    })

    await adapter.deferDispatchedLeaseWithoutAttempt({
      ...leaseInput(),
      reason: 'pool_capacity',
      retryAfterMs: 2_500,
      consumesWorkPlannerAttempt: false,
      semanticCoverageChanged: false,
    })

    expect(calls).toEqual(['tenant:start', 'assert', 'defer', 'resume', 'tenant:end'])
    expect(service.deferDispatchedNode).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      leaseOwner,
      leaseGeneration,
      checkpoint: durableCheckpoint,
      reason: 'pool_capacity',
      resumeAt: new Date('2026-07-24T12:00:02.500Z'),
    })
  })

  it('projects pool failure through the transactional failure fence and resumes', async () => {
    const error = new Error('node failed')
    const { adapter, calls, service, resumeCoordinator } = harness()

    await expect(
      adapter.failDispatchedLease({
        ...leaseInput(),
        error,
        durationMs: 125,
        ingressReleaseSha: 'a'.repeat(40),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    ).resolves.toBe('retry_scheduled')

    expect(calls).toEqual(['tenant:start', 'fail', 'resume', 'tenant:end'])
    expect(service.failDispatchedNodeExecution).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      leaseOwner,
      leaseGeneration,
      error,
      durationMs: 125,
      ingressReleaseSha: 'a'.repeat(40),
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })
    expect(resumeCoordinator.resumeAfterNodeMutation).toHaveBeenCalledWith({
      tenantId,
      runId,
      nodeId,
      nodeLeaseGeneration: leaseGeneration,
      outcome: 'failed',
    })
  })

  it('propagates a stale lease fence without invoking a later mutation', async () => {
    const error = Object.assign(new Error('NODE_LEASE_LOST'), { code: 'NODE_LEASE_LOST' })
    const complete = vi.fn()
    const defer = vi.fn()
    const { adapter } = harness({
      assertDispatchedNodeLease: vi.fn(async () => {
        throw error
      }),
      completeDispatchedNodeExecution: complete,
      deferDispatchedNode: defer,
    })

    await expect(
      adapter.deferDispatchedLeaseWithoutAttempt({
        ...leaseInput(),
        reason: 'slice_deadline_elapsed',
        retryAfterMs: 0,
        consumesWorkPlannerAttempt: false,
        semanticCoverageChanged: false,
      })
    ).rejects.toBe(error)
    expect(complete).not.toHaveBeenCalled()
    expect(defer).not.toHaveBeenCalled()
  })

  it('propagates the transactional cancellation fence from completion', async () => {
    const error = Object.assign(new Error('RUN_CANCELLED'), { code: 'RUN_CANCELLED' })
    const { adapter, calls } = harness({
      completeDispatchedNodeExecution: vi.fn(async () => {
        calls.push('complete')
        throw error
      }),
    })

    await expect(
      adapter.completeDispatchedLease({
        ...leaseInput(),
        result: { status: 'completed', output: { ignored: true } },
        ingressReleaseSha: 'a'.repeat(40),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    ).rejects.toBe(error)
    expect(calls).toEqual(['tenant:start', 'complete', 'tenant:end'])
  })
})


it('takes long research classification only from the fenced server snapshot', async () => {
  const { adapter } = harness({ assertDispatchedNodeLease: async () => ({
    ...snapshot(), timeout_policy: 'inactivity',
  }) })
  await expect(adapter.assertDispatchedLease({ ...leaseInput(), stage: 'before_execution' }))
    .resolves.toEqual({ timeoutPolicy: 'inactivity' })
})
