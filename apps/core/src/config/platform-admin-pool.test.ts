import { EventEmitter } from 'node:events'
import { CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ pools: [] as any[] }))
vi.mock('./env-loader', () => ({ loadEnv: () => ({
  DATABASE_URL: 'postgresql://sara_app@localhost/test', NODE_ENV: 'production',
}) }))
// Actual Kysely drivers/executors and pool hardening, but no sockets or database fixtures.
vi.mock('pg', () => ({ Pool: class extends EventEmitter {
  totalCount = 0
  idleCount = 0
  waitingCount = 0
  queries: Array<{ client: number; text: string; values: unknown[] }> = []
  released = 0
  ended = 0
  end = async () => { this.ended += 1 }
  constructor(readonly options: { connectionString: string; max: number }) {
    super()
    mocks.pools.push(this)
  }
  async connect() {
    const id = ++this.totalCount
    const client = {
      query: async (query: any, values: unknown[] = []) => {
        const text = typeof query === 'string' ? query : query.text
        this.queries.push({ client: id, text, values: query.values ?? values })
        return { rows: text === 'select session_user' ? [{
          session_user: new URL(this.options.connectionString).username,
        }] : [], command: /^commit$/i.test(text) ? 'COMMIT' : 'SELECT' }
      },
      release: () => { this.emit('release', undefined, client); this.released += 1 },
    }
    this.emit('connect', client)
    return client
  }
} }))

import { closeDatabase, createDatabase, getDatabase } from './database-runtime'
import { withDatabaseConnectionScope } from './database-connection-scope'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  closePlatformAdminDatabase, getPlatformAdminDatabase, getPlatformAdminDatabaseStrict,
  PLATFORM_ADMIN_POOL_MAX_CONNECTIONS, PlatformAdminPoolUnavailableError,
} from './platform-admin-pool'

const roleUrl = 'postgresql://sara_platform_admin@localhost/test'
const sessionUser = CompiledQuery.raw<{ session_user: string }>('select session_user')

