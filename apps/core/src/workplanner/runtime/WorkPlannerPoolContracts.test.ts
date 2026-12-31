import { describe, expect, it } from 'vitest'

import { parseWorkPlannerPoolJobData } from './WorkPlannerPoolContracts'

const validJob = {
  tenant_id: '11111111-1111-4111-8111-111111111111',
  user_id: '22222222-2222-4222-8222-222222222222',
  run_id: '33333333-3333-4333-8333-333333333333',
  node_id: '44444444-4444-4444-8444-444444444444',
  execution_pool: 'model',
  logical_pool: 'synthesis',
  node_lease_owner: 'worker:node-1',
  node_lease_generation: 3,
  slice_deadline_at: '2026-07-24T15:10:00.000Z',
  runtime_environment: 'production',
  ingress_release_sha: 'a'.repeat(40),
} as const

describe('WorkPlanner specialized pool contract', () => {
  it('requires lease ownership and release provenance and normalizes generation', () => {
    expect(parseWorkPlannerPoolJobData(validJob)).toMatchObject({
      node_lease_generation: '3',
      runtime_environment: 'production',
      ingress_release_sha: 'a'.repeat(40),
      execution_pool: 'model',
      logical_pool: 'synthesis',
    })
  })

  it('rejects logical pools routed to a different physical queue', () => {
    expect(() => parseWorkPlannerPoolJobData({ ...validJob, execution_pool: 'database' })).toThrow(
      /does not match/
    )
  })

  it('rejects malformed leases, provenance, and extra payload fields', () => {
    expect(() => parseWorkPlannerPoolJobData({ ...validJob, node_lease_generation: 0 })).toThrow()
    expect(() =>
      parseWorkPlannerPoolJobData({ ...validJob, ingress_release_sha: 'latest' })
    ).toThrow()
    expect(() => parseWorkPlannerPoolJobData({ ...validJob, raw_prompt: 'secret' })).toThrow()
  })
})
