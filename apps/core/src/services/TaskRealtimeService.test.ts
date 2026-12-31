import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({ clients: [] as any[], notify: vi.fn() }))
vi.mock('pg', () => ({ Client: class extends EventEmitter {
  connect = vi.fn().mockResolvedValue(undefined)
  query = vi.fn().mockResolvedValue(undefined)
  end = vi.fn().mockResolvedValue(undefined)
  constructor(public config: { connectionString: string }) { super(); fake.clients.push(this) }
} }))
vi.mock('kysely', () => ({ sql: (_strings: TemplateStringsArray, ...parameters: unknown[]) => ({
  execute: () => fake.notify(...parameters),
}) }))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../config/env-loader', () => ({ loadEnv: () => ({ DATABASE_URL: 'postgres://unit:unit@127.0.0.1:1/unit' }) }))

import { getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'
import { publishTaskRealtimeEvent, taskRealtimeBus } from './TaskRealtimeService'
const event = { tenantId: 'tenant-one', taskId: 'task-one', kind: 'task.updated', source: 'worker', createdAt: '2026-11-16T19:00:00.000Z' }
const notify = (payload: unknown) => fake.clients.at(-1).emit('notification', {
  channel: 'sara_task_realtime', payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
})
const releases: Array<() => void> = []
beforeEach(() => { fake.clients.length = 0; fake.notify.mockReset().mockResolvedValue(undefined) })
afterEach(() => { releases.splice(0).forEach(release => release()); vi.useRealTimers() })

describe('TaskRealtimeService PostgreSQL bridge', () => {
  it('shares one listener, delivers local events once and ignores their PostgreSQL echo', async () => {
    const owner = vi.fn(), other = vi.fn()
    const releaseOwner = taskRealtimeBus.subscribe(event.tenantId, owner)
    const releaseOther = taskRealtimeBus.subscribe('tenant-two', other)
    releases.push(releaseOwner, releaseOther)
    await vi.waitFor(() => expect(fake.clients[0].query).toHaveBeenCalledWith('LISTEN sara_task_realtime'))
    expect(fake.clients).toHaveLength(1)
    expect(new URL(fake.clients[0].config.connectionString).searchParams.get('application_name'))
      .toBe(`${getCapturedRootManagedRuntimeIdentity().processName?.trim() || 'sara-core-unmanaged'}:task-realtime`)
    publishTaskRealtimeEvent(event)
    expect(owner).toHaveBeenCalledOnce(); expect(other).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(fake.notify).toHaveBeenCalledOnce())
    const [channel, wire] = fake.notify.mock.calls[0]
    expect(channel).toBe('sara_task_realtime')
    const envelope = JSON.parse(wire)
    expect(envelope).toMatchObject({ processId: expect.any(String), event: { taskId: event.taskId, source: 'worker' } })
    notify(envelope)
    expect(owner).toHaveBeenCalledOnce()
    releaseOwner(); releaseOwner()
    expect(fake.clients[0].end).not.toHaveBeenCalled()
    releaseOther()
    expect(fake.clients[0].end).toHaveBeenCalledOnce()
  })

  it('routes a foreign worker event through the existing tenant bus without republishing', async () => {
    const owner = vi.fn(), other = vi.fn()
    releases.push(taskRealtimeBus.subscribe(event.tenantId, owner), taskRealtimeBus.subscribe('tenant-two', other))
    await vi.waitFor(() => expect(fake.clients[0].query).toHaveBeenCalledOnce())
    for (const bad of ['{', null, { processId: 'worker', event: {} }, { event },
      { processId: 'worker', event: { ...event, createdAt: 'invalid' } }]) notify(bad)
    expect(owner).not.toHaveBeenCalled(); expect(other).not.toHaveBeenCalled()
    notify({ processId: 'another-process', event })
    expect(owner).toHaveBeenCalledTimes(1)
    expect(owner).toHaveBeenCalledWith(event)
    expect(other).not.toHaveBeenCalled(); expect(fake.notify).not.toHaveBeenCalled()
  })

  it('reopens a lost PostgreSQL listener only while subscriptions remain active', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const release = taskRealtimeBus.subscribe(event.tenantId, vi.fn()); releases.push(release)
    await vi.advanceTimersByTimeAsync(0)
    fake.clients[0].emit('error', new Error('connection closed'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(fake.clients).toHaveLength(2)
    expect(fake.clients[1].query).toHaveBeenCalledWith('LISTEN sara_task_realtime')
    release()
    await vi.advanceTimersByTimeAsync(2000)
    expect(fake.clients).toHaveLength(2)
    log.mockRestore()
  })
})
