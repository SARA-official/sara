/**
 * A started sync run must never vanish silently.
 *
 * A worker that is killed or stalled mid-sync leaves `sync_run` rows with NULL `status` and NULL
 * `finished_at` forever, so a dead integration is indistinguishable from an idle one. Starting a
 * new run closes those abandoned rows - but only when they made no progress inside the timeout,
 * so a slow yet advancing run is never mislabelled.
 *
 * Starting a run only reaches the tenant/account/product about to sync, so accounts that never
 * sync again keep their orphans forever. The platform-wide heartbeat sweep drains the remainder,
 * and both paths must agree on what "abandoned" means - which is why they share one predicate.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const recorded = vi.hoisted(() => ({
  updates: [] as Array<{
    table: string
    set: Record<string, any>
    where: Array<[string, string, any]>
    guardedByProgressCheck: boolean
    subqueries: string[]
  }>,
  inserts: [] as Array<{ table: string; values: Record<string, any> }>,
  selects: [] as Array<{
    table: string
    columns: string[]
    where: Array<[string, string, any]>
    operations: string[]
    guardedByProgressCheck: boolean
    subqueries: string[]
    orderBy: Array<[string, string]>
    limit: number | null
  }>,
}))

const fakes = vi.hoisted(() => {
  /**
   * Records the abandonment predicate the way Kysely evaluates it: the shared expression is a
   * single `where` callback, so the fake calls it and captures the comparisons it builds.
   */
  const makeExpressionBuilder = (entry: {
    where: Array<[string, string, any]>
    guardedByProgressCheck: boolean
    subqueries: string[]
  }) => {
    const subBuilder: any = {
      select: () => subBuilder,
      whereRef: () => subBuilder,
      where: () => subBuilder,
    }

    const eb: any = (column: string, op: string, value: unknown) => {
      entry.where.push([column, op, value])
      return { column, op, value }
    }
    eb.and = (parts: unknown[]) => parts
    eb.not = (value: unknown) => value
    eb.exists = (value: unknown) => value
    eb.selectFrom = (subTable: string) => {
      entry.subqueries.push(subTable)
      return subBuilder
    }
    return eb
  }

  const makeUpdateBuilder = (table: string) => {
    const entry = {
      table,
      set: {} as Record<string, any>,
      where: [] as Array<[string, string, any]>,
      guardedByProgressCheck: false,
      subqueries: [] as string[],
    }

    const expressionBuilder = makeExpressionBuilder(entry)

    const builder: any = {
      set: (values: Record<string, any>) => {
        entry.set = values
        return builder
      },
      where: (...args: any[]) => {
        if (typeof args[0] === 'function') {
          entry.guardedByProgressCheck = true
          args[0](expressionBuilder)
        } else {
          entry.where.push([args[0], args[1], args[2]])
        }
        return builder
      },
      $if: (condition: boolean, callback: (query: any) => any) =>
        condition ? callback(builder) : builder,
      execute: async () => {
        recorded.updates.push(entry)
        return []
      },
      executeTakeFirst: async () => {
        recorded.updates.push(entry)
        if (fakes.syncRunRows) {
          const matching = fakes.syncRunRows.filter(row => entry.where.every(([column, op, value]) => {
            if (op === '=' || op === 'is') return row[column] === value
            if (op === '<') return row[column] < value
            throw new Error(`Unsupported fixture predicate: ${op}`)
          }))
          matching.forEach(row => Object.assign(row, entry.set))
          return { numUpdatedRows: BigInt(matching.length) }
        }
        return { numUpdatedRows: BigInt(fakes.updatedRowsPerTenant) }
      },
    }

    return builder
  }

  const makeSelectBuilder = (table: string) => {
    const entry = {
      table,
      columns: [] as string[],
      where: [] as Array<[string, string, any]>,
      operations: [] as string[],
      guardedByProgressCheck: false,
      subqueries: [] as string[],
      orderBy: [] as Array<[string, string]>,
      limit: null as number | null,
    }

    const expressionBuilder = makeExpressionBuilder(entry)

    const builder: any = {
      select: (columns: string[]) => {
        entry.columns = columns
        return builder
      },
      where: (...args: any[]) => {
        if (typeof args[0] === 'function') {
          entry.guardedByProgressCheck = true
          entry.operations.push('where:predicate')
          args[0](expressionBuilder)
        } else {
          entry.where.push([args[0], args[1], args[2]])
          entry.operations.push(`where:${args[0]}`)
        }
        return builder
      },
      orderBy: (column: string, direction: string) => {
        entry.orderBy.push([column, direction])
        entry.operations.push(`orderBy:${column}`)
        return builder
      },
      limit: (value: number) => {
        entry.limit = value
        entry.operations.push('limit')
        return builder
      },
      execute: async () => {
        recorded.selects.push(entry)
        return fakes.candidateRows
      },
    }

    return builder
  }

  const makeInsertBuilder = (table: string) => {
    const entry = { table, values: {} as Record<string, any> }
    const builder: any = {
      values: (values: Record<string, any>) => {
        entry.values = values
        return builder
      },
      returning: () => builder,
      executeTakeFirstOrThrow: async () => {
        recorded.inserts.push(entry)
        return { id: 'new-run-1' }
      },
    }
    return builder
  }

  const db = {
    updateTable: (table: string) => makeUpdateBuilder(table),
    insertInto: (table: string) => makeInsertBuilder(table),
    selectFrom: (table: string) => makeSelectBuilder(table),
  }

  const fakes = {
    db,
    candidateRows: [] as Array<{ id: string; tenant_id: string; started_at: Date }>,
    updatedRowsPerTenant: 0,
    syncRunRows: null as Array<Record<string, any>> | null,
  }

  return fakes
})

