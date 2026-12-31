import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

import type { Database } from '../config/database'
import { env } from '../config/env'
import { getRuntimeInteractiveQueueName } from '../queues/runtimeQueueNames'
import {
  listWorkPlannerRecoveryTenants,
  scanWorkPlannerOutboxTenants,
  WorkPlannerQueueOutboxService,
} from './WorkPlannerQueueOutboxService'

function memoryDatabase() {
  const rows: any[] = []
  const runRows: Array<
    Record<string, any> & { ingress_environment: string | null; ingress_release_sha: string | null }
  > = ['run-1', 'run-poison', 'run-ready'].map((id) => ({
    id,
    tenant_id: 'tenant-1',
    requested_by: 'user-1',
    ingress_environment: 'dev',
    ingress_release_sha: 'a'.repeat(40),
    status: 'queued',
    started_at: null,
    lease_owner: null,
    lease_until: null,
    lease_generation: 0,
    cancel_requested_at: null,
  }))
  let nextId = 40
  let activationStatements = 0
  const fieldValue = (row: any, column: string) => row?.[column.split('.').at(-1) ?? column]
  const matches = (row: any, clauses: any[][], run?: any) =>
    clauses.every(([column, operator, value]) => {
      const source = column.startsWith('planner.') ? run : row
      const actual = fieldValue(source, column)
      if (operator === '=') return actual === value
      if (operator === 'is') return actual === value
      if (operator === 'is not distinct from') {
        const otherColumn = (value as { ref?: string } | undefined)?.ref
        const otherSource = otherColumn?.startsWith('planner.') ? run : row
        return actual === fieldValue(otherSource, otherColumn ?? '')
      }
      if (operator === '>') {
        const left = actual instanceof Date ? actual.getTime() : Number.NaN
        const right = value instanceof Date ? value.getTime() : Number.NaN
        return Number.isFinite(left) && Number.isFinite(right) && left > right
      }
      return true
    })
  const db: any = {
    rows,
    runRows,
    activationStatementCount: () => activationStatements,
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: () => ({ sql: '', parameters: [] }),
      executeQuery: async () => {
        // The only raw-SQL statement recoverPending issues is the heavy activation UPDATE.
        activationStatements += 1
        return { rows: [] }
      },
    }),
    insertInto: () => {
      let value: any
      const builder: any = {
        values: (input: any) => {
          value = input
          return builder
        },
        onConflict: (configure: any) => {
          configure({ columns: () => ({ doNothing: () => undefined }) })
          return builder
        },
        returningAll: () => builder,
        executeTakeFirst: async () => {
          const existing = rows.find(
            (row) =>
              row.tenant_id === value.tenant_id &&
              row.run_id === value.run_id &&
              row.intent_key === value.intent_key
          )
          if (existing) return undefined
          const row = {
            ...value,
            id: String(++nextId),
            created_at: new Date(),
            delivered_at: null,
          }
          rows.push(row)
          return { ...row }
        },
      }
      return builder
    },
    selectFrom: (table: string) => {
      const selectedRows = table === 'workplanner_run' ? runRows : rows
      const clauses: any[][] = []
      const orderings: Array<[string, 'asc' | 'desc']> = []
      let joinTable: string | null = null
      const joinClauses: any[][] = []
      let limit = 128
      const builder: any = {
        selectAll: () => builder,
        select: () => builder,
        innerJoin: (joinedTable: string, configure: (join: any) => unknown) => {
          joinTable = joinedTable
          const joinBuilder: any = {
            onRef: (left: string, operator: string, right: string) => {
              joinClauses.push([left, operator, right])
              return joinBuilder
            },
          }
          configure(joinBuilder)
          return builder
        },
        where: (...clause: any[]) => {
          clauses.push(clause)
          return builder
        },
        whereRef: (left: string, operator: string, right: string) => {
          clauses.push([left, operator, { ref: right }])
          return builder
        },
        orderBy: (column: string, direction: 'asc' | 'desc' = 'asc') => {
          orderings.push([column, direction])
          return builder
        },
        limit: (value: number) => {
          limit = value
          return builder
        },
        executeTakeFirstOrThrow: async () => {
          const row = selectedRows.find((candidate) => matches(candidate, clauses))
          if (!row) throw new Error('missing')
          return { ...row }
        },
        executeTakeFirst: async () => {
          const row = selectedRows.find((candidate) => matches(candidate, clauses))
          return row ? { ...row } : undefined
        },
        execute: async () =>
          selectedRows
            .filter((candidate) => {
              if (!joinTable) return matches(candidate, clauses)
              if (joinTable !== 'workplanner_run as planner') return false
              const joinedRun = runRows.find((run) =>
                joinClauses.every(([left, operator, right]) => {
                  if (operator !== '=') return false
                  const leftSource = left.startsWith('planner.') ? run : candidate
                  const rightSource = right.startsWith('planner.') ? run : candidate
                  return fieldValue(leftSource, left) === fieldValue(rightSource, right)
                })
              )
              return Boolean(joinedRun) && matches(candidate, clauses, joinedRun)
            })
            .sort((left, right) => {
              for (const [column, direction] of orderings) {
                const leftValue = fieldValue(left, column)
                const rightValue = fieldValue(right, column)
                if (leftValue === rightValue) continue
                const comparison = leftValue < rightValue ? -1 : 1
                return direction === 'asc' ? comparison : -comparison
              }
              return 0
            })
            .slice(0, limit)
            .map((row) => ({ ...row })),
      }
      return builder
    },
    updateTable: () => {
      const clauses: any[][] = []
      let patch: any = {}
      const builder: any = {
        set: (value: any) => {
          patch = value
          return builder
        },
        where: (...clause: any[]) => {
          clauses.push(clause)
          return builder
        },
        execute: async () => {
          for (const row of rows.filter((candidate) => matches(candidate, clauses))) {
            row.status = patch.status ?? row.status
            row.last_error_code =
              patch.last_error_code === null
                ? null
                : typeof patch.last_error_code === 'string'
                  ? patch.last_error_code
                  : row.last_error_code
            if (patch.delivery_attempts !== undefined) row.delivery_attempts += 1
            row.delivered_at = patch.delivered_at ?? row.delivered_at
            row.updated_at = patch.updated_at ?? row.updated_at
          }
          return []
        },
        returning: () => builder,
        executeTakeFirst: async () => {
          const row = rows.find((candidate) => matches(candidate, clauses))
          if (!row) return undefined
          row.status = patch.status ?? row.status
          return { id: row.id }
        },
      }
      return builder
    },
  }
  return db
}

