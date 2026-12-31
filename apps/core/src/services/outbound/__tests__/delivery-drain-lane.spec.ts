import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ query: string; values: unknown[] }>,
  due: [] as Array<{ tenant_id: string; user_id: string; due: string }>,
  contexts: [] as unknown[],
}))

vi.mock('kysely', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    execute: async () => {
      const query = strings.join('?').replace(/\s+/g, ' ').trim()
      fixture.calls.push({ query, values })
      return { rows: query.startsWith('SELECT tenant_id, user_id') ? fixture.due : [] }
    },
  }),
}))
vi.mock('../../DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (context: unknown, work: () => unknown) => {
    fixture.contexts.push(context)
    return work()
  },
}))

import { HEARTBEAT_EXPECTED_LANES } from '../../../heartbeat/types'
import { getHeartbeatLaneContract } from '../../../heartbeat/laneContracts'
import {
  drainOutboundSends,
  isOutboundDrainActivated,
  OUTBOUND_DRAIN_ACTIVATION_ENV,
  runOutboundSendDrainHeartbeatStep,
} from '../delivery/OutboundSendDrain'

function service() {
  return {
    expireAbandonedLeases: vi.fn().mockResolvedValue(undefined),
    processQueued: vi.fn().mockResolvedValue({ processed: 1, failed: 0 }),
  }
}

describe('outbound drain registration', () => {
  it('is a registered heartbeat lane that no environment enables by default', () => {
    expect(HEARTBEAT_EXPECTED_LANES).toContain('outbound.send_drain')
    expect(getHeartbeatLaneContract('outbound.send_drain')).toMatchObject({
      executionMode: 'scheduled_control',
      leaseTable: 'outbound_send',
      leaseOwnerField: 'lease_owner',
      leaseUntilField: 'lease_until',
      expiredLeaseRecovery: 'manual_review',
    })
    expect(isOutboundDrainActivated({})).toBe(false)
    expect(isOutboundDrainActivated({ [OUTBOUND_DRAIN_ACTIVATION_ENV]: '1' })).toBe(false)
    expect(isOutboundDrainActivated({ [OUTBOUND_DRAIN_ACTIVATION_ENV]: 'true' })).toBe(true)
  })

  it('skips without touching the queue while not activated', async () => {
    const runDrain = vi.fn()
    const log = vi.fn()
    const result = await runOutboundSendDrainHeartbeatStep({
      job: { log },
      tickNumber: 7,
      enabled: false,
      runDrain,
    })
    expect(result).toEqual({
      lane: 'outbound.send_drain',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    })
    expect(runDrain).not.toHaveBeenCalled()
  })

  it('reports counts and a failed drain without throwing out of the tick', async () => {
    const log = vi.fn()
    expect(
      await runOutboundSendDrainHeartbeatStep({
        job: { log },
        tickNumber: 8,
        enabled: true,
        runDrain: async () => ({
          due: 3,
          actors: 2,
          processed: 2,
          failed: 1,
          stopped: 0,
          errors: 0,
        }),
      })
    ).toMatchObject({ status: 'ran', discovered: 3, claimed: 3, enqueued: 2, errors: 0 })
    expect(
      await runOutboundSendDrainHeartbeatStep({
        job: { log },
        tickNumber: 9,
        enabled: true,
        runDrain: async () => {
          throw new Error('db down')
        },
      })
    ).toMatchObject({ status: 'failed', errors: 1, error: 'outbound_send_drain_failed' })
  })
})

describe('outbound drain pass', () => {
  beforeEach(() => {
    fixture.calls.length = 0
    fixture.contexts.length = 0
    fixture.due = []
  })

  it('expires leases, then drains each sender under its own tenant and user', async () => {
    fixture.due = [
      { tenant_id: 't1', user_id: 'u1', due: '2' },
      { tenant_id: 't2', user_id: 'u2', due: '1' },
    ]
    const sends = service()
    const result = await drainOutboundSends({ db: {} as never, service: sends })
    expect(sends.expireAbandonedLeases).toHaveBeenCalledOnce()
    expect(sends.processQueued).toHaveBeenNthCalledWith(1, {
      tenant_id: 't1',
      user_id: 'u1',
      limit: 10,
    })
    expect(sends.processQueued).toHaveBeenNthCalledWith(2, {
      tenant_id: 't2',
      user_id: 'u2',
      limit: 10,
    })
    expect(fixture.contexts).toEqual([
      expect.objectContaining({ isPlatformAdmin: true }),
      expect.objectContaining({ isPlatformAdmin: true }),
      { tenantId: 't1', userId: 'u1', tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: 't2', userId: 'u2', tenantRole: 'worker', isPlatformAdmin: false },
    ])
    expect(result).toEqual({ due: 3, actors: 2, processed: 2, failed: 0, stopped: 0, errors: 0 })
    const discovery = fixture.calls.find((call) => call.query.startsWith('SELECT tenant_id'))
    expect(discovery?.query).toContain("send_status = 'queued' AND retry_count < ?")
    expect(discovery?.values).toEqual([10, 3, 10])
  })

  it('isolates one sender failure and counts a stopped sender', async () => {
    fixture.due = [
      { tenant_id: 't1', user_id: 'u1', due: '1' },
      { tenant_id: 't2', user_id: 'u2', due: '1' },
    ]
    const sends = service()
    sends.processQueued
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ processed: 0, failed: 1, stopped_reason: 'rate_limited' })
    expect(await drainOutboundSends({ db: {} as never, service: sends })).toEqual({
      due: 2,
      actors: 2,
      processed: 0,
      failed: 1,
      stopped: 1,
      errors: 1,
    })
  })
})
