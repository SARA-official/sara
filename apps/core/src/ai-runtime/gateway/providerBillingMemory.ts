import { randomUUID } from 'node:crypto'
import { getRedisConnection } from '../../config/redis'
import { qwenBillingStatus, isProviderContentInspectionFailure } from '../usage/providerKeyIssue'

export type BillingRejection = { httpStatus: 400 | 402; errorStatus: string | null; tokenPlanAttemptId?: string }
export type BillingAdmission = { rejection: BillingRejection | null; probeToken: string | null }
export interface ProviderBillingMemory {
  admit(tenantId: string, provider: string): Promise<BillingAdmission>
  inspect(tenantId: string, provider: string, probeToken: string | null): Promise<BillingRejection | null>
  reject(tenantId: string, provider: string, rejection: BillingRejection): Promise<void>
  complete(tenantId: string, provider: string, probeToken: string | null): Promise<void>
  renew(tenantId: string, provider: string, probeToken: string): Promise<void>
}

/** Only the provider's billing refusal can open this switch. Never infer it from latency. */
export function billingRejection(provider: string, status: number | undefined, detail?: {
  errorStatus?: string | null; message?: string | null
}): BillingRejection | null {
  if (isProviderContentInspectionFailure(detail)) return null
  if (status === 402) return { httpStatus: 402, errorStatus: null }
  if (provider.toLowerCase() !== 'qwen' || status !== 400) return null
  const errorStatus = qwenBillingStatus(detail)
  return errorStatus ? { httpStatus: 400, errorStatus } : null
}

/** Shared by API and workers: Redis time + an atomic claim admit just one expired probe. */
export const BILLING_MEMORY_LUA = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local raw = redis.call('GET', KEYS[1])
local state = raw and cjson.decode(raw) or nil
if ARGV[1] == 'reject' then
  local rejection = cjson.decode(ARGV[2])
  -- A fresh refusal upgrades an unexpired legacy entry without waiting for its probe.
  if not state or state.until_ms <= now or (rejection.tokenPlanAttemptId and not state.rejection.tokenPlanAttemptId) then
    redis.call('SET', KEYS[1], cjson.encode({until_ms=now+900000, rejection=rejection}))
  end
  return ''
end
if ARGV[1] == 'complete' then
  if state and (ARGV[2] == '' or state.token == ARGV[2]) then redis.call('DEL', KEYS[1]) end
  return ''
end
if ARGV[1] == 'renew' then
  if state and state.token == ARGV[2] then
    state.probe_until = now + 60000
    redis.call('SET', KEYS[1], cjson.encode(state))
  end
  return ''
end
if ARGV[1] == 'inspect' then
  if not state then return '' end
  if state.token == ARGV[2] and state.probe_until and state.probe_until > now then return '' end
  return cjson.encode(state.rejection)
end
if not state then return '' end
if state.until_ms > now or (state.probe_until and state.probe_until > now) then
  return cjson.encode({rejection=state.rejection})
end
state.token = ARGV[2]
-- Crash recovery only; normal completion removes the claim immediately.
state.probe_until = now + 60000
redis.call('SET', KEYS[1], cjson.encode(state))
return cjson.encode({probeToken=state.token})
`

export function createProviderBillingMemory(environment: string): ProviderBillingMemory {
  const key = (tenantId: string, provider: string) =>
    `ai:billing-memory:${encodeURIComponent(environment)}:${encodeURIComponent(tenantId)}:${encodeURIComponent(provider.toLowerCase())}`
  let lastWarning = 0
  async function command(tenantId: string, provider: string, action: string, value: string): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const redis = getRedisConnection()
      if (redis.status !== 'ready') throw new Error('Redis unavailable')
      return String(await Promise.race([
        redis.eval(BILLING_MEMORY_LUA, 1, key(tenantId, provider), action, value),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Redis timeout')), 1000) }),
      ]))
    } catch {
      if (Date.now() - lastWarning >= 60_000) {
        lastWarning = Date.now()
        console.warn('[ai-failover] billing memory unavailable; using normal provider dispatch')
      }
      return ''
    } finally { if (timer) clearTimeout(timer) }
  }
  return {
    async admit(tenantId, provider) {
      const result = await command(tenantId, provider, 'admit', randomUUID())
      return result ? { rejection: null, probeToken: null, ...JSON.parse(result) }
        : { rejection: null, probeToken: null }
    },
    async reject(tenantId, provider, rejection) {
      await command(tenantId, provider, 'reject', JSON.stringify(rejection))
    },
    async inspect(tenantId, provider, probeToken) {
      const result = await command(tenantId, provider, 'inspect', probeToken ?? '')
      return result ? JSON.parse(result) : null
    },
    async complete(tenantId, provider, probeToken) {
      await command(tenantId, provider, 'complete', probeToken ?? '')
    },
    async renew(tenantId, provider, probeToken) {
      await command(tenantId, provider, 'renew', probeToken)
    },
  }
}
