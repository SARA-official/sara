import { describe, expect, it, vi } from 'vitest'

import {
  ProviderCapacityAdmission,
  PROVIDER_CAPACITY_ACQUIRE_LUA,
  PROVIDER_CAPACITY_RELEASE_LUA,
  PROVIDER_CAPACITY_RENEW_LUA,
  type ProviderCapacityAdmissionRequest,
  type ProviderCapacityRedis,
} from './ProviderCapacityAdmission'

class SharedRedis implements ProviderCapacityRedis {
  readonly total = new Map<string, Map<string, number>>()
  readonly background = new Map<string, Map<string, number>>()
  fail = false
  calls = 0

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown> {
    this.calls += 1
    if (this.fail) throw new Error('Redis unavailable; api_key=provider-secret')
    if (numberOfKeys !== 2) throw new Error('Expected two Redis keys in one hash slot.')

    const totalKey = String(args[0])
    const backgroundKey = String(args[1])
    const total = this.set(this.total, totalKey)
    const background = this.set(this.background, backgroundKey)

    if (script.includes('sara_provider_capacity_acquire_v1')) {
      const [nowValue, expiresValue, tokenValue, totalLimitValue, backgroundLimitValue, laneValue] =
        args.slice(2)
      const now = Number(nowValue)
      const expiresAt = Number(expiresValue)
      const token = String(tokenValue)
      const totalLimit = Number(totalLimitValue)
      const backgroundLimit = Number(backgroundLimitValue)
      const lane = String(laneValue)
      this.prune(total, now)
      this.prune(background, now)

      if (
        total.size >= totalLimit ||
        (lane === 'background' && background.size >= backgroundLimit)
      ) {
        const earliest = [
          ...(total.size >= totalLimit ? [...total.values()] : []),
          ...(lane === 'background' && background.size >= backgroundLimit
            ? [...background.values()]
            : []),
        ].reduce((minimum, value) => Math.min(minimum, value), expiresAt)
        return [0, Math.max(1, earliest - now)]
      }

      total.set(token, expiresAt)
      if (lane === 'background') background.set(token, expiresAt)
      return [1, expiresAt]
    }

    if (script.includes('sara_provider_capacity_renew_v1')) {
      const ttl = Number(args[2]), token = String(args[3]), now = Date.now()
      const expires = total.get(token)
      if (expires === undefined || expires <= now) return 0
      total.set(token, now + ttl)
      if (background.has(token)) background.set(token, now + ttl)
      return 1
    }

    if (script.includes('sara_provider_capacity_release_v1')) {
      const token = String(args[2])
      total.delete(token)
      background.delete(token)
      return 1
    }

    throw new Error('Unknown provider capacity Lua contract.')
  }

  private set(store: Map<string, Map<string, number>>, key: string): Map<string, number> {
    const current = store.get(key)
    if (current) return current
    const created = new Map<string, number>()
    store.set(key, created)
    return created
  }

  private prune(leases: Map<string, number>, now: number): void {
    for (const [token, expiresAt] of leases) {
      if (expiresAt <= now) leases.delete(token)
    }
  }
}

const baseRequest: ProviderCapacityAdmissionRequest = {
  runtimeEnvironment: 'dev',
  tenantId: 'tenant-a',
  provider: 'openai',
  lane: 'foreground',
  maxWaitMs: 0,
  leaseTtlMs: 5_000,
}

function admission(
  redis: ProviderCapacityRedis,
  input: {
    limits?: { total: number; background: number }
    now?: () => number
    sleep?: (milliseconds: number) => Promise<void>
    newToken?: () => string
    onWarning?: (message: string) => void
  } = {}
): ProviderCapacityAdmission {
  return new ProviderCapacityAdmission({
    redis,
    limits: input.limits,
    now: input.now,
    sleep: input.sleep,
    newToken: input.newToken ?? (() => `token-${++tokenSequence}`),
    onWarning: input.onWarning,
  })
}

let tokenSequence = 0

