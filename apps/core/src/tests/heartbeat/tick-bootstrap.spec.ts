import { describe, it, expect, vi } from 'vitest'
import { ensureHeartbeatTickRepeatable, TICK_JOB_KEY, TICK_JOB_NAME } from '../../heartbeat/tickJob'

describe('Heartbeat tick bootstrap', () => {
  it('registers a repeatable tick with stable key', async () => {
    const queue: any = {
      add: vi.fn(async () => ({ id: 'job-1' })),
    }

    await ensureHeartbeatTickRepeatable(queue, {
      intervalSeconds: 60,
      workerId: 'heartbeat-test-1',
    })

    expect(queue.add).toHaveBeenCalledTimes(1)
    const [jobName, payload, opts] = queue.add.mock.calls[0]

    expect(jobName).toBe(TICK_JOB_NAME)
    expect(payload.worker_id).toBe('heartbeat-test-1')
    expect(opts.jobId).toBe(TICK_JOB_KEY)
    expect(opts.repeat.every).toBe(60000)
  })
})