beforeEach(() => {
  // Production routing against the in-memory pg double only. Unit no-routing is tested below.
  vi.stubEnv('SARA_UNIT_TESTS', '0')
  vi.stubEnv('PLATFORM_ADMIN_DATABASE_URL', roleUrl)
})
afterEach(async () => {
  await closeDatabase()
  await closePlatformAdminDatabase()
  mocks.pools.length = 0
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('shared platform administrator role pool (24.3 S2)', () => {
  it.each([undefined, '', '  '])('both exports reject missing URL (%s), without any pool fallback', url => {
    for (const get of [getPlatformAdminDatabase, getPlatformAdminDatabaseStrict]) {
      expect(() => get({ PLATFORM_ADMIN_DATABASE_URL: url })).toThrow(PlatformAdminPoolUnavailableError)
      try { get({ PLATFORM_ADMIN_DATABASE_URL: url }) } catch (error) {
        expect(error).toMatchObject({ statusCode: 503, code: 'PLATFORM_ADMIN_POOL_UNAVAILABLE' })
        expect((error as Error).message).toContain('PLATFORM_ADMIN_DATABASE_URL')
      }
    }
    expect(mocks.pools).toHaveLength(0)
  })

  it('routes app clones and explicit admin access to one lazy role pool, with separate scope leases', async () => {
    const app = getDatabase()
    expect(mocks.pools).toHaveLength(1)
    await withDatabaseConnectionScope(async () => {
      expect((await app.executeQuery(sessionUser)).rows[0].session_user).toBe('sara_app')
      await runWithDatabaseTenantContext({ isPlatformAdmin: true }, async () => {
        expect((await app.withSchema('public').executeQuery(sessionUser)).rows[0].session_user)
          .toBe('sara_platform_admin')
        const explicit = getPlatformAdminDatabaseStrict()
        expect(explicit.mode).toBe('role')
        expect(getPlatformAdminDatabase().db).toBe(explicit.db)
        expect((await explicit.db.executeQuery(sessionUser)).rows[0].session_user).toBe('sara_platform_admin')
      })
      expect((await app.executeQuery(sessionUser)).rows[0].session_user).toBe('sara_app')
    })
    expect(mocks.pools).toHaveLength(2)
    expect(mocks.pools.map(pool => pool.totalCount)).toEqual([1, 1])
    expect(mocks.pools.map(pool => pool.released)).toEqual([1, 1])
    expect(mocks.pools[1].options.max).toBe(20)
    expect(PLATFORM_ADMIN_POOL_MAX_CONNECTIONS).toBe(20)
    for (const pool of mocks.pools) {
      const contexts = pool.queries.filter((query: any) => query.text.includes('app.is_platform_admin'))
      expect(contexts.length).toBeGreaterThan(0)
      expect(contexts.every((query: any) => query.values[3] === 'false')).toBe(true)
    }
    // A warm pool must not hide removal of its required configuration.
    expect(() => getPlatformAdminDatabase({})).toThrow(PlatformAdminPoolUnavailableError)
  })

  it.each([false, true])('pins real Kysely transaction/rollback to one connection (admin=%s)', async isPlatformAdmin => {
    const app = getDatabase()
    const role = isPlatformAdmin ? 'sara_platform_admin' : 'sara_app'
    const context = { tenantId: 'tenant-a', isPlatformAdmin }
    await withDatabaseConnectionScope(() => runWithDatabaseTenantContext(context, async () => {
      await app.transaction().execute(async trx => {
        expect((await trx.executeQuery(sessionUser)).rows[0].session_user).toBe(role)
        // Even an ALS flag change cannot re-route an already reserved transaction.
        await runWithDatabaseTenantContext({ ...context, isPlatformAdmin: !isPlatformAdmin }, async () => {
          expect((await trx.executeQuery(sessionUser)).rows[0].session_user).toBe(role)
        })
      })
      await expect(app.transaction().execute(async trx => {
        await trx.executeQuery(sessionUser)
        throw new Error('rollback proof')
      })).rejects.toThrow('rollback proof')
    }))
    const selected = mocks.pools.find(pool => new URL(pool.options.connectionString).username === role)
    expect(selected.totalCount).toBe(1)
    expect(selected.released).toBe(1)
    const statements = selected.queries.filter((query: any) => !query.text.includes('set_config'))
    expect(statements.map((query: any) => query.text)).toEqual([
      'begin', 'select session_user', 'select session_user', 'commit',
      'begin', 'select session_user', 'rollback',
    ])
    expect(new Set(statements.map((query: any) => query.client)).size).toBe(1)
  })

  it('fails admin checkout with the 503 error before acquiring an app connection; ordinary access still works', async () => {
    vi.stubEnv('PLATFORM_ADMIN_DATABASE_URL', '')
    delete process.env.PLATFORM_ADMIN_DATABASE_URL
    const app = getDatabase()
    await expect(withDatabaseConnectionScope(() => runWithDatabaseTenantContext({ isPlatformAdmin: true },
      () => app.executeQuery(sessionUser)))).rejects.toMatchObject({
        name: 'PlatformAdminPoolUnavailableError', statusCode: 503, code: 'PLATFORM_ADMIN_POOL_UNAVAILABLE',
      })
    expect(mocks.pools).toHaveLength(1)
    expect(mocks.pools[0].totalCount).toBe(0)
    expect((await app.executeQuery(sessionUser)).rows[0].session_user).toBe('sara_app')
  })

  it('keeps pure unit tests on the blocked connection, without constructing a role pool', async () => {
    vi.stubEnv('SARA_UNIT_TESTS', '1')
    vi.stubEnv('PLATFORM_ADMIN_DATABASE_URL', '')
    delete process.env.PLATFORM_ADMIN_DATABASE_URL
    const app = getDatabase()
    await runWithDatabaseTenantContext({ isPlatformAdmin: true }, () => app.executeQuery(sessionUser))
    expect(mocks.pools).toHaveLength(1)
    expect(new URL(mocks.pools[0].options.connectionString).username).toBe('unit-test-blocked')
  })

  it('closes the shared role pool at runtime shutdown', async () => {
    const separateApp = createDatabase()
    await runWithDatabaseTenantContext({ isPlatformAdmin: true }, () => separateApp.executeQuery(sessionUser))
    const rolePool = mocks.pools[1]
    await separateApp.destroy()
    expect(rolePool.ended).toBe(0)
    await closeDatabase()
    expect(rolePool.ended).toBe(1)
  })
})
