import { createHash, randomUUID } from 'node:crypto'

import { getRedisConnection } from '../../config/redis'

export const DEFAULT_PROVIDER_CAPACITY = 4
/** One knowledge search is twelve judgments: 144 candidates in batches of 24, read in two orders. */
export const NATIVE_JUDGMENT_CAPACITY = 12
const DEFAULT_BACKGROUND_LIMIT = 2
const MAX_WAIT_MS = 120_000
const MAX_LEASE_TTL_MS = 10 * 60_000
const REDIS_COMMAND_TIMEOUT_MS = 1_000
const MIN_POLL_INTERVAL_MS = 500
const MAX_POLL_INTERVAL_MS = 1_000
const REDIS_WARNING_INTERVAL_MS = 60_000
const REDIS_BYPASS_WARNING =
  'Provider capacity admission bypassed because Redis is unavailable; provider QoS is temporarily degraded.'
const REDIS_RELEASE_WARNING =
  'Provider capacity lease release failed or timed out; the expiring lease will recover capacity.'
const REDIS_RENEW_WARNING =
  'Provider capacity lease heartbeat failed; provider QoS may temporarily be degraded.'
const lastRedisWarningAtMs = new Map<string, number>()

/**
 * Redis owns one expiring token set for all provider calls in a scope, plus a second set for
 * background calls. Both keys share a Redis Cluster hash tag and every mutation is in one script.
 */
export const PROVIDER_CAPACITY_ACQUIRE_LUA = `
-- sara_provider_capacity_acquire_v1
local now = tonumber(ARGV[1])
local expires = tonumber(ARGV[2])
local token = ARGV[3]
local total_limit = tonumber(ARGV[4])
local background_limit = tonumber(ARGV[5])
local lane = ARGV[6]

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)

local total_count = redis.call('ZCARD', KEYS[1])
local background_count = redis.call('ZCARD', KEYS[2])
if total_count >= total_limit or
   (lane == 'background' and background_count >= background_limit) then
  local retry_at = expires
  if total_count >= total_limit then
    local item = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    if item[2] then retry_at = math.min(retry_at, tonumber(item[2])) end
  end
  if lane == 'background' and background_count >= background_limit then
    local item = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
    if item[2] then retry_at = math.min(retry_at, tonumber(item[2])) end
  end
  return {0, math.max(1, retry_at - now)}
end

redis.call('ZADD', KEYS[1], expires, token)
if lane == 'background' then redis.call('ZADD', KEYS[2], expires, token) end
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local latest_expiry = expires
if latest[2] then latest_expiry = math.max(latest_expiry, tonumber(latest[2])) end
local key_ttl = math.max(1000, (latest_expiry - now) * 2)
redis.call('PEXPIRE', KEYS[1], key_ttl)
redis.call('PEXPIRE', KEYS[2], key_ttl)
return {1, expires}
`

export const PROVIDER_CAPACITY_RELEASE_LUA = `
-- sara_provider_capacity_release_v1
local token = ARGV[1]
redis.call('ZREM', KEYS[1], token)
redis.call('ZREM', KEYS[2], token)
return 1
`

/** Renew only a still-owned, live token; never resurrect a released or expired slot. */
export const PROVIDER_CAPACITY_RENEW_LUA = `
-- sara_provider_capacity_renew_v1
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local expires = now + tonumber(ARGV[1])
local token = ARGV[2]
local held_until = redis.call('ZSCORE', KEYS[1], token)
if not held_until or tonumber(held_until) <= now then return 0 end
redis.call('ZADD', KEYS[1], 'XX', expires, token)
if redis.call('ZSCORE', KEYS[2], token) then
  redis.call('ZADD', KEYS[2], 'XX', expires, token)
end
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local key_ttl = math.max(1000, (tonumber(latest[2]) - now) * 2)
redis.call('PEXPIRE', KEYS[1], key_ttl)
redis.call('PEXPIRE', KEYS[2], key_ttl)
return 1
`

export interface ProviderCapacityRedis {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>
}

export type ProviderCapacityLane = 'foreground' | 'background'

export interface ProviderCapacityAdmissionRequest {
  runtimeEnvironment: string
  tenantId: string
  provider: string
  lane: ProviderCapacityLane
  /** Maximum time to wait for a slot. Values above two minutes are capped. */
  maxWaitMs: number
  /** How long Redis retains this slot after acquisition if the caller disappears. */
  leaseTtlMs: number
  /** Raises the total for this provider scope. Every caller of the scope passes the same value. */
  minimumTotal?: number
}

export interface ProviderCapacityAdmissionResult {
  /** False only when the scope remained full through the bounded wait. */
  admitted: boolean
  /** True only when Redis failed and the call is allowed through for availability. */
  bypassed: boolean
  waitMs: number
  /** Release is safe to call repeatedly and never turns a completed provider call into a failure. */
  release(): Promise<void>
}

