import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  db: null as any,
  queueAdd: vi.fn(),
  allowedTenantIds: [] as string[],
  tenantScopeRequired: false,
  refreshThreadState: vi.fn(async () => undefined),
}))

vi.mock('../config/database', () => ({ getDatabase: () => mocks.db }))
vi.mock('../config/redis', () => ({ getBullMQRedisConnection: () => ({}) }))
vi.mock('../config/env', () => ({
  env: {
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: undefined,
    SARA_COMMUNICATION_REBUILD_TENANT_IDS: mocks.allowedTenantIds,
    get SARA_COMMUNICATION_REBUILD_TENANT_SCOPE_REQUIRED() {
      return mocks.tenantScopeRequired
    },
  },
}))
vi.mock('../queues', () => ({
  getCommunicationRebuildQueue: () => ({ add: mocks.queueAdd }),
  getCommunicationRebuildQueueName: (runtimeEnvironment: string) =>
    runtimeEnvironment === 'demo'
      ? 'queue.demo.communication.rebuild'
      : 'queue.communication.rebuild',
}))
vi.mock('./EmailThreadingService', () => ({
  emailThreadingService: { refreshThreadState: mocks.refreshThreadState },
}))

import { CommunicationRebuildJobService } from './CommunicationRebuildJobService'

describe('CommunicationRebuildJobService follow-up coverage', () => {
  beforeEach(() => {
    mocks.queueAdd.mockReset()
    mocks.refreshThreadState.mockClear()
    mocks.allowedTenantIds.length = 0
    mocks.tenantScopeRequired = false
  })

  it('rejects a tenant outside the configured scope before database access or enqueue', async () => {
    mocks.allowedTenantIds.push('owner-tenant')
    const selectFrom = vi.fn()
    mocks.db = { selectFrom }

    const service = new CommunicationRebuildJobService()
    await expect(
      service.enqueueJob({ tenantId: 'other-tenant', userId: 'user-1', limit: 1 })
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(selectFrom).not.toHaveBeenCalled()
    expect(mocks.queueAdd).not.toHaveBeenCalled()
  })

  it('fails closed when tenant scope is required but the allowlist is empty', async () => {
    mocks.tenantScopeRequired = true
    const selectFrom = vi.fn()
    mocks.db = { selectFrom }

    const service = new CommunicationRebuildJobService()
    await expect(
      service.enqueueJob({ tenantId: 'owner-tenant', userId: 'user-1', limit: 1 })
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(selectFrom).not.toHaveBeenCalled()
    expect(mocks.queueAdd).not.toHaveBeenCalled()
  })

  it('creates a distinct successor for remaining threads while the first page is still running', async () => {
    const source = {
      id: 'source-job',
      tenant_id: 'owner-tenant',
      user_id: 'owner-user',
      status: 'running',
      created_at: new Date('2026-10-02T13:00:00Z'),
      limit_requested: 1,
      processed_threads: 0,
      metadata_json: { offset: 0, auto_queue_remaining: true },
    }
    const inserted: any[] = []
    const updates: Array<Record<string, unknown>> = []

    const query = (table: string, operation: 'select' | 'update' | 'insert') => {
      const predicates: Array<[string, string, unknown]> = []
      let values: Record<string, unknown> = {}
      const builder: any = {
        selectAll: () => builder,
        select: () => builder,
        where: (column: string, operator: string, value: unknown) => {
          predicates.push([column, operator, value])
          return builder
        },
        orderBy: () => builder,
        groupBy: () => builder,
        offset: () => builder,
        limit: () => builder,
        set: (input: Record<string, unknown>) => {
          values = input
          return builder
        },
        values: (input: Record<string, unknown>) => {
          values = input
          return builder
        },
        returningAll: () => builder,
        returning: () => builder,
        executeTakeFirst: async () => {
          if (operation === 'update') {
            updates.push(values)
            Object.assign(source, values)
            return { id: source.id }
          }
          if (table === 'email_message') return { count: '2' }
          if (predicates.some(([column, operator]) => column === 'id' && operator === '=')) {
            return source
          }
          // Model the productive DB: the current running job is visible to active-job dedupe
          // unless the successor query explicitly excludes its ID.
          return predicates.some(
            ([column, operator, value]) =>
              column === 'id' && operator === '!=' && value === source.id
          )
            ? undefined
            : source
        },
        executeTakeFirstOrThrow: async () => {
          const row = { ...values, id: 'successor-job' }
          inserted.push(row)
          return row
        },
        execute: async () => {
          if (table === 'email_message') return [{ thread_id: 'thread-1' }]
          if (table === 'communication_rebuild_job') updates.push(values)
          return undefined
        },
      }
      return builder
    }
    mocks.db = {
      selectFrom: (table: string) => query(table, 'select'),
      updateTable: (table: string) => query(table, 'update'),
      insertInto: (table: string) => query(table, 'insert'),
    }

    const service = new CommunicationRebuildJobService()
    expect(
      await service.enqueueJob({ tenantId: source.tenant_id, userId: source.user_id, limit: 1 })
    ).toBe(source)
    expect(inserted).toHaveLength(0)

    await (service as any).processJobById(source.id, source.tenant_id, {
      log: vi.fn(async () => undefined),
    })

    expect(mocks.refreshThreadState).toHaveBeenCalledOnce()
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      tenant_id: source.tenant_id,
      user_id: source.user_id,
      limit_requested: 1,
      status: 'pending',
    })
    expect(inserted[0].metadata_json).toContain('"offset":1')
    expect(inserted[0].metadata_json).toContain('"trigger":"follow_up"')
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'run-communication-rebuild',
      expect.objectContaining({ communication_rebuild_job_id: 'successor-job', offset: 1 }),
      { jobId: 'successor-job' }
    )
    const completed = updates.find((update) => update.status === 'completed')
    expect(completed).toBeDefined()
    expect(JSON.parse(String(completed!.metadata_json)).next_job_id).toBe('successor-job')
  })
})
