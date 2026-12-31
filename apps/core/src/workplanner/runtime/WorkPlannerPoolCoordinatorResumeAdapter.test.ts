import { describe, expect, it, vi } from 'vitest'

import { WorkPlannerPoolCoordinatorResumeAdapter } from './WorkPlannerPoolCoordinatorResumeAdapter'

describe('WorkPlannerPoolCoordinatorResumeAdapter', () => {
  it('persists an idempotent parent-run recovery intent', async () => {
    const request = vi.fn(async () => ({
      intent_id: '1',
      continuation_sequence: 1,
      delivered: false,
    }))
    const adapter = new WorkPlannerPoolCoordinatorResumeAdapter({ request })

    await adapter.resumeAfterNodeMutation({
      tenantId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      nodeId: '33333333-3333-4333-8333-333333333333',
      nodeLeaseGeneration: '7',
      outcome: 'completed',
    })

    expect(request).toHaveBeenCalledWith({
      tenantId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222',
      intentKey: 'pool:33333333-3333-4333-8333-333333333333:7:completed',
      trigger: 'recover',
    })
  })
})
