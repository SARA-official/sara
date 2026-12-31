import { describe, expect, it, vi } from 'vitest'

import type { WorkPlannerDispatchRequest } from '../WorkPlannerDispatchPort'
import {
  logicalPoolForWorkPlannerDispatch,
  WorkPlannerPoolDispatchAdapter,
} from './WorkPlannerPoolDispatchAdapter'

const request: WorkPlannerDispatchRequest = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  run_id: '33333333-3333-4333-8333-333333333333',
  node_id: '44444444-4444-4444-8444-444444444444',
  node_key: 'answer',
  node_type: 'answer_synthesis',
  execution_pool: 'model',
  lease_owner: 'coordinator-1',
  lease_generation: '3',
  slice: {
    deadline_at: '2026-07-24T16:00:00.000Z',
    checkpoint_on_yield: true,
  },
  ingress_release_sha: 'a'.repeat(40),
}

describe('WorkPlannerPoolDispatchAdapter', () => {
  it('maps synthesis work to the isolated synthesis queue and stable job identity', async () => {
    const transport = { add: vi.fn(async () => undefined) }
    const adapter = new WorkPlannerPoolDispatchAdapter({
      runtimeEnvironment: 'dev',
      transport,
      now: () => Date.parse('2026-07-24T15:00:00.000Z'),
    })

    const first = await adapter.dispatch(request)
    const second = await adapter.dispatch(request)

    expect(first.dispatch_id).toBe(second.dispatch_id)
    expect(first.dispatched_at).toBe('2026-07-24T15:00:00.000Z')
    expect(transport.add).toHaveBeenCalledWith(
      'queue.dev.workplanner.synthesis',
      'workplanner.node.execute',
      expect.objectContaining({
        tenant_id: request.tenant_id,
        user_id: request.user_id,
        logical_pool: 'synthesis',
        execution_pool: 'model',
        ingress_release_sha: request.ingress_release_sha,
      }),
      expect.objectContaining({ attempts: 1, jobId: first.dispatch_id })
    )
  })

  it('keeps non-synthesis model work in the model pool', () => {
    expect(
      logicalPoolForWorkPlannerDispatch({
        execution_pool: 'model',
        node_type: 'evidence_evaluation',
      })
    ).toBe('model')
    expect(
      logicalPoolForWorkPlannerDispatch({
        execution_pool: 'database',
        node_type: 'candidate_discovery',
      })
    ).toBe('database')
  })

  it('rejects a stale slice without adding a Bull job', async () => {
    const transport = { add: vi.fn(async () => undefined) }
    const adapter = new WorkPlannerPoolDispatchAdapter({
      runtimeEnvironment: 'dev',
      transport,
      now: () => Date.parse(request.slice.deadline_at),
    })

    await expect(adapter.dispatch(request)).rejects.toThrow(/future slice deadline/)
    expect(transport.add).not.toHaveBeenCalled()
  })
})