describe('ProviderCapacityAdmission', () => {
  it('shares atomic leases across instances and releases idempotently', async () => {
    const redis = new SharedRedis()
    const first = admission(redis, { limits: { total: 1, background: 1 } })
    const second = admission(redis, { limits: { total: 1, background: 1 } })
    const held = await first.acquire(baseRequest)

    expect(held).toMatchObject({ admitted: true, bypassed: false })
    await expect(second.acquire(baseRequest)).resolves.toMatchObject({
      admitted: false,
      bypassed: false,
    })

    await held.release()
    const callsAfterRelease = redis.calls
    await held.release()
    expect(redis.calls).toBe(callsAfterRelease)
    await expect(second.acquire(baseRequest)).resolves.toMatchObject({ admitted: true })
  })

  it('lets foreground use the reserved slots while background stays at its separate ceiling', async () => {
    const redis = new SharedRedis()
    const authority = admission(redis)
    const backgroundRequest = { ...baseRequest, lane: 'background' as const }

    const backgroundOne = await authority.acquire(backgroundRequest)
    const backgroundTwo = await authority.acquire(backgroundRequest)
    const backgroundThree = await authority.acquire(backgroundRequest)
    const foregroundOne = await authority.acquire(baseRequest)
    const foregroundTwo = await authority.acquire(baseRequest)
    const foregroundThree = await authority.acquire(baseRequest)

    expect(backgroundOne).toMatchObject({ admitted: true })
    expect(backgroundTwo).toMatchObject({ admitted: true })
    expect(backgroundThree).toMatchObject({ admitted: false, bypassed: false })
    expect(foregroundOne).toMatchObject({ admitted: true })
    expect(foregroundTwo).toMatchObject({ admitted: true })
    expect(foregroundThree).toMatchObject({ admitted: false, bypassed: false })
  })

  it('raises only the total of a scope, never its background ceiling', async () => {
    const redis = new SharedRedis()
    const gate = admission(redis, { limits: { total: 8, background: 2 } })
    const take = (lane: 'foreground' | 'background', minimumTotal?: number) =>
      gate.acquire({ ...baseRequest, lane, maxWaitMs: 0, ...(minimumTotal ? { minimumTotal } : {}) })
    const admitted = async (count: number, ...args: Parameters<typeof take>) =>
      (await Promise.all(Array.from({ length: count }, () => take(...args)))).filter(slot => slot.admitted).length
    expect(await admitted(3, 'background', 12)).toBe(2)
    expect(await admitted(12, 'foreground', 12)).toBe(10)
    expect(await admitted(1, 'foreground')).toBe(0)
  })

  it('isolates capacity by runtime environment, tenant, and provider', async () => {
    const redis = new SharedRedis()
    const authority = admission(redis, { limits: { total: 1, background: 1 } })
    const held = await authority.acquire(baseRequest)

    await expect(authority.acquire(baseRequest)).resolves.toMatchObject({ admitted: false })
    await expect(
      authority.acquire({ ...baseRequest, tenantId: 'tenant-b' })
    ).resolves.toMatchObject({ admitted: true })
    await expect(
      authority.acquire({ ...baseRequest, runtimeEnvironment: 'production' })
    ).resolves.toMatchObject({ admitted: true })
    await expect(
      authority.acquire({ ...baseRequest, provider: 'anthropic' })
    ).resolves.toMatchObject({ admitted: true })

    await held.release()
  })

  it('waits in bounded intervals for a released slot without bypassing on contention', async () => {
    const redis = new SharedRedis()
    let now = 1_000
    let sleepCalls = 0
    const holder = admission(redis, {
      limits: { total: 1, background: 1 },
      now: () => now,
    })
    const held = await holder.acquire({ ...baseRequest, leaseTtlMs: 10_000 })
    const waiter = admission(redis, {
      limits: { total: 1, background: 1 },
      now: () => now,
      sleep: async (milliseconds) => {
        sleepCalls += 1
        now += milliseconds
        if (sleepCalls === 1) await held.release()
      },
    })

    const result = await waiter.acquire({ ...baseRequest, maxWaitMs: 1_500 })
    expect(result).toMatchObject({ admitted: true, bypassed: false, waitMs: 1_000 })
    expect(sleepCalls).toBe(1)
  })

  it('returns non-bypassed deferral at the wait deadline and prunes expired leases', async () => {
    const redis = new SharedRedis()
    let now = 1_000
    const authority = admission(redis, {
      limits: { total: 1, background: 1 },
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds
      },
    })
    await authority.acquire({ ...baseRequest, leaseTtlMs: 10_000 })

    const deferred = await authority.acquire({ ...baseRequest, maxWaitMs: 1_500 })
    expect(deferred).toMatchObject({ admitted: false, bypassed: false, waitMs: 1_500 })

    now += 9_501
    await expect(authority.acquire(baseRequest)).resolves.toMatchObject({ admitted: true })
  })

  it('fails open on Redis errors with a sanitized process-wide rate-limited warning', async () => {
    const redis = new SharedRedis()
    redis.fail = true
    const warnings: string[] = []
    const authority = admission(redis, { onWarning: (message) => warnings.push(message) })

    const first = await authority.acquire({
      ...baseRequest,
      provider: 'https://provider.example/private?api_key=provider-secret',
    })
    const second = await authority.acquire(baseRequest)
    const otherWarnings: string[] = []
    const anotherInstance = admission(redis, {
      onWarning: (message) => otherWarnings.push(message),
    })
    const third = await anotherInstance.acquire(baseRequest)

    expect(first).toMatchObject({ admitted: true, bypassed: true })
    expect(second).toMatchObject({ admitted: true, bypassed: true })
    expect(third).toMatchObject({ admitted: true, bypassed: true })
    expect(warnings).toHaveLength(1)
    expect(otherWarnings).toEqual([])
    const warning = warnings[0] ?? ''
    expect(warning).not.toContain('provider.example')
    expect(warning).not.toContain('provider-secret')
    expect(warning).toContain('Redis is unavailable')
  })

  it('uses one atomic acquire/release Lua contract over two same-scope keys', async () => {
    expect(PROVIDER_CAPACITY_ACQUIRE_LUA).toContain("redis.call('ZREMRANGEBYSCORE'")
    expect(PROVIDER_CAPACITY_ACQUIRE_LUA).toContain("redis.call('ZCARD'")
    expect(PROVIDER_CAPACITY_RELEASE_LUA).toContain("redis.call('ZREM'")
  })

  it('releases a late Redis grant after the command timeout has already failed open', async () => {
    class LateRedis implements ProviderCapacityRedis {
      releaseCalls = 0
      private resolveAcquire?: (value: unknown) => void

      eval(script: string): Promise<unknown> {
        if (script.includes('sara_provider_capacity_acquire_v1')) {
          return new Promise((resolve) => {
            this.resolveAcquire = resolve
          })
        }
        if (script.includes('sara_provider_capacity_release_v1')) {
          this.releaseCalls += 1
          return Promise.resolve(1)
        }
        return Promise.reject(new Error('Unknown provider capacity Lua contract.'))
      }

      grantLateLease(): void {
        this.resolveAcquire?.([1, 5_000])
      }
    }

    const redis = new LateRedis()
    const authority = admission(redis)
    vi.useFakeTimers()
    try {
      const pending = authority.acquire(baseRequest)
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(pending).resolves.toMatchObject({ admitted: true, bypassed: true })

      redis.grantLateLease()
      await Promise.resolve()
      expect(redis.releaseCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds a never-settling release command and handles a late Redis rejection', async () => {
    class NeverReleaseRedis implements ProviderCapacityRedis {
      releaseCalls = 0
      private rejectRelease?: (error: unknown) => void

      eval(script: string): Promise<unknown> {
        if (script.includes('sara_provider_capacity_acquire_v1')) {
          return Promise.resolve([1, 5_000])
        }
        if (script.includes('sara_provider_capacity_release_v1')) {
          this.releaseCalls += 1
          return new Promise((_, reject) => {
            this.rejectRelease = reject
          })
        }
        return Promise.reject(new Error('Unknown provider capacity Lua contract.'))
      }

      rejectLateRelease(): void {
        this.rejectRelease?.(new Error('Redis late failure; api_key=private-secret'))
      }
    }

    const redis = new NeverReleaseRedis()
    const warnings: string[] = []
    const authority = admission(redis, { onWarning: (message) => warnings.push(message) })
    vi.useFakeTimers()
    try {
      const lease = await authority.acquire(baseRequest)
      const release = lease.release()
      const repeatedRelease = lease.release()
      expect(repeatedRelease).toBe(release)

      await vi.advanceTimersByTimeAsync(1_000)
      await expect(release).resolves.toBeUndefined()
      expect(redis.releaseCalls).toBe(1)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('lease release failed or timed out')
      expect(warnings[0]).not.toContain('private-secret')

      redis.rejectLateRelease()
      await Promise.resolve()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('provider capacity owner heartbeat', () => {
  it('retains the same slot beyond its original crash TTL, then releases without resurrection', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const redis = new SharedRedis()
    const gate = admission(redis, { limits: { total: 1, background: 1 } })
    let held: Awaited<ReturnType<typeof gate.acquire>> | undefined
    try {
      held = await gate.acquire({ ...baseRequest, leaseTtlMs: 300 })
      await vi.advanceTimersByTimeAsync(700)
      expect(await gate.acquire({ ...baseRequest, leaseTtlMs: 300 })).toMatchObject({ admitted: false })
      await held.release()
      const callsAfterRelease = redis.calls
      await vi.advanceTimersByTimeAsync(600)
      expect(redis.calls).toBe(callsAfterRelease)
      const replacement = await gate.acquire({ ...baseRequest, leaseTtlMs: 300 })
      expect(replacement.admitted).toBe(true)
      await replacement.release()
    } finally {
      await held?.release()
      vi.useRealTimers()
    }
  })

  it('does not resurrect a missing or expired token', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const redis = new SharedRedis()
    try {
      await redis.eval(PROVIDER_CAPACITY_ACQUIRE_LUA, 2, 'all', 'background', 1000, 1100, 'old', 1, 1, 'background')
      vi.setSystemTime(1200)
      expect(await redis.eval(PROVIDER_CAPACITY_RENEW_LUA, 2, 'all', 'background', 100, 'old')).toBe(0)
      await redis.eval(PROVIDER_CAPACITY_RELEASE_LUA, 2, 'all', 'background', 'old')
      expect(await redis.eval(PROVIDER_CAPACITY_RENEW_LUA, 2, 'all', 'background', 100, 'old')).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