export interface ProviderCapacityAdmissionBoundary {
  acquire(input: ProviderCapacityAdmissionRequest): Promise<ProviderCapacityAdmissionResult>
}

export interface ProviderCapacityAdmissionLimits {
  total: number
  background: number
}

export interface ProviderCapacityAdmissionDependencies {
  redis: ProviderCapacityRedis
  limits?: Partial<ProviderCapacityAdmissionLimits>
  now?: () => number
  sleep?: (milliseconds: number) => Promise<void>
  newToken?: () => string
  onWarning?: (message: string) => void
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer.`)
  }
  return value
}

function elapsedMilliseconds(now: () => number, startedAt: number): number {
  return Math.max(0, Math.ceil(now() - startedAt))
}

function processMonotonicMilliseconds(): number {
  return Number(process.hrtime.bigint() / 1_000_000n)
}

function providerCapacityKeys(input: ProviderCapacityAdmissionRequest): [string, string] {
  // Hash the tuple so tenant/provider identifiers are not embedded in Redis keys. The hash tag
  // puts the pair in one Redis Cluster slot while keeping each runtime/tenant/provider isolated.
  const scope = createHash('sha256')
    .update(JSON.stringify([input.runtimeEnvironment, input.tenantId, input.provider]))
    .digest('hex')
  const prefix = `sara:ai-provider-capacity:{${scope}}`
  return [`${prefix}:all`, `${prefix}:background`]
}

function redisAcquireResult(value: unknown): [boolean, number] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error('Redis returned an invalid provider capacity admission result.')
  }
  const acquired = Number(value[0])
  const retryAfterMs = Number(value[1])
  if (!Number.isFinite(acquired) || !Number.isFinite(retryAfterMs)) {
    throw new Error('Redis returned a non-numeric provider capacity admission result.')
  }
  return [acquired === 1, Math.max(1, Math.ceil(retryAfterMs))]
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Redis provider capacity admission timed out.')),
      timeoutMs
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export class ProviderCapacityAdmission implements ProviderCapacityAdmissionBoundary {
  private readonly limits: ProviderCapacityAdmissionLimits
  private readonly now: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly newToken: () => string
  private readonly onWarning: (message: string) => void

  constructor(private readonly dependencies: ProviderCapacityAdmissionDependencies) {
    this.limits = {
      total: positiveInteger(
        'Provider capacity total limit',
        dependencies.limits?.total ?? DEFAULT_PROVIDER_CAPACITY
      ),
      background: positiveInteger(
        'Provider capacity background limit',
        dependencies.limits?.background ?? DEFAULT_BACKGROUND_LIMIT
      ),
    }
    if (this.limits.background > this.limits.total) {
      throw new RangeError('Provider capacity background limit cannot exceed total limit.')
    }
    this.now = dependencies.now ?? Date.now
    this.sleep =
      dependencies.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
    this.newToken = dependencies.newToken ?? randomUUID
    this.onWarning = dependencies.onWarning ?? ((message) => console.warn(message))
  }

  async acquire(input: ProviderCapacityAdmissionRequest): Promise<ProviderCapacityAdmissionResult> {
    if (!input.runtimeEnvironment.trim() || !input.tenantId.trim() || !input.provider.trim()) {
      throw new TypeError('Provider capacity scope fields must be non-empty strings.')
    }
    if (input.lane !== 'foreground' && input.lane !== 'background') {
      throw new TypeError('Provider capacity lane must be foreground or background.')
    }

    const maxWaitMs = Math.min(MAX_WAIT_MS, positiveWait(input.maxWaitMs))
    const leaseTtlMs = Math.min(
      MAX_LEASE_TTL_MS,
      positiveInteger('Provider capacity lease TTL', input.leaseTtlMs)
    )
    const keys = providerCapacityKeys(input)
    const token = this.newToken()
    const startedAt = this.now()
    const deadline = startedAt + maxWaitMs
    let polls = 0
    const maxPolls = Math.ceil(maxWaitMs / MIN_POLL_INTERVAL_MS) + 1

    for (;;) {
      const now = this.now()
      const expiresAt = now + leaseTtlMs
      let acquired: boolean
      let retryAfterMs: number
      let pendingRedisResult: Promise<unknown> | undefined
      try {
        pendingRedisResult = this.dependencies.redis.eval(
          PROVIDER_CAPACITY_ACQUIRE_LUA,
          keys.length,
          ...keys,
          now,
          expiresAt,
          token,
          Math.max(this.limits.total, input.minimumTotal ?? 0),
          this.limits.background,
          input.lane
        )
        ;[acquired, retryAfterMs] = redisAcquireResult(
          await withTimeout(pendingRedisResult, REDIS_COMMAND_TIMEOUT_MS)
        )
      } catch {
        // A timed-out command can still finish later. If it granted this token, remove that late
        // grant so a fail-open request does not hold capacity until its TTL needlessly.
        if (pendingRedisResult) {
          void pendingRedisResult
            .then((value) => {
              const [lateAcquire] = redisAcquireResult(value)
              if (lateAcquire) {
                return withTimeout(
                  this.dependencies.redis.eval(
                    PROVIDER_CAPACITY_RELEASE_LUA,
                    keys.length,
                    ...keys,
                    token
                  ),
                  REDIS_COMMAND_TIMEOUT_MS
                ).catch(() => this.warnRedisFailure('release', REDIS_RELEASE_WARNING))
              }
              return undefined
            })
            // Acquire transport/parsing errors are already reported as an admission bypass below;
            // they are not release failures and must not consume the separate release warning.
            .catch(() => undefined)
        }
        this.warnRedisFailure('admission', REDIS_BYPASS_WARNING)
        return this.result({ admitted: true, bypassed: true, startedAt })
      }

      if (acquired) {
        return this.result({
          admitted: true,
          bypassed: false,
          startedAt,
          release: this.createRelease(keys, token, leaseTtlMs),
        })
      }

      const remainingMs = deadline - this.now()
      if (remainingMs <= 0 || polls >= maxPolls) {
        return this.result({ admitted: false, bypassed: false, startedAt })
      }

      // The Redis hint can be a full lease TTL. Cap polling so an early release is noticed without
      // polling hot; provider calls can legitimately occupy a slot for their full timeout.
      const pollIntervalMs = Math.min(
        remainingMs,
        Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, retryAfterMs))
      )
      polls += 1
      await this.sleep(pollIntervalMs)
    }
  }

  private result(input: {
    admitted: boolean
    bypassed: boolean
    startedAt: number
    release?: () => Promise<void>
  }): ProviderCapacityAdmissionResult {
    return {
      admitted: input.admitted,
      bypassed: input.bypassed,
      waitMs: elapsedMilliseconds(this.now, input.startedAt),
      release: input.release ?? (async () => undefined),
    }
  }

  private createRelease(keys: [string, string], token: string, leaseTtlMs: number): () => Promise<void> {
    let releasePromise: Promise<void> | undefined
    let renewing = false
    // A longer workload must not gain an uncounted slot after the unchanged crash TTL.
    // Keep that TTL alive while its owner is running; process death still expires it.
    const heartbeat = setInterval(() => {
      if (renewing || releasePromise) return
      renewing = true
      void withTimeout(
        Promise.resolve().then(() => this.dependencies.redis.eval(
          PROVIDER_CAPACITY_RENEW_LUA, keys.length, ...keys, leaseTtlMs, token)),
        REDIS_COMMAND_TIMEOUT_MS
      ).then((renewed) => {
        if (Number(renewed) !== 1) {
          clearInterval(heartbeat)
          this.warnRedisFailure('renewal', REDIS_RENEW_WARNING)
        }
      }).catch(() => this.warnRedisFailure('renewal', REDIS_RENEW_WARNING))
        .finally(() => { renewing = false })
    }, Math.max(1, Math.floor(leaseTtlMs / 3)))
    heartbeat.unref()
    return () => {
      if (!releasePromise) {
        clearInterval(heartbeat)
        const pendingRelease = Promise.resolve().then(() =>
          this.dependencies.redis.eval(PROVIDER_CAPACITY_RELEASE_LUA, keys.length, ...keys, token)
        )
        releasePromise = withTimeout(pendingRelease, REDIS_COMMAND_TIMEOUT_MS)
          .then(() => undefined)
          .catch(() => {
            // The lease has a TTL as a crash backstop. A release transport failure must not mask
            // the provider's response or settlement, and this warning contains no request data.
            this.warnRedisFailure('release', REDIS_RELEASE_WARNING)
          })
      }
      return releasePromise
    }
  }

  private warnRedisFailure(kind: string, message: string): void {
    const now = processMonotonicMilliseconds()
    const lastWarningAtMs = lastRedisWarningAtMs.get(kind) ?? Number.NEGATIVE_INFINITY
    if (now - lastWarningAtMs < REDIS_WARNING_INTERVAL_MS) return
    lastRedisWarningAtMs.set(kind, now)
    try {
      this.onWarning(message)
    } catch {
      // Observability must not turn an availability bypass into a provider-call failure.
    }
  }
}

function positiveWait(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Provider capacity maximum wait must be a non-negative safe integer.')
  }
  return value
}

/** Creates the production boundary over Core's shared Redis connection. */
export function createProviderCapacityAdmission(
  limits?: Partial<ProviderCapacityAdmissionLimits>
): ProviderCapacityAdmission {
  return new ProviderCapacityAdmission({ redis: getRedisConnection(), limits })
}
