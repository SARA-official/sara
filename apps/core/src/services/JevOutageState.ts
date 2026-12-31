import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from './DatabaseTenantContext'

export const JEV_WORKLOADS = ['email.index_classification', 'lagebild.hint_judgment',
  'chat.memory_write_judgment', 'chat.tool_intent_normalizer'] as const
export interface JevOutageState {
  checked_at: string
  last_success_at: string | null
  last_failure_at: string | null
  errors_since: string | null
  errors_since_count: number
  outage_started_at: string | null
  rejudge_paused: boolean
  pause_reason: 'http_402' | 'outage_over_1h' | null
  status: 'ok' | 'outage' | 'unknown'
}
type Receipt = { last_success_at: Date | string | null; last_failure_at: Date | string | null;
  last_402_at: Date | string | null; outage_started_at: Date | string | null; errors_since_count: number | string;
  /** Start of the failures that justify a pause; absent means every failure counts (rows from before input rejections were counted). */
  hard_outage_started_at?: Date | string | null }
const iso = (value: Date | string | null) => value ? (value instanceof Date ? value.toISOString() : new Date(value).toISOString()) : null
const outageCache = new Map<string, { expiresAt: number; pending: boolean; value: Promise<JevOutageState> }>()

/** No silence-as-success: only stored terminal provider receipts establish recovery. */
export function jevOutageState(row: Receipt, now = new Date()): JevOutageState {
  const success = iso(row.last_success_at), failure = iso(row.last_failure_at)
  const outage = iso(row.outage_started_at)
  const active = outage !== null && (!success || (failure !== null && failure >= success))
  const billing = active && row.last_402_at !== null && (!success || iso(row.last_402_at)! >= success)
  // An input the provider rejects as too large (HTTP 400 max_tokens_exceeded) is shown as an error but never pauses
  // rejudgment: it says nothing about provider health and would stop every other mail.
  const hard = iso('hard_outage_started_at' in row ? row.hard_outage_started_at ?? null : row.outage_started_at)
  const overHour = active && hard !== null && now.getTime() - Date.parse(hard) > 60 * 60_000
  const pause_reason = billing ? 'http_402' as const : overHour ? 'outage_over_1h' as const : null
  return { checked_at: now.toISOString(), last_success_at: success, last_failure_at: failure,
    errors_since: active ? outage : null, errors_since_count: active ? Number(row.errors_since_count) : 0,
    outage_started_at: active ? outage : null, rejudge_paused: pause_reason !== null, pause_reason,
    status: active ? 'outage' : success ? 'ok' : 'unknown' }
}

/** Scope matches the owning user/key. A different user's successful key never hides this outage. */
export async function readJevOutageState(db: Kysely<Database>, scope: {tenantId: string; userId: string}, now = new Date()): Promise<JevOutageState> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
    throw new Error('JEV_OUTAGE_OWNER_CONTEXT_REQUIRED')
  const key = `${scope.tenantId}:${scope.userId}`
  const cached = outageCache.get(key)
  if (cached && (cached.pending || Date.now() < cached.expiresAt)) return cached.value
  if (cached) outageCache.delete(key)
  if (outageCache.size >= 1_000) outageCache.delete(outageCache.keys().next().value!)
  const entry = { expiresAt: Date.now() + 60_000, pending: true, value: queryJevOutageState(db, scope, now) }
  outageCache.set(key, entry)
  try {
    return await entry.value
  } catch (error) {
    if (outageCache.get(key) === entry) outageCache.delete(key)
    throw error
  } finally {
    entry.pending = false
  }
}

async function queryJevOutageState(db: Kysely<Database>, scope: {tenantId: string; userId: string}, now: Date): Promise<JevOutageState> {
  const result = await sql<Receipt>`WITH attempts AS MATERIALIZED (
    SELECT coalesce(o.ended_at,a.started_at) AS at,
      o.terminal_status='succeeded' AND o.http_status BETWEEN 200 AND 299 AS succeeded,
      o.http_status=402 AS billing,
      (o.http_status=400 AND o.provider_error_message ILIKE '%max_tokens_exceeded%') AS rejected,
      (o.http_status=402 OR o.http_status=429 OR o.http_status>=500 OR
        (o.http_status IS NULL AND (o.terminal_status='timed_out' OR
          (o.terminal_status='failed' AND coalesce(o.error_class,'') NOT IN
            ('AIBudgetExceededError','ProviderRequestNotSentError','ProviderCancelledError','AbortError'))))) AS hard_failed
    FROM public.ai_provider_attempt a JOIN public.ai_provider_attempt_outcome o
      ON o.tenant_id=a.tenant_id AND o.attempt_id=a.id
    WHERE a.tenant_id=${scope.tenantId}::uuid AND a.actor_user_id=${scope.userId}::uuid
      AND a.workload=ANY(${[...JEV_WORKLOADS]}::text[])
      AND (a.resolved_provider='typesafe' OR a.protocol='typesafe_systemone')
      AND a.started_at>=${new Date(now.getTime()-30*24*60*60_000)}
  ), latest AS (
    SELECT max(at) FILTER(WHERE succeeded) AS last_success_at,
      max(at) FILTER(WHERE hard_failed OR rejected) AS last_failure_at,
      max(at) FILTER(WHERE billing) AS last_402_at FROM attempts
  ) SELECT latest.*,min(attempts.at) FILTER(WHERE (attempts.hard_failed OR attempts.rejected) AND
      (latest.last_success_at IS NULL OR attempts.at>latest.last_success_at)) AS outage_started_at,
    min(attempts.at) FILTER(WHERE attempts.hard_failed AND
      (latest.last_success_at IS NULL OR attempts.at>latest.last_success_at)) AS hard_outage_started_at,
    count(*) FILTER(WHERE (attempts.hard_failed OR attempts.rejected) AND
      (latest.last_success_at IS NULL OR attempts.at>latest.last_success_at))::int AS errors_since_count
    FROM latest LEFT JOIN attempts ON true
    GROUP BY latest.last_success_at,latest.last_failure_at,latest.last_402_at`.execute(db)
  return jevOutageState(result.rows[0] ?? {last_success_at:null,last_failure_at:null,last_402_at:null,outage_started_at:null,errors_since_count:0,hard_outage_started_at:null},now)
}
