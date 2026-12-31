import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { installPoolStatementCounting } from './database-runtime'
import { installTenantContextPoolHardening } from './tenant-context-pool'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import type { Database } from './database'
import {
  dbStatementCounterPlugin,
  createDbStatementCounterScope,
  recordDbWireQuery,
  callerSitesOf,
  measureDbStatements,
  readDbStatementCounter,
  withDbStatementCounter,
  formatDbStatementSnapshot,
  type DbStatementCounterSnapshot,
} from './db-statement-counter'

/**
 * The `DummyDriver` compiles and "executes" real Kysely queries without a
 * database, so these assertions run against the same operation nodes the product
 * builds — not against hand-written fixtures of what those nodes are assumed to
 * look like.
 */
function newDb(): Kysely<Database> {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [dbStatementCounterPlugin],
  })
}

const TENANT = '00000000-0000-0000-0000-000000000001'

async function insertAgentSessionRun(db: Kysely<Database>): Promise<void> {
  await db
    .insertInto('agent_session_run')
    .values({ id: TENANT, tenant_id: TENANT } as never)
    .execute()
}

describe('dbStatementCounterPlugin', () => {
  it('includes tenant context apply and release in the wire snapshot', async () => {
    const pool = Object.assign(new EventEmitter(), { end: vi.fn(), connect: vi.fn() })
    installPoolStatementCounting(pool as unknown as Pool)
    // Only privileged pools clear a known context on release.
    installTenantContextPoolHardening(pool as unknown as Pool, { privilegedPool: true })
    const client = { query: vi.fn(async (..._args: unknown[]) => ({ rows: [] })) }
    pool.emit('connect', client)
    const scope = createDbStatementCounterScope()
    await scope.run(() => runWithDatabaseTenantContext({ tenantId: TENANT }, async () => {
      await client.query('select 1')
      expect(scope.snapshot().wire).toBe(2)
      pool.emit('release', null, client)
    }))
    expect(scope.snapshot()).toMatchObject({ wire: 3, total: 0, shapes_total: 0, shapes: [] })
    expect(formatDbStatementSnapshot(scope.snapshot())).toContain('wire=3')
  })

  it('shows ten most frequent shapes and discloses the remainder from the eleventh', async () => {
    const db = newDb()
    const scope = createDbStatementCounterScope()
    await scope.run(async () => {
      for (let i = 0; i < 10; i++) {
        await db.selectFrom(`counter_shape_${i}` as never).selectAll().execute()
      }
    })
    expect(scope.snapshot().shapes_total).toBe(10)
    expect(formatDbStatementSnapshot(scope.snapshot())).not.toContain('weitere')
    await scope.run(async () => {
      for (let i = 0; i < 2; i++) {
        await db.selectFrom('counter_shape_10' as never).selectAll().execute()
      }
    })
    const snapshot = scope.snapshot()
    const line = formatDbStatementSnapshot(snapshot)
    expect(snapshot.shapes_total).toBe(11)
    expect(snapshot.shapes).toHaveLength(11)
    expect(snapshot.shapes[0]).toEqual({ shape: 'select:counter_shape_10', calls: 2 })
    expect(line).toContain('wire=0') // DummyDriver executes no pg client calls.
    expect(line).toContain('shapes_total=11')
    expect(line).toContain('+1 weitere')
    expect(line.match(/select:counter_shape_\d+=/g)).toHaveLength(10)
    expect(line).toContain('select:counter_shape_10=2')
  })

  it('counts the statements of a nested scope in the turn around it, with its shapes', async () => {
    const turn = createDbStatementCounterScope('turn')
    const compile = (node: object) => dbStatementCounterPlugin.transformQuery({ node: node as never, queryId: {} as never })
    const select = { kind: 'SelectQueryNode' }
    await turn.run(async () => {
      compile(select)
      const read = createDbStatementCounterScope()
      await read.run(async () => { compile(select); compile(select) })
      expect(read.snapshot().total).toBe(2)
    })
    expect(turn.snapshot().total).toBe(3)
    expect(turn.snapshot().shapes).toEqual([{ shape: 'select', calls: 3 }])
  })

  it('keeps nested phase wire calls in the HTTP parent, including the throwing path', async () => {
    const http = createDbStatementCounterScope()
    const originalError = new Error('original task error')
    await http.run(async () => {
      recordDbWireQuery() // Work outside the measured phase still belongs to HTTP.
      const phase = createDbStatementCounterScope()
      const nested = await phase.run(async () => {
        recordDbWireQuery() // For example, tenant context setup.
        await Promise.resolve()
        const inner = createDbStatementCounterScope()
        await inner.run(async () => { recordDbWireQuery() })
        return inner
      })
      expect(nested.wireQueries()).toBe(1)
      expect(nested.snapshot().wire).toBe(1)
      expect(phase.wireQueries()).toBe(2)
      expect(http.wireQueries()).toBe(3)
      const failedPhase = createDbStatementCounterScope()
      await expect(failedPhase.run(async () => {
        recordDbWireQuery() // Failed query attempts are wire calls as well.
        throw originalError
      })).rejects.toBe(originalError)
      expect(failedPhase.wireQueries()).toBe(1)
      recordDbWireQuery() // For example, context reset after the phase.
    })
    expect(http.wireQueries()).toBe(5)
    expect(http.snapshot().wire).toBe(5)
    recordDbWireQuery() // An unrelated caller must not change the closed HTTP scope.
    expect(http.wireQueries()).toBe(5)
  })

  it('counts nothing and stays silent outside a measurement scope', async () => {
    const db = newDb()
    expect(readDbStatementCounter()).toBeNull()
    await db.selectFrom('tenant').select('id').execute()
    expect(readDbStatementCounter()).toBeNull()
  })

  it('splits statements at the agent run insert', async () => {
    const db = newDb()
    const { snapshot } = await measureDbStatements(async () => {
      await db.selectFrom('tenant').select('id').execute()
      await db.selectFrom('agent_session').select('id').execute()
      await insertAgentSessionRun(db)
      await db.selectFrom('tenant').select('id').execute()
    })

    expect(snapshot.boundaryObserved).toBe(true)
    // The boundary statement belongs to setup: it is the one that writes
    // started_at, which is where the measured setup span ends.
    expect(snapshot.setup.total).toBe(3)
    expect(snapshot.run.total).toBe(1)
    expect(snapshot.total).toBe(4)
    // Ties sort by shape name, so this order is the report's, not the call order.
    expect(snapshot.setup.shapes).toEqual([
      { shape: 'insert:agent_session_run', calls: 1 },
      { shape: 'select:agent_session', calls: 1 },
      { shape: 'select:tenant', calls: 1 },
    ])
    expect(snapshot.run.shapes).toEqual([{ shape: 'select:tenant', calls: 1 }])
  })

  it('reports an unsplit scope as setup rather than inventing a boundary', async () => {
    const db = newDb()
    const { snapshot } = await measureDbStatements(async () => {
      await db.selectFrom('tenant').select('id').execute()
      // A different table's insert must not be mistaken for the run insert.
      await db
        .insertInto('agent_session')
        .values({ id: TENANT } as never)
        .execute()
    })

    expect(snapshot.boundaryObserved).toBe(false)
    expect(snapshot.setup.total).toBe(2)
    expect(snapshot.run.total).toBe(0)
  })

  it('distinguishes update and delete from select on the same table', async () => {
    const db = newDb()
    const { snapshot } = await measureDbStatements(async () => {
      await db
        .updateTable('ai_runtime_profile')
        .set({ label: 'x' })
        .where('tenant_id', '=', TENANT)
        .execute()
      await db.deleteFrom('ai_runtime_profile').where('tenant_id', '=', TENANT).execute()
    })

    expect(snapshot.setup.shapes).toEqual([
      { shape: 'delete:ai_runtime_profile', calls: 1 },
      { shape: 'update:ai_runtime_profile', calls: 1 },
    ])
  })

  it('reports counts when the measured work throws', async () => {
    const db = newDb()
    let reported: DbStatementCounterSnapshot | null = null
    await expect(
      withDbStatementCounter(
        async () => {
          await db.selectFrom('tenant').select('id').execute()
          throw new Error('boom')
        },
        (snapshot) => {
          reported = snapshot
        }
      )
    ).rejects.toThrow('boom')

    expect(reported).not.toBeNull()
    expect((reported as unknown as DbStatementCounterSnapshot).total).toBe(1)
  })

  it('formats a one-line summary that names the boundary state', async () => {
    const db = newDb()
    const { snapshot } = await measureDbStatements(async () => {
      await db.selectFrom('tenant').select('id').execute()
      await insertAgentSessionRun(db)
      await db.selectFrom('tenant').select('id').execute()
    })
    const line = formatDbStatementSnapshot(snapshot)
    expect(line).toContain('total=3')
    expect(line).toContain('setup=2')
    expect(line).toContain('run=1')
    expect(line).toContain('boundary=observed')
    expect(line).toContain('select:tenant=2')
  })
})

