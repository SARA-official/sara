import { describe, expect, it, vi } from 'vitest'

import { WorkPlannerPoolExecutionAdapter } from './WorkPlannerPoolExecutionAdapter'

describe('WorkPlannerPoolExecutionAdapter', () => {
  it('delegates to the canonical dispatched-node executor with exact fences', async () => {
    const executeDispatchedNode = vi.fn(async () => ({
      status: 'completed' as const,
      output: { refs: ['opaque:1'] },
    }))
    const adapter = new WorkPlannerPoolExecutionAdapter({ executeDispatchedNode })
    const signal = new AbortController().signal

    const result = await adapter.execute({
      job: {
        tenant_id: '11111111-1111-4111-8111-111111111111',
        user_id: null,
        run_id: '22222222-2222-4222-8222-222222222222',
        node_id: '33333333-3333-4333-8333-333333333333',
        execution_pool: 'database',
        logical_pool: 'database',
        node_lease_owner: 'coordinator-1',
        node_lease_generation: '9',
        slice_deadline_at: '2026-07-24T16:00:00.000Z',
        runtime_environment: 'dev',
        ingress_release_sha: 'a'.repeat(40),
      },
      signal,
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
      poolLeaseToken: 'opaque-lease-token',
    })

    expect(result).toEqual({ status: 'completed', output: { refs: ['opaque:1'] } })
    expect(executeDispatchedNode).toHaveBeenCalledWith({
      tenantId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      nodeId: '33333333-3333-4333-8333-333333333333',
      leaseOwner: 'coordinator-1',
      leaseGeneration: '9',
      sliceDeadlineAt: new Date('2026-07-24T16:00:00.000Z'),
      signal,
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
      ingressReleaseSha: 'a'.repeat(40),
    })
  })
})
