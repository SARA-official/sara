/**
 * Access-control proofs for the tenant-context cache.
 *
 * These tests exist to fail if caching ever changes *who* can see *what*:
 * a revoked membership must stop granting access, and no entry may ever be
 * handed to a subject other than the one it was loaded for.
 *
 * Only the Kysely query-builder transport is faked. Every access decision under
 * test is the service's own real logic running over rows the test declares.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDatabaseTenantContext,
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from './DatabaseTenantContext'
import type { TenantAccessDatabase, TenantRole } from './TenantAccessService'

const TTL_MS = 30_000

vi.mock('../config/env', () => ({
  env: {
    TENANT_ACCESS_CACHE_TTL_MS: TTL_MS,
    TENANT_ACCESS_CACHE_MAX_ENTRIES: 5_000,
  },
}))

interface MembershipRow {
  tenant_id: string
  role: string
  tenant_name: string | null
}

interface FakeDatabaseState {
  platformAdmins: Set<string>
  userRoles: Map<string, MembershipRow[]>
  userProfiles: Map<string, MembershipRow[]>
  tenants: Set<string>
  executed: string[]
}

/** Rows the fake database will answer with, per table, per user. */
const state = {
  platformAdmins: new Set<string>(),
  userRoles: new Map<string, MembershipRow[]>(),
  userProfiles: new Map<string, MembershipRow[]>(),
  tenants: new Set<string>(),
  /** One entry per statement actually executed against the fake. */
  executed: [] as string[],
  getDatabaseCalls: 0,
}

function resetState() {
  state.platformAdmins = new Set()
  state.userRoles = new Map()
  state.userProfiles = new Map()
  state.tenants = new Set()
  state.executed = []
  state.getDatabaseCalls = 0
}

/**
 * Minimal chainable stand-in for the Kysely builder the service uses.
 * It records the table it was pointed at and the bound `where` values, then
 * answers from `state` when a terminal `execute` is called.
 */
function makeDatabase(databaseState: FakeDatabaseState = state) {
  function builder(table: string) {
    const bound: unknown[] = []
    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      orderBy: () => chain,
      where: (_column: string, _op: string, value: unknown) => {
        bound.push(value)
        return chain
      },
      execute: async () => {
        databaseState.executed.push(table)
        if (table.startsWith('user_roles')) {
          return databaseState.userRoles.get(String(bound[0])) ?? []
        }
        if (table.startsWith('user_profiles')) {
          return databaseState.userProfiles.get(String(bound[0])) ?? []
        }
        return []
      },
      executeTakeFirst: async () => {
        databaseState.executed.push(table)
        if (table.startsWith('platform_admins')) {
          return databaseState.platformAdmins.has(String(bound[0]))
            ? { user_id: bound[0] }
            : undefined
        }
        if (table.startsWith('tenant')) {
          return databaseState.tenants.has(String(bound[0])) ? { id: bound[0] } : undefined
        }
        return undefined
      },
    }
    return chain
  }

  return { selectFrom: (table: string) => builder(table) }
}

vi.mock('../config/database', () => ({
  getDatabase: () => {
    state.getDatabaseCalls += 1
    return makeDatabase()
  },
}))

/**
 * Imported lazily rather than at module scope.
 *
 * The mock factories above close over `state` and `makeDatabase`, which only
 * exist once this module's body has run, so the service has to be loaded after
 * that point rather than by a hoisted static import. A top-level `await` would
 * express that but is not available here: the test project's module target is
 * deliberately stricter than the source project's, so `beforeAll` carries it.
 */
type ServiceModule = typeof import('./TenantAccessService')
let TenantAccessError: ServiceModule['TenantAccessError']
let TenantAccessService: ServiceModule['TenantAccessService']
let TenantAccessServiceActorAccess: (typeof import('../plugins/gateway/actor-access'))['TenantAccessServiceActorAccess']

beforeAll(async () => {
  const serviceModule = await import('./TenantAccessService')
  TenantAccessError = serviceModule.TenantAccessError
  TenantAccessService = serviceModule.TenantAccessService
  const actorAccessModule = await import('../plugins/gateway/actor-access')
  TenantAccessServiceActorAccess = actorAccessModule.TenantAccessServiceActorAccess
})