describe('listWorkPlannerRecoveryTenants staged recovery query', () => {
  it('materializes the computed chat-turn key as a column before joining chat_turn', async () => {
    const previousCutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'
    try {
      const queries: CompiledQuery[] = []
      const driver = new DummyDriver()
      driver.acquireConnection = async () =>
        ({
          executeQuery: async (query: CompiledQuery) => {
            queries.push(query)
            return { rows: [] }
          },
          streamQuery: async function* () {
            yield { rows: [] }
          },
        }) as never
      const db = new Kysely<Database>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (db) => new PostgresIntrospector(db),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      })
      const visits: string[] = []
      await expect(
        listWorkPlannerRecoveryTenants({
          db,
          queue: {
            name: getRuntimeInteractiveQueueName('production', 'workplanner_coordinator'),
            add: vi.fn(),
          } as never,
          visit: async (tenantId) => {
            visits.push(tenantId)
          },
          recoveryScope: 'production_or_legacy',
          capabilityId: 'workspace.evidence-research',
          adapterKey: 'sara.workplanner.evidence-research',
        })
      ).resolves.toEqual({ scanned: 0 })
      expect(visits).toEqual([])

      const staged = queries.find((query) =>
        query.sql.includes('WITH staged_broker_runs AS MATERIALIZED')
      )
      expect(staged).toBeDefined()
      // The UUID key must be computed inside the materialized CTE. Under forced RLS a join
      // condition containing the text regex (not LEAKPROOF) cannot become an index condition on
      // chat_turn, which made every staged broker row scan all chat_turn rows of its tenant.
      expect(staged!.sql).toContain('END AS turn_id')
      expect(staged!.sql).not.toMatch(/turn\.id\s*=\s*CASE/)
      expect(staged!.sql).toContain(
        'JOIN chat_turn AS turn ON turn.tenant_id = staged.tenant_id AND turn.id = staged.turn_id'
      )
      // The evidence anti-join filters pending rows before chat_turn is touched.
      expect(staged!.sql.indexOf('NOT EXISTS')).toBeLessThan(
        staged!.sql.indexOf('JOIN chat_turn AS turn')
      )
      expect(staged!.parameters).toEqual([
        'workspace.evidence-research',
        'sara.workplanner.evidence-research',
        new Date('2026-09-29T08:20:00Z'),
      ])
    } finally {
      if (previousCutoff === undefined) delete env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      else env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    }
  })
})

