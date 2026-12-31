import { describe, expect, it, vi } from 'vitest'

import { WorkPlannerBoundedPoolDispatcher } from './WorkPlannerPoolDispatcher'

const input = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  run_id: '33333333-3333-4333-8333-333333333333',
  node_id: '44444444-4444-4444-8444-444444444444',
  logical_pool: 'synthesis',
  node_lease_owner: 'coordinator:node-1',
  node_lease_generation: '7',
  slice_deadline_at: '2026-07-24T16:00:00.000Z',
} as const

describe('WorkPlannerBoundedPoolDispatcher', () => {
  it('dispatches synthesis to its environment-owned queue with one BullMQ attempt', async () => {
    const transport = { add: vi.fn(async () => undefined) }
    const dispatcher = new WorkPlannerBoundedPoolDispatcher({
      runtimeEnvironment: 'dev',
      ingressReleaseSha: 'a'.repeat(40),
      transport,
      now: () => Date.parse('2026-07-24T15:00:00.000Z'),
    })

    const result = await dispatcher.dispatch(input)

    expect(result.queueName).toBe('queue.dev.workplanner.synthesis')
    expect(result.job).toMatchObject({
      execution_pool: 'model',
      logical_pool: 'synthesis',
      runtime_environment: 'dev',
      ingress_release_sha: 'a'.repeat(40),
    })
    expect(transport.add).toHaveBeenCalledWith(
      'queue.dev.workplanner.synthesis',
      'workplanner.node.execute',
      result.job,
      expect.objectContaining({ attempts: 1, jobId: result.jobId })
    )
  })

  it('uses stable idempotent job identity for the same node lease generation', async () => {
    const transport = { add: vi.fn(async () => undefined) }
    const dispatcher = new WorkPlannerBoundedPoolDispatcher({
      runtimeEnvironment: 'production',
      ingressReleaseSha: 'b'.repeat(40),
      transport,
      now: () => Date.parse('2026-07-24T15:00:00.000Z'),
    })

    const first = await dispatcher.dispatch({ ...input, logical_pool: 'database' })
    const second = await dispatcher.dispatch({ ...input, logical_pool: 'database' })
    expect(first.jobId).toBe(second.jobId)
    expect(first.queueName).toBe('queue.production.workplanner.database')
  })

  it('rejects stale slices before transport', async () => {
    const transport = { add: vi.fn(async () => undefined) }
    const dispatcher = new WorkPlannerBoundedPoolDispatcher({
      runtimeEnvironment: 'dev',
      ingressReleaseSha: 'c'.repeat(40),
      transport,
      now: () => Date.parse(input.slice_deadline_at),
    })

    await expect(dispatcher.dispatch(input)).rejects.toThrow(/future slice deadline/)
    expect(transport.add).not.toHaveBeenCalled()
  })
})