vi.mock('../../config/database', () => ({
  getDatabase: () => fakes.db,
}))

const tenantContexts = vi.hoisted(() => [] as Array<string | null | undefined>)

vi.mock('../../services/DatabaseTenantContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/DatabaseTenantContext')>()
  return {
    ...actual,
    runWithDatabaseTenantContext: (context: { tenantId?: string | null }, fn: () => unknown) => {
      tenantContexts.push(context.tenantId)
      return actual.runWithDatabaseTenantContext(context, fn as any)
    },
  }
})

import { integrationAccountService } from '../../services/IntegrationAccountService'
import {
  ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT,
  ABANDONED_SYNC_RUN_TIMEOUT_MS,
  closeOrphanedHeartbeatSyncRuns,
  sweepAbandonedSyncRuns,
} from '../../services/AbandonedSyncRunSweepService'

describe('account-lock orphaned heartbeat cleanup', () => {
  it('closes older heartbeat runs only, leaving manual and out-of-scope runs untouched', async () => {
    recorded.updates.length = 0
    tenantContexts.length = 0
    const before = new Date('2026-11-16T16:00:00.000Z')
    const open = {
      tenant_id: 'tenant-1', integration_account_id: 'account-1', run_trigger: 'heartbeat',
      started_at: new Date(before.getTime() - 1000), finished_at: null, status: null,
    }
    const heartbeat = { ...open }
    const untouched = [
      { ...open, run_trigger: 'manual' },
      { ...open, integration_account_id: 'account-2' },
      { ...open, tenant_id: 'tenant-2' },
      { ...open, started_at: before },
      { ...open, finished_at: before, status: 'success' },
    ]
    const original = untouched.map(row => ({ ...row }))
    fakes.syncRunRows = [heartbeat, ...untouched]
    try {
      const closed = await closeOrphanedHeartbeatSyncRuns({
        db: fakes.db as any, tenantId: 'tenant-1', accountId: 'account-1', before,
      })

      expect(closed).toBe(1)
      expect(heartbeat).toMatchObject({
        status: 'error', finished_at: expect.any(Date),
        error: {
          code: 'SYNC_RUN_ABANDONED', reason: 'worker_stopped',
          message: 'Sync run ended without a result because its worker stopped; closed when the next fetch of this account took the account lock.',
        },
      })
      expect(untouched).toEqual(original)
      expect(tenantContexts).toEqual(['tenant-1'])
    } finally {
      fakes.syncRunRows = null
    }
  })
})

