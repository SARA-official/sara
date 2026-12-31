import { setTimeout as rest } from 'node:timers/promises'

import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'

/** A day counts as closed this long after its end: by then no transaction that wrote on that day is still open. */
const CLOSED_AFTER_MS = 60 * 60 * 1_000
/** No new day is begun after this time; the rest follows with the next heartbeat. Readers compute such a day themselves. */
const RUN_MS = 30_000

export interface AIUsageDayTotalsPace {
  runMs?: number
  /** Rest after each day, so that others get their turn in the database. */
  pauseMs?: number
  /** Ends the run after the day at hand. */
  signal?: AbortSignal
  onDay?: (day: { tenantId: string; day: string; made: boolean; ms: number; left: number }) => void
}

/**
 * Makes the totals of closed UTC days that have none, or whose rows changed since. Newest day first.
 * Every day is one statement: the changes it takes away are exactly those its numbers contain.
 */
export async function refreshAIUsageDayTotals(
  db: Kysely<Database>,
  now: Date = new Date(),
  pace: AIUsageDayTotalsPace = {}
): Promise<{ due: number; made: number }> {
  const closed = new Date(now.getTime() - CLOSED_AFTER_MS)
  const due = await runWithDatabaseTenantContext(
    { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
    async () => (await sql<{ tenant_id: string; day: string; unplaced: boolean }>`
      SELECT tenant.id AS tenant_id, closed.at::date::text AS day, unplaced.found AS unplaced
      FROM public.tenant
      CROSS JOIN LATERAL (
        SELECT min(attempt.started_at) AS at FROM public.ai_provider_attempt AS attempt WHERE attempt.tenant_id = tenant.id
      ) AS first
      CROSS JOIN LATERAL (
        SELECT EXISTS (SELECT 1 FROM public.ai_usage_day_change AS change
          WHERE change.tenant_id = tenant.id AND change.day = '-infinity') AS found
      ) AS unplaced
      CROSS JOIN LATERAL generate_series(date_trunc('day', first.at AT TIME ZONE 'UTC'),
        date_trunc('day', ${closed}::timestamptz AT TIME ZONE 'UTC') - INTERVAL '1 day', INTERVAL '1 day') AS closed(at)
      WHERE unplaced.found
        OR NOT EXISTS (SELECT 1 FROM public.ai_usage_day_total AS total
          WHERE total.tenant_id = tenant.id AND total.day = closed.at::date)
        OR EXISTS (SELECT 1 FROM public.ai_usage_day_change AS change
          WHERE change.tenant_id = tenant.id AND change.day = closed.at::date)
      ORDER BY closed.at DESC, tenant.id
    `.execute(db)).rows
  )

  const until = Date.now() + (pace.runMs ?? RUN_MS)
  const cleared = new Set<string>()
  let made = 0
  for (const [index, { tenant_id: tenantId, day, unplaced }] of due.entries()) {
    if (Date.now() >= until || pace.signal?.aborted) break
    const startedAt = Date.now()
    const madeBefore = made
    await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
      () => db.transaction().execute(async trx => {
        // Two makers at once could put the older numbers last. The lock is taken before the statement looks.
        const { rows: [lock] } = await sql<{ free: boolean }>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${`ai_usage_day_total:${tenantId}`}, 0)) AS free
        `.execute(trx)
        if (!lock!.free) return
        if (unplaced && !cleared.has(tenantId)) {
          await sql`
            WITH seen AS (DELETE FROM public.ai_usage_day_change WHERE tenant_id = ${tenantId}::uuid AND day = '-infinity')
            DELETE FROM public.ai_usage_day_total WHERE tenant_id = ${tenantId}::uuid
          `.execute(trx)
        }
        await sql`
          WITH seen AS (DELETE FROM public.ai_usage_day_change WHERE tenant_id = ${tenantId}::uuid AND day = ${day}::date)
          INSERT INTO public.ai_usage_day_total (tenant_id, day, grain, attempts, costs, reservations)
          SELECT ${tenantId}::uuid, ${day}::date, split.grain, fresh.attempts, fresh.costs, fresh.reservations
          FROM (VALUES ('hour'), ('day')) AS split(grain)
          CROSS JOIN LATERAL public.ai_usage_rows_v1(${tenantId}::uuid, ${day}::timestamp AT TIME ZONE 'UTC',
            (${day}::timestamp + INTERVAL '1 day') AT TIME ZONE 'UTC', split.grain) AS fresh
          ON CONFLICT (tenant_id, day, grain) DO UPDATE SET attempts = EXCLUDED.attempts, costs = EXCLUDED.costs,
            reservations = EXCLUDED.reservations, computed_at = EXCLUDED.computed_at
        `.execute(trx)
        made += 1
        if (unplaced) cleared.add(tenantId)
      })
    )
    pace.onDay?.({ tenantId, day, made: made > madeBefore, ms: Date.now() - startedAt, left: due.length - index - 1 })
    // An aborted rest is the end of the run, not an error.
    if (pace.pauseMs) await rest(pace.pauseMs, undefined, { signal: pace.signal }).catch(() => undefined)
  }
  return { due: due.length, made }
}
