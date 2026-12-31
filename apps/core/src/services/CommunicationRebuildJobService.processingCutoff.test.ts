import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  cutoff: '2026-09-29T08:20:00Z',
  processor: null as null | ((job: any) => Promise<unknown>),
  queueName: null as null | string,
  sourceJob: null as null | { created_at: Date },
  updateTable: vi.fn(),
  selectFrom: vi.fn(),
  allowedTenantIds: [] as string[],
  tenantScopeRequired: false,
}))

vi.mock('bullmq', () => ({
  Worker: class {
    constructor(queueName: string, processor: (job: any) => Promise<unknown>) {
      mocks.queueName = queueName
      mocks.processor = processor
    }

    on() {
      return this
    }

    close() {
      return Promise.resolve()
    }
  },
}))
vi.mock('../config/database', () => ({
  getDatabase: () => ({
    selectFrom: mocks.selectFrom,
    updateTable: mocks.updateTable,
  }),
}))
vi.mock('../config/redis', () => ({ getBullMQRedisConnection: () => ({}) }))
vi.mock('../config/runtimeEnvironment', () => ({ getCapturedRuntimeEnvironment: () => 'demo' }))
vi.mock('../config/env', () => ({
  env: {
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: mocks.cutoff,
    SARA_COMMUNICATION_REBUILD_TENANT_IDS: mocks.allowedTenantIds,
    get SARA_COMMUNICATION_REBUILD_TENANT_SCOPE_REQUIRED() {
      return mocks.tenantScopeRequired
    },
  },
}))
vi.mock('../queues', () => ({
  getCommunicationRebuildQueue: vi.fn(),
  getCommunicationRebuildQueueName: (runtimeEnvironment: string) =>
    runtimeEnvironment === 'demo'
      ? 'queue.demo.communication.rebuild'
      : 'queue.communication.rebuild',
}))
vi.mock('./EmailThreadingService', () => ({ emailThreadingService: {} }))
vi.mock('./DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, operation: () => Promise<unknown>) =>
    operation(),
}))

import { CommunicationRebuildJobService } from './CommunicationRebuildJobService'

const cutoffMs = Date.parse(mocks.cutoff)

describe('CommunicationRebuildJobService processing cutoff', () => {
  beforeEach(() => {
    mocks.processor = null
    mocks.queueName = null
    mocks.sourceJob = { created_at: new Date(cutoffMs - 1) }
    mocks.updateTable.mockClear()
    mocks.selectFrom.mockReset().mockReturnValue({
      selectAll: () => {
        const query: any = {
          where: () => query,
          executeTakeFirst: async () => mocks.sourceJob,
        }
        return query
      },
    })
    mocks.allowedTenantIds.length = 0
    mocks.tenantScopeRequired = false
  })

  it('does not run a pre-cutoff source row newly enqueued after the cutoff', async () => {
    const service = new CommunicationRebuildJobService()
    await service.start()
    expect(mocks.queueName).toBe('queue.demo.communication.rebuild')
    const log = vi.fn(async () => undefined)

    await mocks.processor?.({
      timestamp: cutoffMs + 1,
      data: {
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        communication_rebuild_job_id: 'rebuild-1',
      },
      log,
    })

    expect(mocks.updateTable).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('skipped communication rebuild source')
    )
  })

  it('skips a queued job whose immutable BullMQ timestamp is at the cutoff', async () => {
    const service = new CommunicationRebuildJobService()
    await service.start()
    const log = vi.fn(async () => undefined)

    await mocks.processor?.({
      timestamp: cutoffMs,
      data: {
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        communication_rebuild_job_id: 'rebuild-1',
      },
      log,
    })

    expect(mocks.updateTable).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('skipped queue job'))
  })

  it('rejects a queued non-owner tenant before database access', async () => {
    mocks.allowedTenantIds.push('owner-tenant')
    const service = new CommunicationRebuildJobService()
    await service.start()

    await expect(
      mocks.processor?.({
        timestamp: cutoffMs + 1,
        data: {
          tenant_id: 'other-tenant',
          user_id: 'user-1',
          communication_rebuild_job_id: 'rebuild-1',
        },
        log: vi.fn(async () => undefined),
      })
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(mocks.selectFrom).not.toHaveBeenCalled()
    expect(mocks.updateTable).not.toHaveBeenCalled()
  })

  it('rejects queued work when required tenant scope has an empty allowlist', async () => {
    mocks.tenantScopeRequired = true
    const service = new CommunicationRebuildJobService()
    await service.start()

    await expect(
      mocks.processor?.({
        timestamp: cutoffMs + 1,
        data: {
          tenant_id: 'owner-tenant',
          user_id: 'user-1',
          communication_rebuild_job_id: 'rebuild-1',
        },
        log: vi.fn(async () => undefined),
      })
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(mocks.selectFrom).not.toHaveBeenCalled()
    expect(mocks.updateTable).not.toHaveBeenCalled()
  })
})
