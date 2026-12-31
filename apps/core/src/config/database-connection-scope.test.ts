import { describe, expect, it, vi } from 'vitest'
import {
  CompiledQuery, DummyDriver, Kysely, PostgresDialect, SelectQueryNode, WithSchemaPlugin, createQueryId,
  type ConnectionProvider, type DatabaseConnection, type Driver, type QueryExecutor,
} from 'kysely'
import {
  currentDatabaseCallClass, executeReadOnlyDatabaseQuery, executeReadOnlyDatabaseTransaction,
  ScopedQueryExecutor, watchReadTransactionClient, withDatabaseTransactionReservations,
} from './database-query-access'
import {
  DatabaseConnectionScope, getDatabaseTrafficContext, RequestConnectionProvider, setDatabaseScopeChatTurnId,
  withDatabaseConnectionScope,
} from './database-connection-scope'
import { timeStepAwait, withStepTimings } from '../ai-employees/canonical/runtime/stepTimings'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

function gate() {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  return { pending, release }
}

class RootProvider implements ConnectionProvider {
  acquired = 0
  released = 0
  connectionIds = new WeakMap<DatabaseConnection, number>()
  acquisition?: Promise<void>
  beforeRelease?: (id: number) => Promise<void>
  error?: Error
  async provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    const id = ++this.acquired
    await this.acquisition
    if (this.error) throw this.error
    const connection = {} as DatabaseConnection
    this.connectionIds.set(connection, id)
    try { return await consumer(connection) }
    finally {
      if (this.beforeRelease) await this.beforeRelease(id)
      this.released += 1
    }
  }
}

// Exercise the executor's real ALS boundary, not a test-only read flag.
async function provideReadConnection<T>(provider: ConnectionProvider, consume: (connection: DatabaseConnection) => Promise<T>, auditedRaw = false): Promise<T> {
  const delegate = { executeQuery: () => provider.provideConnection(async connection => ({ rows: [await consume(connection)] })) } as unknown as QueryExecutor
  const executor = new ScopedQueryExecutor(delegate)
  const query: CompiledQuery<T> = auditedRaw ? CompiledQuery.raw<T>('select 1') : {
    query: SelectQueryNode.create(), sql: 'select 1', parameters: [], queryId: createQueryId(),
  }
  const result = auditedRaw ? await executeReadOnlyDatabaseQuery(executor, query) : await executor.executeQuery(query)
  return result.rows[0]!
}

function createTransactionTestDatabase(driver: Driver) {
  const dialect = new PostgresDialect({ pool: async () => { throw new Error('Unexpected pool access') } })
  dialect.createDriver = () => driver
  const root = new Kysely<{ item: { id: number } }>({ dialect })
  const executor = root.getExecutor()
  return withDatabaseTransactionReservations(new Kysely<{ item: { id: number } }>({
    config: { dialect }, dialect, driver,
    executor: new ScopedQueryExecutor(executor.withConnectionProvider(new RequestConnectionProvider(executor))),
  }))
}

