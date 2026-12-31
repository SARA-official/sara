import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  db: null as any,
  audit: vi.fn(async () => undefined),
  refreshThreadState: vi.fn(async () => undefined),
  queueAdd: vi.fn(),
}))

vi.mock('../config/database', () => ({ getDatabase: () => mocks.db }))
vi.mock('../config/redis', () => ({ getBullMQRedisConnection: () => ({}) }))
vi.mock('../config/env', () => ({
  env: {
    SARA_COMMUNICATION_REBUILD_TENANT_IDS: [],
    SARA_COMMUNICATION_REBUILD_TENANT_SCOPE_REQUIRED: false,
    SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: undefined,
  },
}))
vi.mock('../queues', () => ({
  getCommunicationRebuildQueue: () => ({ add: mocks.queueAdd }),
  getCommunicationRebuildQueueName: () => 'queue.communication.rebuild',
}))
vi.mock('./EmailThreadingService', () => ({
  emailThreadingService: { refreshThreadState: mocks.refreshThreadState },
}))
vi.mock('./logging/AuditLogService', () => ({
  auditLogService: { logMutation: mocks.audit },
}))

import { CommunicationRebuildJobService } from './CommunicationRebuildJobService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const jobId = '33333333-3333-4333-8333-333333333333'
const actor = {
  traceId: 'trace-1',
  actorType: 'user' as const,
  actorId: userId,
  source: 'api.communication.rebuild.cancel',
}

function fakeDatabase(initialStatus: 'pending' | 'running' | 'cancelled') {
  const row: Record<string, any> = {
    id: jobId,
    tenant_id: tenantId,
    user_id: userId,
    status: initialStatus,
    created_at: new Date('2026-10-03T00:00:00Z'),
    started_at: null,
    finished_at: null,
    current_stage: 'queued',
    current_thread_id: null,
    metadata_json: '{}',
  }
  const updates: Array<Record<string, unknown>> = []

  const query = (kind: 'select' | 'update') => {
    const predicates: Array<[string, string, unknown]> = []
    let values: Record<string, unknown> = {}
    const builder: any = {
      selectAll: () => builder,
      select: () => builder,
      forUpdate: () => builder,
      returningAll: () => builder,
      where: (column: string, op: string, value: unknown) => {
        predicates.push([column, op, value])
        return builder
      },
      set: (input: Record<string, unknown>) => {
        values = input
        return builder
      },
      executeTakeFirst: async () => {
        if (kind !== 'select') throw new Error('unexpected update result')
        const visible = predicates.every(([column, op, value]) =>
          op === '=' ? row[column] === value : true
        )
        return visible ? { ...row } : undefined
      },
      executeTakeFirstOrThrow: async () => {
        if (kind !== 'update') throw new Error('unexpected select result')
        updates.push(values)
        Object.assign(row, values)
        return { ...row }
      },
    }
    return builder
  }
  const trx = {
    selectFrom: () => query('select'),
    updateTable: () => query('update'),
  }
  mocks.db = {
    selectFrom: trx.selectFrom,
    updateTable: trx.updateTable,
    transaction: () => ({
      execute: async (fn: (executor: typeof trx) => Promise<unknown>) => fn(trx),
    }),
  }
  return { row, updates }
}