describe('startSyncRun abandoned run cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    recorded.updates.length = 0
    recorded.inserts.length = 0
    recorded.selects.length = 0
    tenantContexts.length = 0
    fakes.candidateRows = []
    fakes.updatedRowsPerTenant = 0
  })

  it('closes stale open runs of the same account and product before starting a new one', async () => {
    const runId = await integrationAccountService.startSyncRun(
      'tenant-1',
      'user-1',
      'account-1',
      'calendar',
      'delta',
      { runTrigger: 'heartbeat' }
    )

    expect(runId).toBe('new-run-1')
    expect(recorded.updates).toHaveLength(1)

    const cleanup = recorded.updates[0]
    expect(cleanup.table).toBe('sync_run')
    expect(cleanup.set.status).toBe('error')
    expect(cleanup.set.finished_at).toBeInstanceOf(Date)
    expect(cleanup.set.error).toEqual(
      expect.objectContaining({ code: 'SYNC_RUN_ABANDONED', message: expect.any(String) })
    )

    expect(cleanup.where).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', 'tenant-1'],
        ['integration_account_id', '=', 'account-1'],
        ['product', '=', 'calendar'],
        ['finished_at', 'is', null],
      ])
    )
    const startedAtFilter = cleanup.where.find(([column]) => column === 'started_at')
    expect(startedAtFilter?.[1]).toBe('<')
    expect(startedAtFilter?.[2]).toBeInstanceOf(Date)
    expect((startedAtFilter?.[2] as Date).getTime()).toBeLessThan(Date.now())

    // Runs that logged sync items inside the window are still progressing and must be left alone.
    expect(cleanup.guardedByProgressCheck).toBe(true)
    expect(cleanup.subqueries).toContain('sync_item')

    expect(recorded.inserts).toHaveLength(1)
    expect(recorded.inserts[0].table).toBe('sync_run')
    expect(recorded.inserts[0].values).toEqual(
      expect.objectContaining({
        integration_account_id: 'account-1',
        product: 'calendar',
        run_trigger: 'heartbeat',
        status: null,
        finished_at: null,
      })
    )
  })

  it('still starts the new run when the cleanup query fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const updateTable = vi.spyOn(fakes.db, 'updateTable').mockImplementation(() => {
      throw new Error('cleanup unavailable')
    })

    try {
      const runId = await integrationAccountService.startSyncRun(
        'tenant-1',
        'user-1',
        'account-1',
        'mail',
        'delta'
      )
      expect(runId).toBe('new-run-1')
      expect(recorded.inserts).toHaveLength(1)
      expect(warn).toHaveBeenCalled()
    } finally {
      updateTable.mockRestore()
      warn.mockRestore()
    }
  })
})