describe('request-scoped Kysely connections', () => {
  it('closes a bounded stream read step before its notification wait and reuses an already open HTTP scope', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    await withDatabaseConnectionScope(async () => {
      await provider.provideConnection(async () => {})
      await provider.provideConnection(async () => {})
    })
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 1, released: 1 })
    const request = new DatabaseConnectionScope()
    await request.run(() => withDatabaseConnectionScope(async () => {
      await provider.provideConnection(async () => {})
      await provider.provideConnection(async () => {})
    }))
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 1 })
    await request.close()
    expect(root.released).toBe(2)
  })

  it('records slot wait by traffic class on a shared scope and preserves each caller’s tenant context', async () => {
    const root = new RootProvider()
    const provider = new RequestConnectionProvider(root)
    const started = gate()
    const finish = gate()
    const timings: Record<string, number> = {}

    await withDatabaseConnectionScope(() => withStepTimings(timings, () => timeStepAwait('attach_session_ms', async () => {
      const background = runWithDatabaseTenantContext({ tenantId: 'tenant-a' }, () =>
        provider.provideConnection(async () => {
          expect(getDatabaseTrafficContext()).toEqual({ trafficClass: 'background', chatTurnId: null })
          expect(getDatabaseTenantContext()?.tenantId).toBe('tenant-a')
          started.release()
          await finish.pending
        }))
      await Promise.race([started.pending, background])

      const chat = runWithDatabaseTenantContext({ tenantId: 'tenant-b' }, () =>
        withDatabaseConnectionScope(() => {
          const holderContext = getDatabaseTrafficContext()
          setDatabaseScopeChatTurnId('turn-id')
          return provider.provideConnection(async () => {
            expect(getDatabaseTenantContext()?.tenantId).toBe('tenant-b')
            expect(holderContext).toEqual({ trafficClass: 'chat', chatTurnId: 'turn-id' })
          })
        }, { trafficClass: 'chat', chatTurnId: null }))
      finish.release()
      await Promise.all([background, chat])
      expect(getDatabaseTrafficContext()).toEqual({ trafficClass: 'background', chatTurnId: null })
    })), { trafficClass: 'background' })

    expect(root.acquired).toBe(1)
    expect(root.released).toBe(1)
    expect(timings.db_scope_slot_wait_ms_class_background).toBe(0)
    expect(timings.db_scope_slot_wait_ms_class_chat).toBeGreaterThan(0)
    expect(timings.db_scope_slot_wait_ms).toBe(timings.db_scope_slot_wait_ms_class_chat)
    expect(timings.attach_session_connection_scope_slots_max_class_chat).toBe(1)
    expect(timings.attach_session_connection_scope_slots_max_class_background).toBe(1)
  })

  it.each([1, 3] as const)('reuses one lazy checkout for sequential queries with capacity %i', async (capacity) => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(capacity)
    const seen: DatabaseConnection[] = []
    await scope.run(async () => {
      for (let i = 0; i < 3; i++) await provider.provideConnection(async connection => { seen.push(connection) })
    })
    expect(root.acquired).toBe(1)
    expect(root.released).toBe(0)
    expect(new Set(seen).size).toBe(1)
    await Promise.all([scope.close(), scope.close()])
    expect(root.released).toBe(1)
  })

  it('serializes entire sibling transaction consumers without interleaving, then drains before release', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    const started = gate(), finish = gate(), events: string[] = []
    const first = scope.run(() => provider.provideConnection(async () => {
      events.push('begin-1'); started.release(); await finish.pending; events.push('commit-1')
    }))
    await started.pending
    const second = scope.run(() => provider.provideConnection(async () => { events.push('begin-2', 'commit-2') }))
    const closed = scope.close()
    expect(events).toEqual(['begin-1'])
    expect(root.released).toBe(0)
    finish.release()
    await Promise.all([first, second, closed])
    expect(events).toEqual(['begin-1', 'commit-1', 'begin-2', 'commit-2'])
    expect(root.acquired).toBe(1)
    expect(root.released).toBe(1)
  })

  it.each([
    ['root', db => db],
    ['withPlugin', db => db.withPlugin(new WithSchemaPlugin('public'))],
    ['withoutPlugins', db => db.withoutPlugins()],
    ['withSchema', db => db.withSchema('public')],
    ['withTables', db => db.withTables<{ item: { id: number } }>()],
  ] satisfies [string, (db: ReturnType<typeof createTransactionTestDatabase>) => ReturnType<typeof createTransactionTestDatabase>][])(
    'admits a declared read-only transaction alongside a sibling read (%s)', async (_name, derive) => {
      const driver: Driver = new DummyDriver()
      const begin = vi.fn(async () => {
        expect(currentDatabaseCallClass()).toBe('read_transaction')
      })
      driver.beginTransaction = begin
      const db = derive(createTransactionTestDatabase(driver))
      const scope = new DatabaseConnectionScope(2)
      const started = gate(), finish = gate()
      const transaction = scope.run(() => db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read')
        .execute(async trx => {
          expect(trx.isTransaction).toBe(true)
          started.release()
          await finish.pending
          return 'committed'
        }))
      try {
        await Promise.race([started.pending, transaction])
        await expect(scope.run(() => db.selectFrom('item').select(db.fn.countAll().as('total')).execute())).resolves.toEqual([])
        expect(begin).toHaveBeenCalledWith(expect.anything(), { accessMode: 'read only', isolationLevel: 'repeatable read' })
      } finally {
        finish.release()
        await scope.close()
      }
      await expect(transaction).resolves.toBe('committed')
    },
  )

  it('keeps the default transaction and the final read-write access mode exclusive', async () => {
    const driver: Driver = new DummyDriver()
    const begin = vi.fn(async () => {
      expect(currentDatabaseCallClass()).toBe('reservation')
    })
    driver.beginTransaction = begin
    const db = createTransactionTestDatabase(driver)
    const scope = new DatabaseConnectionScope(2)
    const started = gate(), finish = gate()
    const first = scope.run(() => db.transaction().execute(async () => {
      started.release()
      await finish.pending
    }))
    try {
      await Promise.race([started.pending, first])
      const second = scope.run(() => db.transaction().setAccessMode('read only')
        .setAccessMode('read write').execute(async () => 'committed'))
      // The spare connection can serve a SELECT while the second transaction waits.
      await scope.run(() => db.selectFrom('item').select('id').execute())
      expect(begin).toHaveBeenCalledTimes(1)
      finish.release()
      await expect(second).resolves.toBe('committed')
      expect(begin).toHaveBeenNthCalledWith(2, expect.anything(), { accessMode: 'read write', isolationLevel: undefined })
    } finally {
      finish.release()
      await scope.close()
    }
  })

  it('keeps the read-only helper’s checkout watch and original disconnect error', async () => {
    const driver: Driver = new DummyDriver()
    const failure = Object.assign(new Error('transaction timeout'), { code: '25P04' })
    const detach = vi.fn()
    let disconnect: ((error: Error) => void) | undefined
    driver.beginTransaction = async () => { disconnect = watchReadTransactionClient(detach) }
    driver.rollbackTransaction = async () => { throw new Error('connection already closed') }
    const db = createTransactionTestDatabase(driver)

    await expect(withDatabaseConnectionScope(() => executeReadOnlyDatabaseTransaction(db, async () => {
      disconnect?.(failure)
      throw new Error('transaction aborted')
    }, 'repeatable read', { watchForTransactionTimeout: true }))).rejects.toBe(failure)
    expect(detach).toHaveBeenCalledTimes(1)
  })

  it('bounds fan-out and assigns the next waiter to whichever client finishes first', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(3)
    const entered = [gate(), gate(), gate()], finish = [gate(), gate(), gate()]
    const ids: number[] = []
    const active = entered.map((started, index) => scope.run(() => provideReadConnection(provider, async connection => {
      ids[index] = root.connectionIds.get(connection)!
      started.release()
      await finish[index]!.pending
    })))
    await Promise.all(entered.map(started => started.pending))
    expect(new Set(ids).size).toBe(3)
    let fourthStarted = false
    const fourth = scope.run(() => provideReadConnection(provider, async connection => {
      fourthStarted = true
      expect(root.connectionIds.get(connection)).toBe(ids[2])
    }))
    expect(fourthStarted).toBe(false)
    expect(root.acquired).toBe(3)
    // The first two clients are still busy. Waiting behind client 1 would deadlock here.
    finish[2]!.release()
    await fourth
    finish[0]!.release()
    finish[1]!.release()
    await Promise.all(active)
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 3, released: 3 })
  })

  it('keeps a queued consumer in its original tenant context after another actor frees the slot', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(2)
    const entered = [gate(), gate()], finish = [gate(), gate()]
    const active = ['tenant-a', 'tenant-b'].map((tenantId, index) => scope.run(() =>
      runWithDatabaseTenantContext({ tenantId }, () => provideReadConnection(provider, async () => {
        entered[index]!.release()
        await finish[index]!.pending
      }))))
    await Promise.all(entered.map(started => started.pending))
    const third = scope.run(() => runWithDatabaseTenantContext({ tenantId: 'tenant-c' }, () =>
      provideReadConnection(provider, async () => getDatabaseTenantContext()?.tenantId)))
    finish[0]!.release()
    expect(await third).toBe('tenant-c')
    finish[1]!.release()
    await Promise.all(active)
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 2 })
  })

  it('returns a failed consumer slot to a queued sibling and drains both clients on close', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(2)
    const entered = [gate(), gate()], finish = [gate(), gate()]
    const error = new Error('query failed')
    const first = scope.run(() => provideReadConnection(provider, async () => {
      entered[0]!.release()
      await finish[0]!.pending
      throw error
    })).catch(value => value)
    const second = scope.run(() => provideReadConnection(provider, async () => {
      entered[1]!.release()
      await finish[1]!.pending
    }))
    await Promise.all(entered.map(started => started.pending))
    const queued = scope.run(() => provideReadConnection(provider, async () => 'continued'))
    const closing = scope.close()
    expect(root.released).toBe(0)
    finish[0]!.release()
    expect(await first).toBe(error)
    expect(await queued).toBe('continued')
    finish[1]!.release()
    await second
    await closing
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 2 })
  })

  it('keeps three long reads parallel and serializes writes on the free fourth lease', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(4)
    const entered = [gate(), gate(), gate()], finish = [gate(), gate(), gate()]
    const ids: number[] = []
    const reads = entered.map((started, index) => scope.run(() => provideReadConnection(provider, async connection => {
      ids[index] = root.connectionIds.get(connection)!
      started.release(); await finish[index]!.pending
    }, true)))
    await Promise.all(entered.map(started => started.pending))
    const writeStarted = gate(), writeFinish = gate()
    let writing = false, secondWriting = false
    const write = scope.run(() => provider.provideConnection(async connection => {
      expect(ids).not.toContain(root.connectionIds.get(connection))
      writing = true; writeStarted.release(); await writeFinish.pending
      writing = false
    }))
    await writeStarted.pending
    const secondWrite = scope.run(() => provider.provideConnection(async () => {
      expect(writing).toBe(false); secondWriting = true
    }))
    // A read client becomes free while write 1 is still active. Write 2 must
    // remain serialized, while another read can use that newly free client.
    finish[2]!.release()
    await reads[2]
    await scope.run(() => provideReadConnection(provider, async connection => {
      expect(root.connectionIds.get(connection)).toBe(ids[2])
    }))
    expect(secondWriting).toBe(false)
    writeFinish.release()
    await Promise.all([write, secondWrite])
    expect(secondWriting).toBe(true)
    finish[0]!.release(); finish[1]!.release()
    await Promise.all(reads)
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 4, released: 4 })
  })

  it('preserves independently committed global db calls inside a transaction instead of self-deadlocking', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    await scope.run(() => provider.provideConnection(async outer => {
      await provider.provideConnection(async inner => { expect(inner).not.toBe(outer) })
    }))
    await scope.close()
    expect(root.acquired).toBe(2)
    expect(root.released).toBe(2)
  })

  it('keeps a nested root consumer independent after its outer consumer has finished', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    const nestedStarted = gate(), continueNested = gate()
    let nested!: Promise<void>
    await scope.run(() => provider.provideConnection(async outer => {
      nested = provider.provideConnection(async inner => {
        expect(inner).not.toBe(outer)
        nestedStarted.release()
        await continueNested.pending
        await provider.provideConnection(async deeper => {
          expect(deeper).not.toBe(outer)
          expect(deeper).not.toBe(inner)
        })
      })
      await nestedStarted.pending
      // The outer scope consumer ends while the independent nested consumer is still active.
    }))
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 0 })
    continueNested.release()
    await nested
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 3, released: 2 })
    await scope.close()
    expect(root.released).toBe(3)
  })

  it('reuses one checkout for a DB burst during an external wait, then returns it when idle', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(), waitStarted = gate(), finishWait = gate()
    await scope.run(async () => {
      await provider.provideConnection(async () => {})
      expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 1, released: 0 })
      const external = scope.duringExternalWait(async () => {
        // Idle clients are returned before dispatch, not after the external work has started.
        expect(root.released).toBe(1)
        waitStarted.release()
        await finishWait.pending
      }, 'test.external_wait')
      await waitStarted.pending
      const burstConnections: DatabaseConnection[] = []
      for (let i = 0; i < 3; i++) {
        await provider.provideConnection(async connection => { burstConnections.push(connection) })
      }
      expect(new Set(burstConnections).size).toBe(1)
      expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 1 })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(root.released).toBe(2)
      await provider.provideConnection(async connection => { expect(connection).not.toBe(burstConnections[0]) })
      expect(root.acquired).toBe(3)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(root.released).toBe(3)
      finishWait.release()
      await external
    })
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 3, released: 3 })
  })

  it('does not return an active consumer at an external-wait boundary', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root)
    const scope = new DatabaseConnectionScope(), activeStarted = gate(), finishActive = gate()
    const waitStarted = gate(), finishWait = gate()
    const active = scope.run(() => provider.provideConnection(async () => {
      activeStarted.release()
      await finishActive.pending
    }))
    await activeStarted.pending
    const external = scope.run(() => scope.duringExternalWait(async () => {
      expect(root.released).toBe(0)
      waitStarted.release()
      await finishWait.pending
    }, 'test.external_wait'))
    await waitStarted.pending
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(root.released).toBe(0)
    finishActive.release()
    await active
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(root.released).toBe(1)
    finishWait.release()
    await external
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 1, released: 1 })
  })

  it('returns a sibling that becomes idle while another checkout is being returned before external dispatch', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope(2)
    const started = [gate(), gate()], finish = [gate(), gate()]
    const active = started.map((entered, index) => scope.run(() => provideReadConnection(provider, async () => {
      entered.release()
      await finish[index]!.pending
    })))
    await Promise.all(started.map(entered => entered.pending))
    finish[0]!.release()
    await active[0]
    const firstReturnStarted = gate(), finishFirstReturn = gate()
    root.beforeRelease = async id => {
      if (id === 1) {
        firstReturnStarted.release()
        await finishFirstReturn.pending
      }
    }
    let externalStarted = false
    const external = scope.run(() => scope.duringExternalWait(async () => {
      externalStarted = true
      expect(root.released).toBe(2)
    }, 'test.external_wait'))
    await firstReturnStarted.pending
    // This consumer ends after the boundary's first sweep, but before that return finishes.
    finish[1]!.release()
    await active[1]
    expect(externalStarted).toBe(false)
    expect(root.released).toBe(0)
    finishFirstReturn.release()
    await external
    expect(externalStarted).toBe(true)
    await scope.close()
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 2, released: 2 })
  })

  it('reuses the scope after an inherited consumer has ended, but never after scope close', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    const startDescendant = gate(), startAfterClose = gate()
    let descendant!: Promise<void>, afterClose!: Promise<void>, original!: DatabaseConnection
    await scope.run(() => provider.provideConnection(async connection => {
      original = connection
      // Register continuations inside the consumer: these really inherit its ALS marker.
      // Creating a closure here but calling it later would not exercise that boundary.
      descendant = startDescendant.pending.then(async () => {
        await provider.provideConnection(async inherited => { expect(inherited).toBe(original) })
        await provider.provideConnection(async inherited => { expect(inherited).toBe(original) })
      })
      afterClose = startAfterClose.pending.then(async () => {
        await provider.provideConnection(async inherited => { expect(inherited).not.toBe(original) })
        await provider.provideConnection(async inherited => { expect(inherited).not.toBe(original) })
      })
    }))
    startDescendant.release()
    await descendant
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 1, released: 0 })
    await scope.close()
    startAfterClose.release()
    await afterClose
    expect({ acquired: root.acquired, released: root.released }).toEqual({ acquired: 3, released: 3 })
  })

  it('keeps auth/tenant changes in their own ALS while sharing only the request lease', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    const seen: unknown[] = []
    await scope.run(async () => {
      await Promise.all(['tenant-a', 'tenant-b'].map(tenantId => runWithDatabaseTenantContext({ tenantId }, () =>
        provider.provideConnection(async () => { seen.push(getDatabaseTenantContext()?.tenantId) }))))
    })
    await scope.close()
    expect(seen).toEqual(['tenant-a', 'tenant-b'])
    expect(root.acquired).toBe(1)
  })

  it('never revives a closed request scope for detached background work', async () => {
    const root = new RootProvider(), provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    let late!: () => Promise<unknown>
    await scope.run(async () => {
      await provider.provideConnection(async () => {})
      late = () => provider.provideConnection(async () => {})
    })
    await scope.close()
    await scope.run(late)
    await scope.run(late)
    expect(root.acquired).toBe(3)
    expect(root.released).toBe(3)
  })

  it('returns a late physical checkout after abort/close while acquisition was still pending', async () => {
    const acquisition = gate(), root = new RootProvider()
    root.acquisition = acquisition.pending
    const provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    const operation = scope.run(() => provider.provideConnection(async () => 'accepted'))
    const closed = scope.close()
    acquisition.release()
    expect(await operation).toBe('accepted')
    await closed
    expect(root.released).toBe(1)
  })

  it('preserves acquisition errors and never creates an unhandled cleanup rejection', async () => {
    const root = new RootProvider(); root.error = new Error('connection unavailable')
    const provider = new RequestConnectionProvider(root), scope = new DatabaseConnectionScope()
    await expect(scope.run(() => provider.provideConnection(async () => {}))).rejects.toBe(root.error)
    await expect(scope.close()).rejects.toBe(root.error)
    expect(root.released).toBe(0)
  })
})

