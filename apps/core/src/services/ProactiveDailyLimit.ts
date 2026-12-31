import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { BackgroundDailyUsage } from './read-adapters/BackgroundWorkReadAdapter'
import type { NotificationService } from './NotificationService'
import { addDay, localDay } from './lagebild/semantics'

export type ProactiveNotifyPreference = 'waiting_only' | 'important' | 'never' | null | undefined
export type ProactiveNotifyRefusal = 'proactive_notify_off' | 'proactive_notify_waiting_only' | 'proactive_notify_unavailable'

/** Unset preserves today's Info von SARA behavior; this is not an autonomy default. */
export function proactiveNotificationRefusal(preference: ProactiveNotifyPreference, needsDecision: boolean): ProactiveNotifyRefusal | null {
  if (preference === undefined || preference === null || preference === 'important') return null
  if (preference === 'never') return 'proactive_notify_off'
  if (preference === 'waiting_only') return needsDecision ? null : 'proactive_notify_waiting_only'
  return 'proactive_notify_unavailable'
}

export interface ProactiveDailyLimitEvaluation {
  limit_set: boolean
  reached: boolean
  can_wake: boolean
  daily_limit_usd: number | null
  recorded_cost_usd: number | null
  cost_status: 'known' | 'unknown' | 'not_checked'
  day_key: string | null
  next_midnight: string | null
  source_key: string | null
  usage: BackgroundDailyUsage | null
}

/** Read-only mechanism. The existing ProactiveService writer owns any persisted pause. */
export async function evaluateProactiveDailyLimit(db: Kysely<Database>, input: {
  tenantId: string; userId: string; settings: { session_id: string; daily_limit_usd?: number | null }; now?: Date
}): Promise<ProactiveDailyLimitEvaluation> {
  const limit = input.settings.daily_limit_usd
  // In particular, do not import or invoke the accounting reader when no limit was chosen.
  if (limit === undefined || limit === null) return { limit_set: false, reached: false, can_wake: true,
    daily_limit_usd: null, recorded_cost_usd: null, cost_status: 'not_checked', day_key: null,
    next_midnight: null, source_key: null, usage: null }
  if (!Number.isFinite(limit) || limit < 0) throw new Error('PROACTIVE_DAILY_LIMIT_INVALID')
  const now = input.now ?? new Date()
  const dayKey = localDay(now, 'Europe/Vienna')
  const { routineLocalTimeToDate } = await import('./workflow/routineSchedule')
  const nextMidnight = routineLocalTimeToDate(addDay(dayKey, 1), '00:00', 'Europe/Vienna').toISOString()
  const { readBackgroundDailyUsage } = await import('./read-adapters/BackgroundWorkReadAdapter')
  const usage = await readBackgroundDailyUsage(db, { tenantId: input.tenantId, userId: input.userId,
    sessionId: input.settings.session_id, now })
  if (!Number.isFinite(usage.recorded_cost_usd)) throw new Error('PROACTIVE_DAILY_COST_UNAVAILABLE')
  const reached = usage.recorded_cost_usd >= limit
  return { limit_set: true, reached, can_wake: !reached && usage.cost_status === 'known',
    daily_limit_usd: limit, recorded_cost_usd: usage.recorded_cost_usd, cost_status: usage.cost_status,
    day_key: dayKey, next_midnight: nextMidnight, source_key: `proactive.daily_limit:${dayKey}`, usage }
}

/** Stable per recipient/day even if B is reset. notifySaraInfo's existing entity key owns dedupe. */
function dailyLimitEntityId(tenantId: string, userId: string, sourceKey: string): string {
  const digest = createHash('sha256').update(JSON.stringify([tenantId, userId, sourceKey])).digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

type SaraInfoProvenance = Parameters<NotificationService['notifySaraInfo']>[0]['provenance']

/** A pre-wake pause has no new step: cite a real producer from the user's existing B. */
export async function readDailyLimitProvenance(db: Kysely<Database>, input: {
  tenantId: string; userId: string; sessionId: string
}): Promise<SaraInfoProvenance | null> {
  const settings = await db.selectFrom('user_settings').select('value').where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId).where('key', '=', 'sara.proactive').executeTakeFirst()
  const value = settings?.value as {session_id?: string; thread_id?: string} | undefined
  if (value?.session_id !== input.sessionId || !value.thread_id) return null
  const { readProactiveBinding } = await import('./ProactivePolicy')
  const binding = await readProactiveBinding(db, input.tenantId, value.thread_id, input.userId)
  if (!binding || binding.settings.session_id !== input.sessionId) return null
  const result = await agentSessionRepository.readProactiveLatestRuntimeStep(agentSessionRepository.agentSessionScope(input.tenantId, db), input.sessionId)
  const producer = result.rows[0]
  return producer ? { actor: 'sara_background', requested_by_user_id: input.userId, session_id: input.sessionId,
    run_id: producer.run_id, step_id: producer.step_id, wake_id: producer.wake_id } : null
}

/** No settings write, provider call, new notification owner or invented producing-run identity. */
export async function notifyProactiveDailyLimit(db: Kysely<Database>, input: {
  tenantId: string; userId: string; evaluation: ProactiveDailyLimitEvaluation;
  notify?: ProactiveNotifyPreference; provenance: SaraInfoProvenance
}): Promise<{ created: boolean; created_at: string | null; id: string | null; suppressed?: string }> {
  const evaluated = input.evaluation
  if (!evaluated.limit_set || !evaluated.reached) return { created: false, created_at: null, id: null, suppressed: 'limit_not_reached' }
  const suppression = proactiveNotificationRefusal(input.notify, false)
  if (suppression) return { created: false, created_at: null, id: null, suppressed: suppression }
  if (!evaluated.day_key || !evaluated.source_key || !evaluated.next_midnight ||
      evaluated.recorded_cost_usd === null || evaluated.daily_limit_usd === null)
    throw new Error('PROACTIVE_DAILY_LIMIT_EVALUATION_REQUIRED')
  if (input.provenance.requested_by_user_id !== input.userId || !input.provenance.session_id ||
      !input.provenance.run_id || !input.provenance.step_id)
    throw new Error('PROACTIVE_DAILY_LIMIT_PROVENANCE_REQUIRED')
  const { NotificationService } = await import('./NotificationService')
  return new NotificationService(db).notifySaraInfo({ tenantId: input.tenantId, userId: input.userId,
    title: 'Mein Tageslimit ist erreicht',
    message: `Ich habe heute ${evaluated.recorded_cost_usd.toFixed(6)} von ${evaluated.daily_limit_usd} USD abgerechnet. Ich pausiere bis Mitternacht in Wien. Wenn ich heute weiterarbeiten soll, kannst du mein Tageslimit in den Einstellungen ändern.`,
    sourceKey: evaluated.source_key, sourceLabel: `Mein Tageslimit am ${evaluated.day_key}`,
    entityType: 'proactive_daily_limit', entityId: dailyLimitEntityId(input.tenantId, input.userId, evaluated.source_key),
    href: '/settings/sara/proactive', urgency: 'normal', needsDecision: false,
    provenance: input.provenance })
}