describe('platform-wide abandoned sync run sweep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    recorded.updates.length = 0
    recorded.inserts.length = 0
    recorded.selects.length = 0
    tenantContexts.length = 0
    fakes.candidateRows = []
    fakes.updatedRowsPerTenant = 0
  })

  it('discovers abandoned runs across tenants, oldest first, bounded by the batch limit', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')

    await sweepAbandonedSyncRuns({ now })

    expect(recorded.selects).toHaveLength(1)
    const discovery = recorded.selects[0]
    expect(discovery.table).toBe('sync_run')
    expect(discovery.columns).toEqual(['id', 'tenant_id', 'started_at'])

    // Cross-tenant on purpose: an orphan is only visible when no tenant filter is applied.
    expect(discovery.where.some(([column]) => column === 'tenant_id')).toBe(false)

    // Oldest-first so a large backlog drains deterministically instead of starving old rows.
    expect(discovery.orderBy).toEqual([['started_at', 'asc']])
    expect(discovery.limit).toBe(ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT)
  })

  it('applies the Demo tenant scope before the discovery limit', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')
    const sourceCutoff = new Date('2026-08-13T09:00:00.000Z')
    fakes.candidateRows = [
      {
        id: 'run-owner',
        tenant_id: 'tenant-owner',
        started_at: new Date('2026-08-13T10:00:00.000Z'),
      },
    ]

    const result = await sweepAbandonedSyncRuns({
      now,
      limit: 1,
      tenantIds: ['tenant-owner'],
      sourceCutoff,
    })

    expect(recorded.selects[0]?.where).toContainEqual(['tenant_id', 'in', ['tenant-owner']])
    expect(recorded.selects[0]?.where).toContainEqual(['started_at', '>=', sourceCutoff])
    expect(recorded.selects[0]?.limit).toBe(1)
    expect(recorded.selects[0]?.operations.indexOf('where:tenant_id')).toBeLessThan(
      recorded.selects[0]?.operations.indexOf('limit') ?? -1
    )
    expect(recorded.selects[0]?.operations.indexOf('where:started_at')).toBeLessThan(
      recorded.selects[0]?.operations.indexOf('limit') ?? -1
    )
    expect(tenantContexts).toEqual(['tenant-owner'])
    expect(recorded.updates[0]?.where).toContainEqual(['started_at', '>=', sourceCutoff])
    expect(result.tenantsAffected).toBe(1)
  })

  it('does not query or sweep when an explicitly denied Demo scope is empty', async () => {
    const result = await sweepAbandonedSyncRuns({
      now: new Date('2026-08-13T12:00:00.000Z'),
      tenantIds: [],
    })

    expect(recorded.selects).toHaveLength(0)
    expect(recorded.updates).toHaveLength(0)
    expect(tenantContexts).toHaveLength(0)
    expect(result).toMatchObject({ scanned: 0, closed: 0, tenantsAffected: 0, errors: 0 })
  })

  it('applies the same abandonment predicate the opportunistic cleanup applies', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')
    const expectedCutoff = new Date(now.getTime() - ABANDONED_SYNC_RUN_TIMEOUT_MS)

    await sweepAbandonedSyncRuns({ now })

    const discovery = recorded.selects[0]
    expect(discovery.guardedByProgressCheck).toBe(true)
    expect(discovery.subqueries).toContain('sync_item')

    // Young runs are spared: the cutoff is the start of the timeout window, not "now".
    expect(discovery.where).toEqual(
      expect.arrayContaining([
        ['finished_at', 'is', null],
        ['started_at', '<', expectedCutoff],
      ])
    )
  })

  it('spares young runs by never widening the cutoff beyond the timeout', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')

    await sweepAbandonedSyncRuns({ now })

    const startedAtFilter = recorded.selects[0].where.find(([column]) => column === 'started_at')
    const cutoff = startedAtFilter?.[2] as Date
    // A run started one millisecond after the cutoff is still young and must not be selected.
    expect(now.getTime() - cutoff.getTime()).toBe(ABANDONED_SYNC_RUN_TIMEOUT_MS)
  })

  it('closes discovered runs per tenant under that tenant context and re-checks the predicate', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')
    fakes.candidateRows = [
      { id: 'run-a', tenant_id: 'tenant-1', started_at: new Date('2026-08-13T10:00:00.000Z') },
      { id: 'run-b', tenant_id: 'tenant-2', started_at: new Date('2026-08-13T10:30:00.000Z') },
      { id: 'run-c', tenant_id: 'tenant-1', started_at: new Date('2026-08-13T11:00:00.000Z') },
    ]
    fakes.updatedRowsPerTenant = 1

    const result = await sweepAbandonedSyncRuns({ now })

    // One update per tenant, not one per row.
    expect(recorded.updates).toHaveLength(2)
    expect(tenantContexts).toEqual(['tenant-1', 'tenant-2'])

    const firstTenantUpdate = recorded.updates[0]
    expect(firstTenantUpdate.table).toBe('sync_run')
    expect(firstTenantUpdate.set.status).toBe('error')
    expect(firstTenantUpdate.set.finished_at).toBe(now)
    expect(firstTenantUpdate.set.error).toEqual(
      expect.objectContaining({ code: 'SYNC_RUN_ABANDONED', message: expect.any(String) })
    )
    expect(firstTenantUpdate.where).toEqual(
      expect.arrayContaining([
        ['tenant_id', '=', 'tenant-1'],
        ['id', 'in', ['run-a', 'run-c']],
      ])
    )

    // A run that started logging items between discovery and close must survive.
    expect(firstTenantUpdate.guardedByProgressCheck).toBe(true)
    expect(firstTenantUpdate.subqueries).toContain('sync_item')

    expect(result).toMatchObject({
      scanned: 3,
      closed: 2,
      tenantsAffected: 2,
      batchLimitReached: false,
      oldestAgeMinutes: 120,
      errors: 0,
    })
  })

  it('honours a caller-supplied batch limit and reports the remaining backlog', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')
    fakes.candidateRows = [
      { id: 'run-a', tenant_id: 'tenant-1', started_at: new Date('2026-08-13T09:00:00.000Z') },
      { id: 'run-b', tenant_id: 'tenant-1', started_at: new Date('2026-08-13T09:30:00.000Z') },
    ]
    fakes.updatedRowsPerTenant = 2

    const result = await sweepAbandonedSyncRuns({ now, limit: 2 })

    expect(recorded.selects[0].limit).toBe(2)
    expect(result.scanned).toBe(2)
    expect(result.closed).toBe(2)
    expect(result.batchLimitReached).toBe(true)
  })

  it('stays a silent no-op when nothing is abandoned', async () => {
    const result = await sweepAbandonedSyncRuns({ now: new Date('2026-08-13T12:00:00.000Z') })

    expect(recorded.updates).toHaveLength(0)
    expect(tenantContexts).toHaveLength(0)
    expect(result).toEqual({
      scanned: 0,
      closed: 0,
      tenantsAffected: 0,
      batchLimitReached: false,
      oldestAgeMinutes: null,
      errors: 0,
    })
  })

  it('keeps draining other tenants when one tenant batch fails', async () => {
    const now = new Date('2026-08-13T12:00:00.000Z')
    fakes.candidateRows = [
      { id: 'run-a', tenant_id: 'tenant-1', started_at: new Date('2026-08-13T10:00:00.000Z') },
      { id: 'run-b', tenant_id: 'tenant-2', started_at: new Date('2026-08-13T10:30:00.000Z') },
    ]
    fakes.updatedRowsPerTenant = 1

    const original = fakes.db.updateTable
    const updateTable = vi.spyOn(fakes.db, 'updateTable').mockImplementationOnce(() => {
      throw new Error('tenant-1 update unavailable')
    })

    try {
      const result = await sweepAbandonedSyncRuns({ now })

      expect(result.errors).toBe(1)
      expect(result.closed).toBe(1)
      expect(recorded.updates).toHaveLength(1)
    } finally {
      updateTable.mockRestore()
      fakes.db.updateTable = original
    }
  })
})
