import { randomUUID } from 'node:crypto'

import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
import type { WorkPlannerLogicalPool, WorkPlannerPoolLimit } from './WorkPlannerPoolSettings'

export const WORKPLANNER_POOL_ACQUIRE_LUA = `
-- workplanner_pool_acquire_v1
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local token = ARGV[3]
local global_limit = tonumber(ARGV[4])
local tenant_limit = tonumber(ARGV[5])

local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now)
for _, expired_token in ipairs(expired) do
  local tenant_key = redis.call('HGET', KEYS[3], expired_token)
  if tenant_key then redis.call('ZREM', tenant_key, expired_token) end
  redis.call('HDEL', KEYS[3], expired_token)
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)

local global_count = redis.call('ZCARD', KEYS[1])
local tenant_count = redis.call('ZCARD', KEYS[2])
if global_count >= global_limit or tenant_count >= tenant_limit then
  local retry_at = expires
  if global_count >= global_limit then
    local item = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    if item[2] then retry_at = math.min(retry_at, tonumber(item[2])) end
  end
  if tenant_count >= tenant_limit then
    local item = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
    if item[2] then retry_at = math.min(retry_at, tonumber(item[2])) end
  end
  return {0, math.max(1, retry_at - now)}
end

redis.call('ZADD', KEYS[1], expires, token)
redis.call('ZADD', KEYS[2], expires, token)
redis.call('HSET', KEYS[3], token, KEYS[2])
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local latest_expiry = expires
if latest[2] then latest_expiry = math.max(latest_expiry, tonumber(latest[2])) end
local key_ttl = math.max(1000, (latest_expiry - now) * 2)
redis.call('PEXPIRE', KEYS[1], key_ttl)
redis.call('PEXPIRE', KEYS[2], key_ttl)
redis.call('PEXPIRE', KEYS[3], key_ttl)
return {1, expires}
`

export const WORKPLANNER_POOL_RENEW_LUA = `
-- workplanner_pool_renew_v1
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local token = ARGV[3]
local tenant_key = redis.call('HGET', KEYS[3], token)
if not tenant_key or tenant_key ~= KEYS[2] then return 0 end
local global_expiry = redis.call('ZSCORE', KEYS[1], token)
local tenant_expiry = redis.call('ZSCORE', KEYS[2], token)
if not global_expiry or not tenant_expiry or
   tonumber(global_expiry) <= now or tonumber(tenant_expiry) <= now then
  redis.call('ZREM', KEYS[1], token)
  redis.call('ZREM', KEYS[2], token)
  redis.call('HDEL', KEYS[3], token)
  return 0
end
redis.call('ZADD', KEYS[1], expires, token)
redis.call('ZADD', KEYS[2], expires, token)
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local latest_expiry = expires
if latest[2] then latest_expiry = math.max(latest_expiry, tonumber(latest[2])) end
local key_ttl = math.max(1000, (latest_expiry - now) * 2)
redis.call('PEXPIRE', KEYS[1], key_ttl)
redis.call('PEXPIRE', KEYS[2], key_ttl)
redis.call('PEXPIRE', KEYS[3], key_ttl)
return 1
`

export const WORKPLANNER_POOL_RELEASE_LUA = `
-- workplanner_pool_release_v1
local token = ARGV[1]
local tenant_key = redis.call('HGET', KEYS[3], token)
if not tenant_key then return 2 end
if tenant_key ~= KEYS[2] then return 0 end
redis.call('ZREM', KEYS[1], token)
redis.call('ZREM', KEYS[2], token)
redis.call('HDEL', KEYS[3], token)
return 1
`

export interface WorkPlannerSemaphoreRedis {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>
}

export interface WorkPlannerPoolLease {
  token: string
  tenantId: string
  runtimeEnvironment: RuntimeEnvironment
  logicalPool: WorkPlannerLogicalPool
  expiresAtMs: number
}

export type WorkPlannerPoolAcquireResult =
  | { status: 'acquired'; lease: WorkPlannerPoolLease }
  | { status: 'deferred'; retryAfterMs: number }

function resultArray(value: unknown): [number, number] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error('Redis returned an invalid WorkPlanner semaphore result.')
  }
  const first = Number(value[0])
  const second = Number(value[1])
  if (!Number.isFinite(first) || !Number.isFinite(second)) {
    throw new Error('Redis returned a non-numeric WorkPlanner semaphore result.')
  }
  return [first, second]
}

export function workPlannerSemaphoreKeys(input: {
  runtimeEnvironment: RuntimeEnvironment
  logicalPool: WorkPlannerLogicalPool
  tenantId: string
}): [string, string, string] {
  const tag = `{${input.runtimeEnvironment}:${input.logicalPool}}`
  return [
    `sara:workplanner:pool:${tag}:global`,
    `sara:workplanner:pool:${tag}:tenant:${input.tenantId}`,
    `sara:workplanner:pool:${tag}:leases`,
  ]
}

export class RedisLeasedSemaphoreAuthority {
  constructor(
    private readonly redis: WorkPlannerSemaphoreRedis,
    private readonly dependencies: {
      now?: () => number
      newToken?: () => string
    } = {}
  ) {}

  async acquire(input: {
    runtimeEnvironment: RuntimeEnvironment
    logicalPool: WorkPlannerLogicalPool
    tenantId: string
    limits: WorkPlannerPoolLimit
    ttlMs: number
  }): Promise<WorkPlannerPoolAcquireResult> {
    const now = this.dependencies.now?.() ?? Date.now()
    const expiresAtMs = now + input.ttlMs
    const token = this.dependencies.newToken?.() ?? randomUUID()
    const keys = workPlannerSemaphoreKeys(input)
    const [acquired, value] = resultArray(
      await this.redis.eval(
        WORKPLANNER_POOL_ACQUIRE_LUA,
        keys.length,
        ...keys,
        now,
        expiresAtMs,
        token,
        input.limits.global,
        input.limits.perTenant
      )
    )
    if (acquired !== 1) {
      return { status: 'deferred', retryAfterMs: Math.max(1, Math.ceil(value)) }
    }
    return {
      status: 'acquired',
      lease: {
        token,
        tenantId: input.tenantId,
        runtimeEnvironment: input.runtimeEnvironment,
        logicalPool: input.logicalPool,
        expiresAtMs: value,
      },
    }
  }

  async renew(lease: WorkPlannerPoolLease, ttlMs: number): Promise<boolean> {
    const now = this.dependencies.now?.() ?? Date.now()
    const expiresAtMs = now + ttlMs
    const keys = workPlannerSemaphoreKeys(lease)
    const renewed = Number(
      await this.redis.eval(
        WORKPLANNER_POOL_RENEW_LUA,
        keys.length,
        ...keys,
        now,
        expiresAtMs,
        lease.token
      )
    )
    if (renewed === 1) lease.expiresAtMs = expiresAtMs
    return renewed === 1
  }

  async release(
    lease: WorkPlannerPoolLease
  ): Promise<'released' | 'already_released' | 'wrong_token'> {
    const keys = workPlannerSemaphoreKeys(lease)
    const released = Number(
      await this.redis.eval(WORKPLANNER_POOL_RELEASE_LUA, keys.length, ...keys, lease.token)
    )
    if (released === 1) return 'released'
    if (released === 2) return 'already_released'
    return 'wrong_token'
  }
}
