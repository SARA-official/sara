import { describe, expect, it } from 'vitest'

import {
  RedisLeasedSemaphoreAuthority,
  WORKPLANNER_POOL_ACQUIRE_LUA,
  WORKPLANNER_POOL_RELEASE_LUA,
  WORKPLANNER_POOL_RENEW_LUA,
  type WorkPlannerSemaphoreRedis,
} from './RedisLeasedSemaphoreAuthority'

class DeterministicRedis implements WorkPlannerSemaphoreRedis {
  private readonly sets = new Map<string, Map<string, number>>()
  private readonly leases = new Map<string, Map<string, string>>()

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    expect(numberOfKeys).toBe(3)
    const [globalKey, tenantKey, leaseKey] = args.slice(0, 3).map(String)
    const values = args.slice(3)
    const global = this.set(globalKey)
    const tenant = this.set(tenantKey)
    const leases = this.leaseMap(leaseKey)

    if (script.includes('workplanner_pool_acquire_v1')) {
      const [now, expires, token, globalLimit, tenantLimit] = values
      this.expire(global, leases, Number(now))
      this.expire(tenant, leases, Number(now))
      if (global.size >= Number(globalLimit) || tenant.size >= Number(tenantLimit)) {
        const candidates = [
          ...(global.size >= Number(globalLimit) ? global.values() : []),
          ...(tenant.size >= Number(tenantLimit) ? tenant.values() : []),
        ]
        return [0, Math.max(1, Math.min(...candidates) - Number(now))]
      }
      global.set(String(token), Number(expires))
      tenant.set(String(token), Number(expires))
      leases.set(String(token), tenantKey)
      return [1, Number(expires)]
    }

    if (script.includes('workplanner_pool_renew_v1')) {
      const [now, expires, token] = values
      if (
        leases.get(String(token)) !== tenantKey ||
        (global.get(String(token)) ?? 0) <= Number(now) ||
        !tenant.has(String(token))
      ) {
        return 0
      }
      global.set(String(token), Number(expires))
      tenant.set(String(token), Number(expires))
      return 1
    }

    if (script.includes('workplanner_pool_release_v1')) {
      const token = String(values[0])
      const ownedTenant = leases.get(token)
      if (!ownedTenant) return 2
      if (ownedTenant !== tenantKey) return 0
      global.delete(token)
      tenant.delete(token)
      leases.delete(token)
      return 1
    }
    throw new Error('Unknown Lua contract')
  }

  private set(key: string): Map<string, number> {
    const existing = this.sets.get(key)
    if (existing) return existing
    const created = new Map<string, number>()
    this.sets.set(key, created)
    return created
  }

  private leaseMap(key: string): Map<string, string> {
    const existing = this.leases.get(key)
    if (existing) return existing
    const created = new Map<string, string>()
    this.leases.set(key, created)
    return created
  }

  private expire(set: Map<string, number>, leases: Map<string, string>, now: number): void {
    for (const [token, expires] of set) {
      if (expires <= now) {
        set.delete(token)
        leases.delete(token)
      }
    }
  }
}

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'

