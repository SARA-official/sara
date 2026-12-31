import { describe, expect, it } from 'vitest'
import {
  HEARTBEAT_JOB_RETENTION,
  heartbeatJobOptions,
  heartbeatLeaseJobId,
} from '../../heartbeat/jobOptions'

describe('heartbeat job options', () => {
  it('uses a new BullMQ id for every durable retry lease', () => {
    expect(
      heartbeatLeaseJobId({
        lane: 'asset.extract',
        itemId: 'source-job-1',
        leaseGeneration: 2,
      })
    ).toBe('asset.extract-source-job-1-lease-2')
    expect(() =>
      heartbeatLeaseJobId({
        lane: 'asset.extract',
        itemId: 'source-job-1',
        leaseGeneration: null,
      })
    ).toThrow('A positive lease generation is required')
  })

  it('adds bounded completed and failed job retention defaults', () => {
    const options = heartbeatJobOptions({ jobId: 'heartbeat-test-job' })

    expect(options).toMatchObject({
      jobId: 'heartbeat-test-job',
      removeOnComplete: HEARTBEAT_JOB_RETENTION.removeOnComplete,
      removeOnFail: HEARTBEAT_JOB_RETENTION.removeOnFail,
    })
  })

  it('preserves explicit retention overrides', () => {
    const options = heartbeatJobOptions({
      jobId: 'heartbeat-test-job',
      removeOnComplete: 10,
      removeOnFail: false,
    })

    expect(options.removeOnComplete).toBe(10)
    expect(options.removeOnFail).toBe(false)
  })
})
