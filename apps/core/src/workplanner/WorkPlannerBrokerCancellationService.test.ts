import { describe, expect, it, vi } from 'vitest'

import { cancelWorkPlannerRunsForBrokerRun } from './WorkPlannerBrokerCancellationService'

describe('WorkPlanner Broker cancellation cascade', () => {
  it('cancels every non-terminal child DAG exactly once', async () => {
    const chain: any = {
      selectFrom: vi.fn(() => chain),
      select: vi.fn(() => chain),
      where: vi.fn(() => chain),
      execute: vi.fn(async () => [{ id: 'planner-1' }, { id: 'planner-2' }]),
    }
    const requestCancellation = vi.fn(async () => ({}))

    const result = await cancelWorkPlannerRunsForBrokerRun(
      { tenantId: 'tenant-1', brokerRunId: 'broker-1' },
      chain,
      { requestCancellation } as any
    )

    expect(result).toEqual({ matched_run_count: 2, cancelled_run_count: 2 })
    expect(requestCancellation).toHaveBeenNthCalledWith(1, 'tenant-1', 'planner-1')
    expect(requestCancellation).toHaveBeenNthCalledWith(2, 'tenant-1', 'planner-2')
    expect(chain.where).toHaveBeenCalledWith('parent_broker_run_id', '=', 'broker-1')
  })
})
