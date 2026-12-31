import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  runtimeEnvironment: 'demo',
  jobs: new Map<string, Map<string, any>>(),
  added: [] as Array<{ queue: string; data: any }>,
}))
vi.mock('bullmq', () => ({ Queue: class {
  constructor(readonly name: string) {}
  on = vi.fn()
  getJob = async (id: string) => state.jobs.get(this.name)?.get(id)
  add = async (_name: string, data: any, options: { jobId: string }) => {
    const existing = await this.getJob(options.jobId)
    if (existing) return existing
    const job = { id: options.jobId, data, getState: async () => 'waiting' }
    if (!state.jobs.has(this.name)) state.jobs.set(this.name, new Map())
    state.jobs.get(this.name)!.set(job.id, job)
    state.added.push({ queue: this.name, data })
    return job
  }
} }))
vi.mock('../config/redis', () => ({ getBullMQRedisConnection: () => ({}) }))
vi.mock('../config/runtimeEnvironment', () => ({
  getCapturedProductionWorkerCutoverEnabled: () => false,
  getCapturedRuntimeEnvironment: () => state.runtimeEnvironment,
}))
vi.mock('../services/RuntimeInstanceHeartbeatService', () => ({
  getRuntimeBuildMetadata: () => ({ build_commit: 'a'.repeat(40) }),
}))

import { getAiEmployeeRunQueue, getAiEmployeeRunQueues, resolveAiEmployeeRunQueueForJob } from './index'

describe('canonical Demo Chat queue routing', () => {
  beforeEach(() => { state.runtimeEnvironment = 'demo'; state.jobs.clear(); state.added.length = 0 })

  it('routes new Chat jobs to one isolated input, leaving all background sources on the old input', async () => {
    for (const sourceType of ['chat', 'task', 'chore', 'research'] as const) {
      const queue = await resolveAiEmployeeRunQueueForJob(sourceType, `job-${sourceType}`)
      await queue.add('process-run', { source_type: sourceType } as any, { jobId: `job-${sourceType}` })
    }
    expect(state.added.map(value => value.queue)).toEqual([
      'queue.demo.ai_employee.chat', 'queue.demo.ai_employee.run',
      'queue.demo.ai_employee.run', 'queue.demo.ai_employee.run',
    ])
    expect(state.added[0].data).toMatchObject({ runtime_environment: 'demo', ingress_release_sha: 'a'.repeat(40) })
    expect(getAiEmployeeRunQueues().map(queue => queue.name)).toEqual([
      'queue.demo.ai_employee.run', 'queue.demo.ai_employee.chat', 'queue.demo.ai_employee.proactive',
    ])
  })

  it.each(['active', 'waiting', 'delayed', 'completed'])('keeps a pre-split %s job in its original queue without a second enqueue', async status => {
    const oldJob = { id: 'turn-1', data: { source_type: 'chat' }, getState: async () => status }
    state.jobs.set('queue.demo.ai_employee.run', new Map([['turn-1', oldJob]]))
    const queue = await resolveAiEmployeeRunQueueForJob('chat', oldJob.id)
    expect(queue).toBe(getAiEmployeeRunQueue())
    expect(await queue.getJob(oldJob.id)).toBe(oldJob)
    // BullMQ's durable ID tombstone deduplicates the existing invocation in the same input.
    await queue.add('process-run', { source_type: 'chat' } as any, { jobId: oldJob.id })
    expect(state.added).toEqual([])
    expect(state.jobs.has('queue.demo.ai_employee.chat')).toBe(false)
  })

  it('routes a new proactive wake to its own input with the same durable job identity and provenance', async () => {
    const data = { source_type: 'chat', reason: 'proactive_wakeup', queue_job_id: 'ai_employee_chat_turn_wake' }
    const queue = await resolveAiEmployeeRunQueueForJob('chat', data.queue_job_id, 'proactive')
    await queue.add('process-run', data as any, { jobId: data.queue_job_id })
    expect(queue.name).toBe('queue.demo.ai_employee.proactive')
    expect(await queue.getJob(data.queue_job_id)).toMatchObject({ id: data.queue_job_id, data: {
      ...data, runtime_environment: 'demo', ingress_release_sha: 'a'.repeat(40),
    } })
    expect(state.added).toHaveLength(1)
  })

  it.each(['queue.demo.ai_employee.run', 'queue.demo.ai_employee.chat', 'queue.demo.ai_employee.proactive'])(
    'finds an existing wake on %s for rolling recovery and cancellation', async name => {
      const oldJob = { id: 'wake-1', data: { source_type: 'chat', reason: 'proactive_wakeup' } }
      state.jobs.set(name, new Map([[oldJob.id, oldJob]]))
      const queue = await resolveAiEmployeeRunQueueForJob('chat', oldJob.id, 'proactive')
      expect(queue.name).toBe(name)
      const found = await Promise.all(getAiEmployeeRunQueues().map(input => input.getJob(oldJob.id)))
      expect(found.filter(Boolean)).toEqual([oldJob])
    })

  it('leaves App/Dev Chat queue identities unchanged and does not create a second observer', async () => {
    for (const runtimeEnvironment of ['dev', 'production']) {
      state.runtimeEnvironment = runtimeEnvironment
      expect(getAiEmployeeRunQueue('chat')).toBe(getAiEmployeeRunQueue())
      expect(getAiEmployeeRunQueue('chat', 'proactive')).toBe(getAiEmployeeRunQueue())
      expect(getAiEmployeeRunQueues()).toHaveLength(1)
    }
  })
})