// The same scope must never lend an admin lease to an app consumer.
describe('context-selected role provider', () => {
  it('keeps app/admin leases separate across alternating and concurrent callers', async () => {
    const app = new RootProvider(), admin = new RootProvider()
    const provider = new RequestConnectionProvider(app, () => admin)
    const appConnections: DatabaseConnection[] = [], adminConnections: DatabaseConnection[] = []
    await withDatabaseConnectionScope(async () => {
      for (let i = 0; i < 2; i++) {
        await Promise.all([
          runWithDatabaseTenantContext({ isPlatformAdmin: false }, () =>
            provider.provideConnection(async connection => { appConnections.push(connection) })),
          runWithDatabaseTenantContext({ isPlatformAdmin: true }, () =>
            provider.provideConnection(async connection => { adminConnections.push(connection) })),
        ])
      }
    })
    expect(new Set(appConnections).size).toBe(1)
    expect(new Set(adminConnections).size).toBe(1)
    expect(appConnections[0]).not.toBe(adminConnections[0])
    expect([app.acquired, app.released, admin.acquired, admin.released]).toEqual([1, 1, 1, 1])
  })

  it('routes unscoped work too and never falls back after an admin checkout failure', async () => {
    const app = new RootProvider(), admin = new RootProvider()
    const failure = new Error('role checkout failed')
    admin.error = failure
    const provider = new RequestConnectionProvider(app, () => admin)
    await expect(runWithDatabaseTenantContext({ isPlatformAdmin: true }, () =>
      provider.provideConnection(async () => 'unreachable'))).rejects.toBe(failure)
    expect(app.acquired).toBe(0)
    await provider.provideConnection(async () => {})
    expect(app.acquired).toBe(1)
  })
})