describe('the code place of a statement', () => {
  it('is the application line in a source run', () => {
    expect(callerSitesOf([
      'Error', '    at databaseCallerSites (/r/apps/core/src/config/db-statement-counter.ts:1:1)',
      '    at Executor.run (/r/node_modules/kysely/dist/cjs/x.js:2:2)',
      '    at readAll (/r/apps/core/src/db/operations/chatFiles.ts:33:5)',
      '    at async chatFiles (/r/apps/core/src/services/ChatService.ts:44:5)',
    ].join('\n'))).toEqual({ site: 'apps/core/src/services/ChatService.ts:44', querySite: 'apps/core/src/db/operations/chatFiles.ts:33' })
  })
  it('is the bundle line and the function name in a release', () => {
    const at = 'apps/core/dist/workers/cli.js:812 ChatService.getThreadById'
    expect(callerSitesOf([
      'Error', '    at databaseCallerSites (/r/apps/core/dist/workers/cli.js:1:1)',
      '    at dbWireQueryOrigin (/r/apps/core/dist/workers/cli.js:2:2)',
      '    at ScopedQueryExecutor.executeQuery (/r/apps/core/dist/workers/cli.js:3:3)',
      '    at SelectQueryBuilderImpl.execute (/r/node_modules/kysely/dist/cjs/x.js:4:4)',
      '    at async /r/apps/core/dist/workers/cli.js:5:5',
      '    at async ChatService.getThreadById (/r/apps/core/dist/workers/cli.js:812:9)',
    ].join('\n'))).toEqual({ site: at, querySite: at })
    expect(callerSitesOf('Error\n    at x (/r/other.js:1:1)')).toEqual({ site: 'unknown', querySite: 'unknown' })
  })
})
