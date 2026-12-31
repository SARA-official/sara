import { describe, expect, it, vi } from 'vitest'

import type { WorkPlannerDispatchRequest } from '../WorkPlannerDispatchPort'
import { WorkPlannerSpecializedPoolDispatchCoordinator } from './WorkPlannerSpecializedPoolDispatchCoordinator'

const request: WorkPlannerDispatchRequest & { checkpoint: Record<string, unknown> } = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  user_id: null,
  run_id: '22222222-2222-4222-8222-222222222222',
  node_id: '33333333-3333-4333-8333-333333333333',
  node_key: 'candidate',
  node_type: 'candidate_discovery',
  execution_pool: 'database',
  lease_owner: 'coordinator-1',
  lease_generation: '4',
  slice: {
    deadline_at: '2026-07-24T16:00:00.000Z',
    checkpoint_on_yield: true,
  },
  ingress_release_sha: 'a'.repeat(40),
  checkpoint: { cursor: 'durable' },
}

function harness(input: { marked?: boolean; dispatchError?: Error } = {}) {
  const calls: string[] = []
  const authority = {
    markNodeDispatched: vi.fn(async () => {
      calls.push('mark')
      return input.marked ?? true
    }),
    deferDispatchedNode: vi.fn(async () => {
      calls.push('defer')
    }),
  }
  const dispatchPort = {
    dispatch: vi.fn(async () => {
      calls.push('dispatch')
      if (input.dispatchError) throw input.dispatchError
      return { dispatch_id: 'stable-job-id', dispatched_at: '2026-07-24T15:00:00.000Z' }
    }),
  }
  return {
    calls,
    authority,
    dispatchPort,
    coordinator: new WorkPlannerSpecializedPoolDispatchCoordinator({
      authority,
      dispatchPort,
      now: () => Date.parse('2026-07-24T15:00:00.000Z'),
      deliveryRetryMs: 2_500,
    }),
  }
}

describe('WorkPlannerSpecializedPoolDispatchCoordinator', () => {
  it('marks the exact lease before idempotent transport delivery', async () => {
    const { coordinator, calls, authority, dispatchPort } = harness()

    await expect(coordinator.dispatch(request)).resolves.toEqual({
      status: 'dispatched',
      receipt: {
        dispatch_id: 'stable-job-id',
        dispatched_at: '2026-07-24T15:00:00.000Z',
      },
    })
    expect(calls).toEqual(['mark', 'dispatch'])
    expect(authority.markNodeDispatched).toHaveBeenCalledWith({
      tenantId: request.tenant_id,
      runId: request.run_id,
      nodeId: request.node_id,
      workerId: request.lease_owner,
      leaseGeneration: request.lease_generation,
    })
    expect(dispatchPort.dispatch).toHaveBeenCalledWith(request)
  })

  it('does not deliver a stale owner/generation', async () => {
    const { coordinator, calls, dispatchPort } = harness({ marked: false })

    await expect(coordinator.dispatch(request)).resolves.toEqual({ status: 'stale' })
    expect(calls).toEqual(['mark'])
    expect(dispatchPort.dispatch).not.toHaveBeenCalled()
  })

  it('defers a failed delivery without consuming the WorkPlanner attempt', async () => {
    const { coordinator, calls, authority } = harness({
      dispatchError: new Error('redis unavailable'),
    })

    await expect(coordinator.dispatch(request)).resolves.toEqual({
      status: 'deferred',
      retry_after_ms: 2_500,
      attempt_consumed: false,
    })
    expect(calls).toEqual(['mark', 'dispatch', 'defer'])
    expect(authority.deferDispatchedNode).toHaveBeenCalledWith({
      tenantId: request.tenant_id,
      runId: request.run_id,
      nodeId: request.node_id,
      leaseOwner: request.lease_owner,
      leaseGeneration: request.lease_generation,
      checkpoint: request.checkpoint,
      reason: 'dispatch_delivery_failed',
      resumeAt: new Date('2026-07-24T15:00:02.500Z'),
    })
  })
})
