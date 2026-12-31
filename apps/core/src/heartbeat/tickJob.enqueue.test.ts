import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HeartbeatDispatchTask } from './types'
import { enqueueHeartbeatDispatchTask } from './tickJob'

const { add, mailAdd } = vi.hoisted(() => ({ add: vi.fn(), mailAdd: vi.fn() }))
vi.mock('../queues', async (importOriginal) => ({
  ...await importOriginal<typeof import('../queues')>(),
  getHeartbeatDispatchQueue: () => ({ add }),
  getHeartbeatMailDispatchQueue: () => ({ add: mailAdd }),
}))

describe('shared heartbeat dispatcher enqueue', () => {
  beforeEach(() => vi.resetAllMocks())

  it.each<HeartbeatDispatchTask>([
    'connector.fetch', 'email.spam_scan', 'email.gate', 'email.enrich', 'feed.materialize',
    'lagebild.refresh', 'ai_employee.runtime_reentry', 'prepared.advance',
  ])('routes %s to its dedicated dispatch input while preserving its task fence', async (task) => {
    const mail = ['connector.fetch', 'email.spam_scan', 'email.gate', 'email.enrich', 'feed.materialize'].includes(task)
    const selected = mail ? mailAdd : add
    const other = mail ? add : mailAdd
    selected.mockResolvedValueOnce({ id: 'requested' })
    const data = { worker_id: 'worker', tick_number: 12,
      tick_started_at: '2026-10-23T08:00:00.000Z', task }
    expect(await enqueueHeartbeatDispatchTask(data, 'requested')).toMatchObject({ accepted: true })
    expect(selected).toHaveBeenCalledWith(task, data, expect.objectContaining({
      jobId: 'requested', attempts: 1, deduplication: { id: task },
    }))
    expect(other).not.toHaveBeenCalled()
  })

  it('keeps the task fence and acknowledges deduplication without losing real tick provenance', async () => {
    const data = { worker_id: 'worker', tick_number: 12,
      tick_started_at: '2026-10-23T08:00:00.000Z', task: 'prepared.advance' as const,
      trigger: 'executor_capacity_refill' as const }
    add.mockResolvedValueOnce({ id: 'requested' }).mockResolvedValueOnce({ id: 'already-active' })
    expect(await enqueueHeartbeatDispatchTask(data, 'requested')).toMatchObject({ accepted: true })
    expect(add).toHaveBeenCalledWith('prepared.advance', data, expect.objectContaining({
      jobId: 'requested', attempts: 1, deduplication: { id: 'prepared.advance' }, priority: 2,
    }))
    expect(await enqueueHeartbeatDispatchTask(data, 'second-request')).toMatchObject({
      accepted: false, jobId: 'second-request', dispatched: { id: 'already-active' },
    })
  })
})