describe('CommunicationRebuildJobService.cancelJob', () => {
  beforeEach(() => {
    mocks.audit.mockClear()
    mocks.refreshThreadState.mockClear()
    mocks.queueAdd.mockClear()
  })

  it('cancels an owned queued job once with an audit revision', async () => {
    const { row, updates } = fakeDatabase('pending')
    const service = new CommunicationRebuildJobService()

    const first = await service.cancelJob({
      tenantId,
      userId,
      jobId,
      canManageTenantJobs: false,
      actor,
    })
    expect(first.outcome).toBe('cancelled')
    expect(row.status).toBe('cancelled')
    expect(row.current_stage).toBe('cancelled')
    expect(JSON.stringify(row.metadata_json)).toContain('owner_requested_stop')
    expect(JSON.stringify(row.metadata_json)).toContain(userId)
    expect(updates).toHaveLength(1)
    expect(mocks.audit).toHaveBeenCalledOnce()
    expect(mocks.audit.mock.calls[0]?.[2]).toMatchObject({
      entityType: 'communication_rebuild_job',
      entityId: jobId,
      action: 'update',
    })

    const second = await service.cancelJob({
      tenantId,
      userId,
      jobId,
      canManageTenantJobs: false,
      actor,
    })
    expect(second.outcome).toBe('already_cancelled')
    expect(updates).toHaveLength(1)
    expect(mocks.audit).toHaveBeenCalledOnce()
  })

  it('does not expose or cancel another tenant or user job', async () => {
    const { row, updates } = fakeDatabase('running')
    const service = new CommunicationRebuildJobService()

    expect(
      (
        await service.cancelJob({
          tenantId: 'foreign-tenant',
          userId,
          jobId,
          canManageTenantJobs: true,
          actor,
        })
      ).outcome
    ).toBe('not_found')
    expect(
      (
        await service.cancelJob({
          tenantId,
          userId: 'foreign-user',
          jobId,
          canManageTenantJobs: false,
          actor,
        })
      ).outcome
    ).toBe('not_found')
    expect(row.status).toBe('running')
    expect(updates).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('lets a tenant admin stop another member job in the same tenant with target and reason audited', async () => {
    const { row } = fakeDatabase('running')
    const service = new CommunicationRebuildJobService()
    const adminUserId = '55555555-5555-4555-8555-555555555555'

    const result = await service.cancelJob({
      tenantId,
      userId: adminUserId,
      jobId,
      canManageTenantJobs: true,
      actor: { ...actor, actorId: adminUserId },
    })

    expect(result.outcome).toBe('cancelled')
    expect(row.status).toBe('cancelled')
    expect(JSON.stringify(row.metadata_json)).toContain('tenant_admin_requested_stop')
    expect(JSON.stringify(row.metadata_json)).toContain(adminUserId)
    expect(JSON.stringify(row.metadata_json)).toContain(userId)
    expect(mocks.audit).toHaveBeenCalledOnce()
  })

  it('skips a queued BullMQ entry once its source job was cancelled', async () => {
    const { updates } = fakeDatabase('cancelled')
    const service = new CommunicationRebuildJobService()

    await (service as any).processJobById(jobId, tenantId, {
      log: vi.fn(async () => undefined),
    })

    expect(updates).toHaveLength(0)
    expect(mocks.refreshThreadState).not.toHaveBeenCalled()
  })

  it('aborts after the current thread refresh when cancellation wins the next checkpoint', async () => {
    const row: Record<string, any> = {
      id: jobId,
      tenant_id: tenantId,
      user_id: userId,
      status: 'running',
      created_at: new Date('2026-10-03T00:00:00Z'),
      started_at: new Date('2026-10-03T00:00:01Z'),
      limit_requested: 1,
      processed_threads: 0,
      metadata_json: '{}',
    }
    const updates: Array<Record<string, unknown>> = []
    const query = (table: string, operation: 'select' | 'update') => {
      let values: Record<string, unknown> = {}
      const predicates: Array<[string, string, unknown]> = []
      const builder: any = {
        selectAll: () => builder,
        select: () => builder,
        groupBy: () => builder,
        orderBy: () => builder,
        offset: () => builder,
        limit: () => builder,
        returning: () => builder,
        where: (column: string, op: string, value: unknown) => {
          predicates.push([column, op, value])
          return builder
        },
        set: (input: Record<string, unknown>) => {
          values = input
          return builder
        },
        executeTakeFirst: async () => {
          if (operation === 'select') {
            return table === 'email_message' ? { count: '1' } : { ...row }
          }
          const active = predicates.every(([column, op, value]) => {
            if (column !== 'status') return true
            return op === '=' ? row.status === value : (value as string[]).includes(row.status)
          })
          if (!active) return undefined
          updates.push(values)
          Object.assign(row, values)
          return { id: row.id }
        },
        execute: async () => {
          if (table === 'email_message') return [{ thread_id: 'thread-1' }]
          throw new Error('unexpected terminal write')
        },
      }
      return builder
    }
    mocks.db = {
      selectFrom: (table: string) => query(table, 'select'),
      updateTable: (table: string) => query(table, 'update'),
    }
    mocks.refreshThreadState.mockImplementationOnce(async () => {
      row.status = 'cancelled'
    })

    const service = new CommunicationRebuildJobService()
    await (service as any).processJobById(jobId, tenantId, {
      log: vi.fn(async () => undefined),
    })

    expect(mocks.refreshThreadState).toHaveBeenCalledOnce()
    expect(row.status).toBe('cancelled')
    expect(updates.some((update) => update.status === 'completed')).toBe(false)
    expect(mocks.queueAdd).not.toHaveBeenCalled()
  })
})