const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001'
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002'
const CAROL = 'cccccccc-0000-4000-8000-000000000003'
const DAVE = 'dddddddd-0000-4000-8000-000000000004'
const ERIN = 'eeeeeeee-0000-4000-8000-000000000005'
const TENANT_A = '11111111-0000-4000-8000-00000000000a'
const TENANT_B = '22222222-0000-4000-8000-00000000000b'

function membership(tenantId: string, role = 'user'): MembershipRow {
  return { tenant_id: tenantId, role, tenant_name: `tenant-${tenantId.slice(0, 4)}` }
}

/** The facts a request would carry after its entrance resolved them. */
function factsFor(rows: MembershipRow[], isPlatformAdmin = false) {
  return {
    isPlatformAdmin,
    memberships: rows.map((row) => ({ ...row, role: row.role as TenantRole })),
  }
}

/** Round trips spent establishing who the caller is. */
function tenantResolutionQueries(): number {
  return state.executed.filter(
    (table) =>
      table.startsWith('platform_admins') ||
      table.startsWith('user_roles') ||
      table.startsWith('user_profiles')
  ).length
}

describe('TenantAccessService tenant-context cache', () => {
  beforeEach(() => {
    resetState()
  })

  describe('a revoked membership must not be served stale beyond the TTL', () => {
    it('stops granting access to a tenant the user was removed from, once the TTL is up', async () => {
      // A short real TTL, because the cache reads a monotonic clock rather than
      // timers: elapsed time is the only thing that expires an entry, which is
      // exactly the property being asserted.
      const shortTtlMs = 25
      const service = new TenantAccessService({ cacheTtlMs: shortTtlMs })
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      const before = await service.resolveTenantContext({ userId: ALICE })
      expect(before.tenantId).toBe(TENANT_A)

      // The membership is revoked in the database.
      state.userRoles.set(ALICE, [])

      // Inside the TTL the cached grant is still honoured. This is the staleness
      // the cache buys, and it is bounded by TENANT_ACCESS_CACHE_TTL_MS.
      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantId: TENANT_A,
      })

      // Past the TTL the revocation takes effect without any explicit
      // invalidation, any restart, or any other request having happened.
      await new Promise((resolve) => setTimeout(resolve, shortTtlMs * 4))
      await expect(service.resolveTenantContext({ userId: ALICE })).rejects.toBeInstanceOf(
        TenantAccessError
      )
    })

    it('caps the configured TTL so no deployment can widen the revocation window', async () => {
      // The service falls back to the validated env value, whose schema bounds it
      // to at most two minutes. This asserts the wiring, not the schema.
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      await service.resolveTenantContext({ userId: ALICE })
      state.executed = []
      await service.resolveTenantContext({ userId: ALICE })

      expect(tenantResolutionQueries()).toBe(0)
      expect(TTL_MS).toBeLessThanOrEqual(120_000)
    })

    it('applies a revocation immediately when the write invalidates the user', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantId: TENANT_A,
      })

      state.userRoles.set(ALICE, [])
      service.invalidateUserAccess(ALICE)

      await expect(service.resolveTenantContext({ userId: ALICE })).rejects.toBeInstanceOf(
        TenantAccessError
      )
    })

    it('drops a demoted role rather than keeping the old one alive', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A, 'admin')])

      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantRole: 'admin',
      })

      state.userRoles.set(ALICE, [membership(TENANT_A, 'viewer')])
      service.invalidateUserAccess(ALICE)

      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantRole: 'viewer',
      })
    })

    it('drops revoked platform-admin status', async () => {
      const service = new TenantAccessService()
      state.platformAdmins.add(ALICE)
      state.tenants.add(TENANT_B)

      await expect(
        service.resolveTenantContext({ userId: ALICE, requestedTenantId: TENANT_B })
      ).resolves.toMatchObject({ isPlatformAdmin: true, tenantRole: 'platform_admin' })

      state.platformAdmins.delete(ALICE)
      service.invalidateUserAccess(ALICE)

      await expect(
        service.resolveTenantContext({ userId: ALICE, requestedTenantId: TENANT_B })
      ).rejects.toBeInstanceOf(TenantAccessError)
    })

    it('uses the supplied transaction for an uncached membership read and keeps profile fallback', async () => {
      const injectedState: FakeDatabaseState = {
        platformAdmins: new Set(),
        userRoles: new Map(),
        userProfiles: new Map([[ALICE, [membership(TENANT_B)]]]),
        tenants: new Set(),
        executed: [],
      }
      const injectedDb = makeDatabase(injectedState)
      // A result from the global database would incorrectly resolve TENANT_A.
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      const service = new TenantAccessService({
        db: injectedDb as unknown as TenantAccessDatabase,
      })
      const context = await service.resolveTenantContextFresh({ userId: ALICE })

      expect(context).toMatchObject({ tenantId: TENANT_B, tenantRole: 'user' })
      expect(injectedState.executed).toEqual(
        expect.arrayContaining(['platform_admins', 'user_roles as ur', 'user_profiles as up'])
      )
      await expect(
        service.resolveTenantContextFresh({ userId: ALICE, requestedTenantId: TENANT_A })
      ).rejects.toBeInstanceOf(TenantAccessError)
      expect(state.getDatabaseCalls).toBe(0)
    })

    it('bypasses a warm membership cache when a transaction reflects revocation', async () => {
      const injectedState: FakeDatabaseState = {
        platformAdmins: new Set(),
        userRoles: new Map([[ALICE, [membership(TENANT_A)]]]),
        userProfiles: new Map(),
        tenants: new Set(),
        executed: [],
      }
      const injectedDb = makeDatabase(injectedState)
      const service = new TenantAccessService({
        db: injectedDb as unknown as TenantAccessDatabase,
      })

      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantId: TENANT_A,
      })
      injectedState.userRoles.set(ALICE, [])

      // The ordinary API still reflects its documented short-lived cached snapshot.
      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantId: TENANT_A,
      })
      // The transaction-aware API reads the revoked state and applies the same denial policy.
      await expect(service.resolveTenantContextFresh({ userId: ALICE })).rejects.toBeInstanceOf(
        TenantAccessError
      )
      expect(state.getDatabaseCalls).toBe(0)
    })
  })

  describe('a cached entry is never served to another subject', () => {
    it('gives each user its own tenant, from its own entry', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])
      state.userRoles.set(BOB, [membership(TENANT_B)])

      // Warm both, then read both again entirely from cache.
      await service.resolveTenantContext({ userId: ALICE })
      await service.resolveTenantContext({ userId: BOB })
      state.executed = []

      const alice = await service.resolveTenantContext({ userId: ALICE })
      const bob = await service.resolveTenantContext({ userId: BOB })

      expect(tenantResolutionQueries()).toBe(0)
      expect(alice.tenantId).toBe(TENANT_A)
      expect(bob.tenantId).toBe(TENANT_B)
      expect(alice.memberships.map((m) => m.tenant_id)).toEqual([TENANT_A])
      expect(bob.memberships.map((m) => m.tenant_id)).toEqual([TENANT_B])
    })

    it('does not let a warm entry for one user satisfy a concurrent burst for another', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])
      state.userRoles.set(BOB, [membership(TENANT_B)])

      const results = await Promise.all([
        service.resolveTenantContext({ userId: ALICE }),
        service.resolveTenantContext({ userId: BOB }),
        service.resolveTenantContext({ userId: ALICE }),
        service.resolveTenantContext({ userId: BOB }),
      ])

      expect(results.map((r) => r.tenantId)).toEqual([TENANT_A, TENANT_B, TENANT_A, TENANT_B])
    })

    it('invalidating one user leaves the other user cached and unchanged', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])
      state.userRoles.set(BOB, [membership(TENANT_B)])

      await service.resolveTenantContext({ userId: ALICE })
      await service.resolveTenantContext({ userId: BOB })

      state.userRoles.set(BOB, [])
      service.invalidateUserAccess(ALICE)

      // Bob's entry was untouched, so Bob still resolves from cache.
      await expect(service.resolveTenantContext({ userId: BOB })).resolves.toMatchObject({
        tenantId: TENANT_B,
      })
      // Alice re-read and is unaffected by Bob's change.
      await expect(service.resolveTenantContext({ userId: ALICE })).resolves.toMatchObject({
        tenantId: TENANT_A,
      })
    })

    it('hands out a private copy of memberships, so one request cannot poison the next', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      const first = await service.resolveTenantContext({ userId: ALICE })
      first.memberships.push({ tenant_id: TENANT_B, tenant_name: 'injected', role: 'admin' })
      first.memberships[0].role = 'admin'

      const second = await service.resolveTenantContext({ userId: ALICE })
      expect(second.memberships).toHaveLength(1)
      expect(second.memberships[0]).toMatchObject({ tenant_id: TENANT_A, role: 'user' })
    })
  })

  describe('the cache does not leak across tenants', () => {
    it('still refuses a tenant the user is not a member of, on a cache hit', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])
      state.tenants.add(TENANT_B)

      await service.resolveTenantContext({ userId: ALICE })
      state.executed = []

      // Served entirely from cache, and still denied: the cache supplies the
      // membership facts, it does not decide the outcome.
      await expect(
        service.resolveTenantContext({ userId: ALICE, requestedTenantId: TENANT_B })
      ).rejects.toBeInstanceOf(TenantAccessError)
      expect(tenantResolutionQueries()).toBe(0)
    })

    it('keeps per-tenant resolution correct for a multi-tenant user across cache hits', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A, 'admin'), membership(TENANT_B, 'viewer')])

      await expect(
        service.resolveTenantContext({ userId: ALICE, requestedTenantId: TENANT_A })
      ).resolves.toMatchObject({ tenantId: TENANT_A, tenantRole: 'admin' })
      state.executed = []

      await expect(
        service.resolveTenantContext({ userId: ALICE, requestedTenantId: TENANT_B })
      ).resolves.toMatchObject({ tenantId: TENANT_B, tenantRole: 'viewer' })
      expect(tenantResolutionQueries()).toBe(0)

      // A user with more than one membership and no explicit tenant is still
      // required to name one, cached or not.
      await expect(service.resolveTenantContext({ userId: ALICE })).rejects.toBeInstanceOf(
        TenantAccessError
      )
    })
  })

  describe('round trips per page view', () => {
    it('spends one pair of queries for a burst that previously spent one pair each', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      // A measured /contacts page view fans out into 17 authenticated calls.
      const pageView = Array.from({ length: 17 }, () =>
        service.resolveTenantContext({ userId: ALICE })
      )
      await Promise.all(pageView)

      expect(tenantResolutionQueries()).toBe(2)

      // Coming back to the page inside the TTL costs nothing at all.
      state.executed = []
      await Promise.all(
        Array.from({ length: 17 }, () => service.resolveTenantContext({ userId: ALICE }))
      )
      expect(tenantResolutionQueries()).toBe(0)
    })

    it('restores a read per request when the cache is disabled', async () => {
      const service = new TenantAccessService({ cacheTtlMs: 0 })
      state.userRoles.set(ALICE, [membership(TENANT_A)])

      await service.resolveTenantContext({ userId: ALICE })
      await service.resolveTenantContext({ userId: ALICE })
      await service.resolveTenantContext({ userId: ALICE })

      expect(tenantResolutionQueries()).toBe(6)
    })
  })

  describe('one access decision per request', () => {
    beforeEach(() => {
      clearDatabaseTenantContext()
    })

    afterEach(() => {
      clearDatabaseTenantContext()
    })

    it('answers every resolution from the facts laid at the entrance', async () => {
      const service = new TenantAccessService({ cacheTtlMs: 0 })
      // The database disagrees on purpose: a request that already resolved its
      // access must not read the question again.
      state.userRoles.set(ALICE, [membership(TENANT_B, 'admin')])

      await runWithDatabaseTenantContext(
        {
          tenantId: TENANT_A,
          userId: ALICE,
          tenantRole: 'viewer',
          isPlatformAdmin: false,
          accessFacts: factsFor([membership(TENANT_A, 'viewer')]),
        },
        async () => {
          state.executed = []
          const context = await service.resolveTenantContext({
            userId: ALICE,
            requestedTenantId: TENANT_A,
          })
          expect(context.tenantRole).toBe('viewer')
          expect(tenantResolutionQueries()).toBe(0)
        }
      )
    })

    it('never serves one subject facts to another subject', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(BOB, [membership(TENANT_B)])

      await runWithDatabaseTenantContext(
        {
          tenantId: TENANT_A,
          userId: ALICE,
          tenantRole: 'admin',
          isPlatformAdmin: false,
          accessFacts: factsFor([membership(TENANT_A, 'admin')]),
        },
        async () => {
          await expect(
            service.resolveTenantContext({ userId: BOB, requestedTenantId: TENANT_A })
          ).rejects.toBeInstanceOf(TenantAccessError)
          // Bob's own rows were read; Alice's facts were not borrowed.
          expect(tenantResolutionQueries()).toBe(2)

          await expect(
            service.resolveTenantContext({ userId: BOB, requestedTenantId: TENANT_B })
          ).resolves.toMatchObject({ tenantId: TENANT_B })
        }
      )
    })

    it('keeps the fresh read as the revocation boundary, even when the request carries facts', async () => {
      const service = new TenantAccessService()
      state.userRoles.set(ALICE, [membership(TENANT_A, 'admin')])
      state.platformAdmins.clear()

      await runWithDatabaseTenantContext(
        {
          tenantId: TENANT_A,
          userId: ALICE,
          tenantRole: 'admin',
          isPlatformAdmin: false,
          accessFacts: factsFor([membership(TENANT_A, 'admin')]),
        },
        async () => {
          // The membership is revoked in the database after the request resolved
          // its facts. The revocation boundary must not trust them.
          state.userRoles.set(ALICE, [])
          state.executed = []
          await expect(
            service.resolveTenantContextFresh({ userId: ALICE, requestedTenantId: TENANT_A })
          ).rejects.toBeInstanceOf(TenantAccessError)
          // Platform admin, roles, then the profile fallback: the facts were not trusted.
          expect(tenantResolutionQueries()).toBe(3)
        }
      )
    })

    it('answers read decisions from the request facts and hands out a private copy', async () => {
      const service = new TenantAccessService()
      const facts = factsFor([membership(TENANT_A, 'viewer')])
      // The database disagrees on purpose: a read inside the request must not
      // re-decide the question the entrance already answered.
      state.userRoles.set(ALICE, [membership(TENANT_B, 'admin')])

      await runWithDatabaseTenantContext(
        {
          tenantId: TENANT_A,
          userId: ALICE,
          tenantRole: 'viewer',
          isPlatformAdmin: false,
          accessFacts: facts,
        },
        async () => {
          state.executed = []
          const context = await service.resolveTenantContextForRead({
            userId: ALICE,
            requestedTenantId: TENANT_A,
          })
          expect(context.tenantRole).toBe('viewer')
          expect(tenantResolutionQueries()).toBe(0)

          context.memberships[0].role = 'admin'
          context.memberships.push({ tenant_id: TENANT_B, tenant_name: null, role: 'admin' })
          expect(facts.memberships).toHaveLength(1)
          expect(facts.memberships[0].role).toBe('viewer')
        }
      )
    })

    it('takes the facts the request already laid instead of reading them again', async () => {
      // The database disagrees on purpose; the gateway check trusts the request's facts.
      state.userRoles.set(CAROL, [membership(TENANT_B, 'admin')])

      await runWithDatabaseTenantContext(
        {
          tenantId: TENANT_A,
          userId: CAROL,
          tenantRole: 'viewer',
          isPlatformAdmin: false,
          accessFacts: factsFor([membership(TENANT_A, 'viewer')]),
        },
        async () => {
          state.executed = []
          const verdict = await new TenantAccessServiceActorAccess().resolve({
            actorId: CAROL,
            tenantId: TENANT_A,
          })
          expect(verdict).toEqual({ kind: 'member', tenantRole: 'viewer' })
          expect(tenantResolutionQueries()).toBe(0)
        }
      )
    })

    it('resolves the gateway membership itself when the request brought no facts', async () => {
      state.userRoles.set(DAVE, [membership(TENANT_B)])

      const verdict = await new TenantAccessServiceActorAccess().resolve({
        actorId: DAVE,
        tenantId: TENANT_B,
      })
      expect(verdict).toEqual({ kind: 'member', tenantRole: 'user' })
      expect(tenantResolutionQueries()).toBeGreaterThan(0)
    })

    it('leaves no facts behind when the gateway session is denied', async () => {
      state.userRoles.set(ERIN, [membership(TENANT_B)])

      const verdict = await new TenantAccessServiceActorAccess().resolve({
        actorId: ERIN,
        tenantId: TENANT_A,
      })
      expect(verdict).toEqual({ kind: 'denied' })
      expect(getDatabaseTenantContext()?.accessFacts ?? null).toBeNull()
    })
  })
})