describe('RedisLeasedSemaphoreAuthority', () => {
  it('uses atomic Lua contracts for acquire, renew, and release', () => {
    expect(WORKPLANNER_POOL_ACQUIRE_LUA).toContain("redis.call('ZADD'")
    expect(WORKPLANNER_POOL_ACQUIRE_LUA).toContain("redis.call('ZCARD'")
    expect(WORKPLANNER_POOL_ACQUIRE_LUA).toContain("redis.call('ZREVRANGE'")
    expect(WORKPLANNER_POOL_RENEW_LUA).toContain("redis.call('ZSCORE'")
    expect(WORKPLANNER_POOL_RENEW_LUA).toContain('tonumber(tenant_expiry) <= now')
    expect(WORKPLANNER_POOL_RELEASE_LUA).toContain("redis.call('HGET'")
  })

  it('enforces the global ceiling across tenants', async () => {
    const authority = authorityWithTokens(['one', 'two', 'three'])
    expect(await acquire(authority, tenantA, { global: 2, perTenant: 2 })).toMatchObject({
      status: 'acquired',
    })
    expect(await acquire(authority, tenantB, { global: 2, perTenant: 2 })).toMatchObject({
      status: 'acquired',
    })
    expect(await acquire(authority, tenantB, { global: 2, perTenant: 2 })).toMatchObject({
      status: 'deferred',
    })
  })

  it('enforces per-tenant fairness below the global ceiling', async () => {
    const authority = authorityWithTokens(['one', 'two', 'three'])
    expect(await acquire(authority, tenantA, { global: 3, perTenant: 1 })).toMatchObject({
      status: 'acquired',
    })
    expect(await acquire(authority, tenantA, { global: 3, perTenant: 1 })).toMatchObject({
      status: 'deferred',
    })
    expect(await acquire(authority, tenantB, { global: 3, perTenant: 1 })).toMatchObject({
      status: 'acquired',
    })
  })

  it('renews owned leases and expires stale leases', async () => {
    let now = 1_000
    const redis = new DeterministicRedis()
    const authority = new RedisLeasedSemaphoreAuthority(redis, {
      now: () => now,
      newToken: () => 'renewed',
    })
    const first = await acquire(authority, tenantA, { global: 1, perTenant: 1 }, 100)
    if (first.status !== 'acquired') throw new Error('Expected acquired lease')
    now = 1_050
    expect(await authority.renew(first.lease, 200)).toBe(true)
    now = 1_200
    expect(
      await acquire(
        new RedisLeasedSemaphoreAuthority(redis, {
          now: () => now,
          newToken: () => 'blocked',
        }),
        tenantB,
        { global: 1, perTenant: 1 },
        100
      )
    ).toMatchObject({ status: 'deferred' })
    now = 1_251
    expect(
      await acquire(
        new RedisLeasedSemaphoreAuthority(redis, {
          now: () => now,
          newToken: () => 'after-expiry',
        }),
        tenantB,
        { global: 1, perTenant: 1 },
        100
      )
    ).toMatchObject({ status: 'acquired' })
  })

  it('releases idempotently and a wrong token cannot release another lease', async () => {
    const authority = authorityWithTokens(['owned', 'replacement'])
    const first = await acquire(authority, tenantA, { global: 1, perTenant: 1 })
    if (first.status !== 'acquired') throw new Error('Expected acquired lease')
    expect(
      await authority.release({
        ...first.lease,
        token: 'wrong',
      })
    ).toBe('already_released')
    expect(await acquire(authority, tenantB, { global: 1, perTenant: 1 })).toMatchObject({
      status: 'deferred',
    })
    expect(await authority.release(first.lease)).toBe('released')
    expect(await authority.release(first.lease)).toBe('already_released')
  })

  it('isolates authority keys by runtime environment', async () => {
    const authority = authorityWithTokens(['dev', 'production'])
    expect(await acquire(authority, tenantA, { global: 1, perTenant: 1 })).toMatchObject({
      status: 'acquired',
    })
    expect(
      await authority.acquire({
        runtimeEnvironment: 'production',
        logicalPool: 'database',
        tenantId: tenantA,
        limits: { global: 1, perTenant: 1 },
        ttlMs: 1_000,
      })
    ).toMatchObject({ status: 'acquired' })
  })
})

function authorityWithTokens(tokens: string[]): RedisLeasedSemaphoreAuthority {
  return new RedisLeasedSemaphoreAuthority(new DeterministicRedis(), {
    now: () => 1_000,
    newToken: () => tokens.shift() ?? 'fallback',
  })
}

function acquire(
  authority: RedisLeasedSemaphoreAuthority,
  tenantId: string,
  limits: { global: number; perTenant: number },
  ttlMs = 1_000
) {
  return authority.acquire({
    runtimeEnvironment: 'dev',
    logicalPool: 'database',
    tenantId,
    limits,
    ttlMs,
  })
}