describe('WorkPlannerQueueOutboxService', () => {
  it('persists a transaction-owned request without delivering before commit', async () => {
    const db = memoryDatabase()
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)

    const persisted = await service.persistRequestInTransaction(db, {
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
      intentKey: 'amend-scope-1',
      trigger: 'recover',
    })

    expect(persisted).toMatchObject({ continuation_sequence: 41, delivered: false })
    expect(db.rows[0]).toMatchObject({
      tenant_id: 'tenant-1',
      run_id: 'run-1',
      intent_key: 'amend-scope-1',
      trigger: 'recover',
      status: 'pending',
    })
    expect(queue.add).not.toHaveBeenCalled()

    await expect(
      service.deliverIntent({ tenantId: 'tenant-1', intentId: persisted.intent_id })
    ).resolves.toMatchObject({ delivered: true })
    expect(queue.add).toHaveBeenCalledTimes(1)
  })

  it('delivers demo coordinator intents only with matching demo ingress provenance', async () => {
    const queueName = getRuntimeInteractiveQueueName('demo', 'workplanner_coordinator')
    const db = memoryDatabase()
    db.runRows[0].ingress_environment = 'demo'
    db.runRows[0].ingress_release_sha = 'b'.repeat(40)
    const queue = {
      name: queueName,
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)
    const intent = await service.requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    expect(intent).toMatchObject({ delivered: false })
    expect(db.rows[0]).toMatchObject({ status: 'pending_dependency' })
    expect(queue.add).not.toHaveBeenCalled()

    await expect(
      service.activateIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
    ).resolves.toBe(true)
    await expect(
      service.deliverIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
    ).resolves.toMatchObject({ delivered: true })

    expect(queue.add).toHaveBeenCalledTimes(1)
    expect(queue.add.mock.calls[0]?.[1]).toMatchObject({
      tenant_id: 'tenant-1',
      run_id: 'run-1',
      runtime_environment: 'demo',
      ingress_release_sha: 'b'.repeat(40),
    })
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({ tenant_id: 'tenant-1', status: 'delivered' })
  })

  it.each([
    ['dev mismatch', 'dev', 'a'.repeat(40)],
    ['production mismatch', 'production', 'a'.repeat(40)],
    ['missing legacy provenance', null, null],
    ['missing demo release pin', 'demo', null],
    ['malformed demo release pin', 'demo', 'not-a-release-sha'],
  ] as const)(
    'does not enqueue a demo intent with %s provenance',
    async (_label, ingressEnvironment, ingressReleaseSha) => {
      const db = memoryDatabase()
      db.runRows[0].ingress_environment = ingressEnvironment
      db.runRows[0].ingress_release_sha = ingressReleaseSha
      const queue = {
        name: getRuntimeInteractiveQueueName('demo', 'workplanner_coordinator'),
        add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
      }
      const service = new WorkPlannerQueueOutboxService(queue, db)
      const intent = await service.requestInitial({
        tenantId: 'tenant-1',
        userId: 'user-1',
        runId: 'run-1',
      })
      await service.activateIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })

      await expect(
        service.deliverIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
      ).resolves.toMatchObject({ delivered: false })
      expect(queue.add).not.toHaveBeenCalled()
      expect(db.rows[0]).toMatchObject({
        tenant_id: 'tenant-1',
        status: 'pending',
        delivery_attempts: 1,
        last_error_code: 'WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID',
      })
    }
  )

  it('does not deliver a demo intent through a different tenant scope', async () => {
    const db = memoryDatabase()
    db.runRows[0].ingress_environment = 'demo'
    db.runRows[0].ingress_release_sha = 'b'.repeat(40)
    const queue = {
      name: getRuntimeInteractiveQueueName('demo', 'workplanner_coordinator'),
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)
    const intent = await service.requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    await service.activateIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })

    await expect(
      service.deliverIntent({ tenantId: 'tenant-2', intentId: intent.intent_id })
    ).rejects.toThrow('missing')
    expect(queue.add).not.toHaveBeenCalled()
    expect(db.rows[0]).toMatchObject({ tenant_id: 'tenant-1', status: 'pending' })
  })

  it('re-enqueues a delivered initial intent only when its queued run has no queue job', async () => {
    const db = memoryDatabase()
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
      getJob: vi.fn(async () => undefined),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)
    const intent = await service.requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    await service.activateIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
    await expect(
      service.deliverIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
    ).resolves.toMatchObject({ delivered: true })

    const originalJobId = queue.add.mock.calls[0]?.[2]?.jobId
    expect(originalJobId).toEqual(expect.any(String))
    await expect(service.recoverPending({ tenantId: 'tenant-1' })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })

    expect(queue.getJob).toHaveBeenCalledWith(originalJobId)
    expect(queue.add).toHaveBeenCalledTimes(2)
    expect(queue.add.mock.calls[1]?.[2]?.jobId).toBe(originalJobId)
    expect(queue.add.mock.calls[1]?.[1]).toEqual(queue.add.mock.calls[0]?.[1])
    expect(db.rows[0]).toMatchObject({ status: 'delivered', delivery_attempts: 2 })
  })

  it.each(['waiting', 'active', 'delayed'] as const)(
    'does not duplicate an initial queue job that still exists in %s state',
    async (state) => {
      const db = memoryDatabase()
      const queue = {
        name: 'queue.dev.workplanner.coordinator',
        add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
        getJob: vi.fn(async () => ({ state })),
      }
      const service = new WorkPlannerQueueOutboxService(queue, db)
      const intent = await service.requestInitial({
        tenantId: 'tenant-1',
        userId: 'user-1',
        runId: 'run-1',
      })
      await service.activateIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
      await service.deliverIntent({ tenantId: 'tenant-1', intentId: intent.intent_id })
      const originalJobId = queue.add.mock.calls[0]?.[2]?.jobId

      await expect(service.recoverPending({ tenantId: 'tenant-1' })).resolves.toEqual({
        scanned: 1,
        delivered: 1,
        pending: 0,
      })

      expect(queue.getJob).toHaveBeenCalledWith(originalJobId)
      expect(queue.add).toHaveBeenCalledTimes(1)
      expect(db.rows[0]).toMatchObject({ status: 'delivered', delivery_attempts: 1 })
    }
  )

  it('filters claimed, terminal, cancelled, foreign-tenant, and owner-mismatched runs before the scan limit', async () => {
    const db = memoryDatabase()
    db.runRows.push(
      {
        ...db.runRows[0],
        id: 'run-running',
        status: 'running',
        started_at: new Date(),
        lease_owner: 'worker-1',
        lease_until: new Date(Date.now() + 60_000),
        lease_generation: 1,
      },
      { ...db.runRows[0], id: 'run-terminal', status: 'completed' },
      {
        ...db.runRows[0],
        id: 'run-cancelled',
        cancel_requested_at: new Date(),
      },
      { ...db.runRows[0], id: 'run-wrong-owner', requested_by: 'user-2' },
      { ...db.runRows[0], id: 'run-other-tenant', tenant_id: 'tenant-2' },
      {
        ...db.runRows[0],
        id: 'run-bad-provenance',
        ingress_environment: 'production',
      }
    )
    db.rows.push(
      ...[
        ['41', 'run-running', 'user-1'],
        ['42', 'run-terminal', 'user-1'],
        ['43', 'run-cancelled', 'user-1'],
        ['44', 'run-wrong-owner', 'user-1'],
        ['45', 'run-other-tenant', 'user-1'],
        ['46', 'run-1', 'user-1'],
        ['47', 'run-bad-provenance', 'user-1'],
      ].map(([id, run_id, user_id]) => ({
        id,
        tenant_id: 'tenant-1',
        run_id,
        intent_key: 'initial',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id,
        trigger: 'start',
        status: 'delivered',
        delivery_attempts: 1,
        last_error_code: null,
        created_at: new Date(),
        updated_at: new Date(Number(id)),
        delivered_at: new Date(),
      }))
    )
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
      getJob: vi.fn(async () => undefined),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)

    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })
    expect(queue.getJob).toHaveBeenCalledTimes(1)
    expect(queue.add).toHaveBeenCalledTimes(1)
    expect(queue.add.mock.calls[0]?.[1]).toMatchObject({ run_id: 'run-1' })
    expect(db.rows.slice(0, 5).map((row: any) => row.delivery_attempts)).toEqual([1, 1, 1, 1, 1])
    expect(db.rows.find((row: any) => row.id === '47')).toMatchObject({
      status: 'delivered',
      delivery_attempts: 1,
      last_error_code: null,
    })
  })

  it('rotates existing delivered jobs by updated_at without duplicating either job', async () => {
    const db = memoryDatabase()
    db.rows.push(
      ...[
        ['41', 'run-1'],
        ['42', 'run-ready'],
      ].map(([id, run_id]) => ({
        id,
        tenant_id: 'tenant-1',
        run_id,
        intent_key: 'initial',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'start',
        status: 'delivered',
        delivery_attempts: 1,
        last_error_code: null,
        created_at: new Date(),
        updated_at: new Date(Number(id)),
        delivered_at: new Date(),
      }))
    )
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
      getJob: vi.fn(async (_jobId: string) => ({ state: 'waiting' })),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)

    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })
    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })
    expect(queue.getJob).toHaveBeenCalledTimes(2)
    expect(queue.getJob.mock.calls[0]?.[0]).not.toBe(queue.getJob.mock.calls[1]?.[0])
    expect(queue.add).not.toHaveBeenCalled()
    expect(db.rows.map((row: any) => row.status)).toEqual(['delivered', 'delivered'])
  })

  it('rotates unknown queue inspection and provenance failures behind later eligible intents', async () => {
    const db = memoryDatabase()
    db.runRows.push({
      ...db.runRows[0],
      id: 'run-bad-provenance',
      ingress_environment: 'production',
    })
    db.rows.push(
      ...[
        ['41', 'run-bad-provenance'],
        ['42', 'run-1'],
        ['43', 'run-ready'],
      ].map(([id, run_id]) => ({
        id,
        tenant_id: 'tenant-1',
        run_id,
        intent_key: 'initial',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'start',
        status: 'delivered',
        delivery_attempts: 1,
        last_error_code: null,
        created_at: new Date(),
        updated_at: new Date(Number(id)),
        delivered_at: new Date(),
      }))
    )
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, _data: any, _options: any) => ({})),
      getJob: vi
        .fn(async () => undefined)
        .mockRejectedValueOnce(new Error('queue inspection unavailable'))
        .mockResolvedValueOnce(undefined),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)

    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 0,
      pending: 1,
    })
    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 0,
      pending: 1,
    })
    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })

    expect(queue.getJob).toHaveBeenCalledTimes(2)
    expect(queue.add).toHaveBeenCalledTimes(1)
    expect(queue.add.mock.calls[0]?.[1]).toMatchObject({ run_id: 'run-ready' })
    expect(db.rows[0]).toMatchObject({
      status: 'delivered',
      delivery_attempts: 2,
      last_error_code: 'WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID',
    })
    expect(db.rows[1]).toMatchObject({ status: 'delivered', delivery_attempts: 1 })
    expect(db.rows[2]).toMatchObject({ status: 'delivered', delivery_attempts: 2 })
  })

  it('recovers a persisted-never-enqueued intent after producer failure', async () => {
    const db = memoryDatabase()
    const failingQueue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async () =>
        Promise.reject(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
      ),
    }
    const first = await new WorkPlannerQueueOutboxService(failingQueue, db).requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    expect(first).toMatchObject({ continuation_sequence: 41, delivered: false })
    expect(failingQueue.add).not.toHaveBeenCalled()
    const failingService = new WorkPlannerQueueOutboxService(failingQueue, db)
    await failingService.activateIntent({
      tenantId: 'tenant-1',
      intentId: first.intent_id,
    })
    await failingService.deliverIntent({
      tenantId: 'tenant-1',
      intentId: first.intent_id,
    })
    expect(db.rows[0]).toMatchObject({
      status: 'pending',
      delivery_attempts: 1,
      last_error_code: 'ECONNREFUSED',
    })

    const recoveredQueue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async () => ({})),
    }
    const recovery = await new WorkPlannerQueueOutboxService(recoveredQueue, db).recoverPending({
      tenantId: 'tenant-1',
    })
    expect(recovery).toEqual({ scanned: 1, delivered: 1, pending: 0 })
    expect(recoveredQueue.add).toHaveBeenCalledWith(
      'workplanner.run',
      expect.objectContaining({
        run_id: 'run-1',
        continuation_sequence: 41,
        runtime_environment: 'dev',
        ingress_release_sha: 'a'.repeat(40),
      }),
      expect.objectContaining({ jobId: expect.stringMatching(/-41$/) })
    )
    expect(db.rows[0].status).toBe('delivered')
  })

  it('skips the multi-join activation statement unless a recoverable pending_dependency intent exists', async () => {
    const previousCutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'
    try {
      const db = memoryDatabase()
      const queue = { name: 'queue.dev.workplanner.coordinator', add: vi.fn(async () => ({})) }
      const service = new WorkPlannerQueueOutboxService(queue, db)
      const dependency = (id: string, createdAt: Date, queueName = queue.name) => ({
        id,
        tenant_id: 'tenant-1',
        run_id: 'run-ready',
        intent_key: `dependency-${id}`,
        queue_name: queueName,
        user_id: 'user-1',
        trigger: 'start',
        status: 'pending_dependency',
        delivery_attempts: 0,
        created_at: createdAt,
        delivered_at: null,
      })

      await service.recoverPending({ tenantId: 'tenant-1' })
      expect(db.activationStatementCount()).toBe(0)

      db.rows.push(dependency('51', new Date('2026-09-29T08:19:59Z')))
      db.rows.push(dependency('52', new Date('2026-09-29T08:20:00Z')))
      db.rows.push(dependency('53', new Date('2026-10-01T00:00:00Z'), 'queue.other'))
      await service.recoverPending({ tenantId: 'tenant-1' })
      expect(db.activationStatementCount()).toBe(0)

      db.rows.push(dependency('54', new Date('2026-09-29T08:20:01Z')))
      await service.recoverPending({ tenantId: 'tenant-1' })
      expect(db.activationStatementCount()).toBe(1)
    } finally {
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    }
  })

  it('excludes old, cutoff-equal and unknown durable intents before recovery limits', async () => {
    const previousCutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'
    try {
      const db = memoryDatabase()
      db.rows.push(
        ...[
          { id: '41', run_id: 'run-poison', created_at: new Date('2026-09-29T08:19:59Z') },
          { id: '42', run_id: 'run-poison', created_at: new Date('2026-09-29T08:20:00Z') },
          { id: '43', run_id: 'run-poison', created_at: undefined },
          { id: '44', run_id: 'run-ready', created_at: new Date('2026-09-29T08:20:01Z') },
        ].map(({ id, run_id, created_at }) => ({
          id,
          tenant_id: 'tenant-1',
          run_id,
          intent_key: `recovery-${id}`,
          queue_name: 'queue.dev.workplanner.coordinator',
          user_id: 'user-1',
          trigger: 'recover',
          status: 'pending',
          delivery_attempts: 0,
          last_error_code: null,
          created_at,
          delivered_at: null,
        }))
      )
      db.rows.push({
        id: '45',
        tenant_id: 'tenant-1',
        run_id: 'run-ready',
        intent_key: 'dependency-old',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'start',
        status: 'pending_dependency',
        delivery_attempts: 0,
        created_at: new Date('2026-09-29T08:19:59Z'),
        delivered_at: null,
      })
      db.rows.push({
        id: '46',
        tenant_id: 'tenant-1',
        run_id: 'run-ready',
        intent_key: 'initial',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'start',
        status: 'delivered',
        delivery_attempts: 1,
        last_error_code: null,
        created_at: new Date('2026-09-29T08:20:00Z'),
        updated_at: new Date('2026-09-29T08:20:00Z'),
        delivered_at: new Date('2026-09-29T08:20:00Z'),
      })
      const queue = {
        name: 'queue.dev.workplanner.coordinator',
        add: vi.fn(async () => ({})),
        getJob: vi.fn(async () => undefined),
      }
      const service = new WorkPlannerQueueOutboxService(queue, db)

      await expect(service.activateIntent({ tenantId: 'tenant-1', intentId: '45' })).resolves.toBe(
        false
      )
      await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
        scanned: 1,
        delivered: 1,
        pending: 0,
      })
      await expect(
        service.deliverIntent({ tenantId: 'tenant-1', intentId: '41' })
      ).resolves.toMatchObject({
        delivered: false,
      })
      await expect(
        service.deliverIntent({ tenantId: 'tenant-1', intentId: '43' })
      ).resolves.toMatchObject({ delivered: false })
      expect(queue.add).toHaveBeenCalledTimes(1)
      expect(db.rows.filter((row: any) => ['41', '42', '43'].includes(row.id))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: '41', status: 'pending', delivery_attempts: 0 }),
          expect.objectContaining({ id: '42', status: 'pending', delivery_attempts: 0 }),
          expect.objectContaining({ id: '43', status: 'pending', delivery_attempts: 0 }),
        ])
      )
      expect(db.rows.find((row: any) => row.id === '44')).toMatchObject({
        status: 'delivered',
        delivery_attempts: 1,
      })
      expect(db.rows.find((row: any) => row.id === '45')?.status).toBe('pending_dependency')
      expect(db.rows.find((row: any) => row.id === '46')).toMatchObject({
        status: 'delivered',
        delivery_attempts: 1,
      })
      expect(queue.getJob).not.toHaveBeenCalled()
    } finally {
      if (previousCutoff === undefined) delete env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      else env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    }
  })

  it('reuses the same durable sequence for concurrent idempotent requests', async () => {
    const db = memoryDatabase()
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async () => ({})),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)
    const first = await service.requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    const repeated = await service.requestInitial({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runId: 'run-1',
    })
    expect(repeated).toEqual(first)
    expect(db.rows).toHaveLength(1)
  })

  it('rotates a failing intent behind unattempted rows instead of starving the recovery keyset', async () => {
    const db = memoryDatabase()
    db.rows.push(
      {
        id: '41',
        tenant_id: 'tenant-1',
        run_id: 'run-poison',
        intent_key: 'recover-poison',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'recover',
        status: 'pending',
        delivery_attempts: 0,
        last_error_code: null,
        delivered_at: null,
      },
      {
        id: '42',
        tenant_id: 'tenant-1',
        run_id: 'run-ready',
        intent_key: 'recover-ready',
        queue_name: 'queue.dev.workplanner.coordinator',
        user_id: 'user-1',
        trigger: 'recover',
        status: 'pending',
        delivery_attempts: 0,
        last_error_code: null,
        delivered_at: null,
      }
    )
    const queue = {
      name: 'queue.dev.workplanner.coordinator',
      add: vi.fn(async (_name: string, data: any) => {
        if (data.run_id === 'run-poison') {
          throw Object.assign(new Error('bad payload'), { code: 'PAYLOAD_REJECTED' })
        }
        return {}
      }),
    }
    const service = new WorkPlannerQueueOutboxService(queue, db)

    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 0,
      pending: 1,
    })
    await expect(service.recoverPending({ tenantId: 'tenant-1', limit: 1 })).resolves.toEqual({
      scanned: 1,
      delivered: 1,
      pending: 0,
    })

    expect(db.rows[0]).toMatchObject({
      status: 'pending',
      delivery_attempts: 1,
      last_error_code: 'PAYLOAD_REJECTED',
    })
    expect(db.rows[1]).toMatchObject({ status: 'delivered', delivery_attempts: 1 })
  })

  it('uses stable keyset pagination and visits more than 512 tenants without a semantic cap', async () => {
    const tenantIds = Array.from(
      { length: 600 },
      (_, index) => `tenant-${String(index).padStart(4, '0')}`
    )
    const db: any = {
      selectFrom: () => {
        let after: string | null = null
        let limit = 128
        const builder: any = {
          select: () => builder,
          orderBy: () => builder,
          limit: (value: number) => {
            limit = value
            return builder
          },
          where: (column: unknown, _operator?: string, value?: string) => {
            // Which tenants have runs is the database's answer; here only the pages count.
            if (typeof column !== 'function') after = value!
            return builder
          },
          execute: async () =>
            tenantIds
              .filter((id) => after === null || id > after)
              .slice(0, limit)
              .map((id) => ({ id })),
        }
        return builder
      },
    }
    const visited: string[] = []
    await expect(
      scanWorkPlannerOutboxTenants({
        db,
        pageSize: 127,
        visit: async (tenantId) => {
          visited.push(tenantId)
        },
      })
    ).resolves.toEqual({ scanned: 600 })
    expect(visited).toEqual(tenantIds)
  })

  it('continues later tenant keyset pages after one tenant visit fails and reports the failure', async () => {
    const tenantIds = Array.from(
      { length: 7 },
      (_, index) => `tenant-${String(index).padStart(4, '0')}`
    )
    const db: any = {
      selectFrom: () => {
        let after: string | null = null
        let limit = 2
        const builder: any = {
          select: () => builder,
          orderBy: () => builder,
          limit: (value: number) => {
            limit = value
            return builder
          },
          where: (column: unknown, _operator?: string, value?: string) => {
            // Which tenants have runs is the database's answer; here only the pages count.
            if (typeof column !== 'function') after = value!
            return builder
          },
          execute: async () =>
            tenantIds
              .filter((id) => after === null || id > after)
              .slice(0, limit)
              .map((id) => ({ id })),
        }
        return builder
      },
    }
    const visited: string[] = []
    const scan = scanWorkPlannerOutboxTenants({
      db,
      pageSize: 2,
      visit: async (tenantId) => {
        visited.push(tenantId)
        if (tenantId === 'tenant-0001') throw new Error('poison tenant')
      },
    })

    await expect(scan).rejects.toMatchObject({
      message: 'WORKPLANNER_OUTBOX_TENANT_SCAN_PARTIAL_FAILURE:1',
      errors: [
        expect.objectContaining({
          message: 'WORKPLANNER_OUTBOX_TENANT_VISIT_FAILED',
          tenantId: 'tenant-0001',
        }),
      ],
    })
    expect(visited).toEqual(tenantIds)
  })
})
