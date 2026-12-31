import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { getHeartbeatDispatchQueue } from '../../queues'
import { heartbeatJobOptions } from '../../heartbeat/jobOptions'
import { isTodayPrepared } from './TodayPreparation'
import { BRIEFING_HINT_VIEW_VERSION, LAGEBILD_BUILD_SECTIONS, type LagebildBuildSection, type LagebildScope } from './types'

/** The same gap that ends a visit for "since your last visit" (`StartService`). */
const VISIT_GAP_MS = 30 * 60 * 1000

/**
 * Older than the interval its owner chose (15 minutes unless he set another). Age alone makes nobody
 * build in the background; it counts when somebody reads or when an edition is about to be written.
 */
export const sectionAged = (section: string, tenantId: RawBuilder<unknown>) => sql<boolean>`(extract(epoch FROM (now()-${sql.ref(`${section}.as_of`)})) >= 60 *
  CASE WHEN jsonb_typeof(preference.additional_preferences->'briefing'->(${tenantId})->'refresh_minutes')='number'
    AND coalesce(preference.additional_preferences->'briefing'->(${tenantId})->>'refresh_minutes','') ~ '^[1-9][0-9]*$'
    THEN (preference.additional_preferences->'briefing'->(${tenantId})->>'refresh_minutes')::numeric
    ELSE 15 END)`

/** Existing dispatch concurrency and cross-process deduplication bound demand work. */
export async function enqueueLagebildDemandBuild(db: Kysely<Database>, scope: LagebildScope, section: LagebildBuildSection, missing = false, oncePerVisit = false) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || !scope.userId)
    throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
  if (missing) {
    await db.insertInto('lagebild_section').values({
      tenant_id: scope.tenantId, user_id: scope.userId, section,
    }).onConflict(conflict => conflict.columns(['tenant_id', 'user_id', 'section']).doNothing()).execute()
  }
  const key = `lagebild-lazy-${scope.tenantId}-${scope.userId}-${section}`
  await getHeartbeatDispatchQueue().add('lagebild.build', {
    task: 'lagebild.build', worker_id: 'lagebild-lazy-read', tick_number: 0,
    tick_started_at: new Date().toISOString(),
    lagebild: { ...scope, section, onDemand: true },
  }, heartbeatJobOptions({
    jobId: `${key}-${randomUUID()}`, deduplication: oncePerVisit ? { id: key, ttl: VISIT_GAP_MS, extend: true } : { id: key }, attempts: 1, priority: 2,
  }))
}


/**
 * Somebody "Heute" is not prepared for opens the page: all due sections once, then the page itself.
 * Further reads belong to the same visit and get the saved stand, so a page or a program that keeps
 * reading does not keep it up to date. After a visit's gap the next opening builds again.
 * Answers whether the build of this visit is still to come or running.
 */
async function enqueueTodayOpening(db: Kysely<Database>, scope: LagebildScope, due: readonly { section: LagebildBuildSection; missing: boolean; as_of: Date | null }[]) {
  const missing = due.filter(row => row.missing)
  if (missing.length) await db.insertInto('lagebild_section').values(missing.map(({ section }) => ({
    tenant_id: scope.tenantId, user_id: scope.userId, section,
  }))).onConflict(conflict => conflict.columns(['tenant_id', 'user_id', 'section']).doNothing()).execute()
  const key = `lagebild-opening-${scope.tenantId}-${scope.userId}`
  // Without any stand to show, a failed first build may be asked for again at once.
  const first = due.some(row => row.section === 'today' && !row.as_of)
  const queue = getHeartbeatDispatchQueue(), jobId = `${key}-${randomUUID()}`
  const job = await queue.add('lagebild.build', {
    task: 'lagebild.build', worker_id: 'lagebild-opening', tick_number: 0,
    tick_started_at: new Date().toISOString(),
    lagebild: { ...scope, section: 'today', onDemand: true, before: due.map(row => row.section).filter(section => section !== 'today') },
  }, heartbeatJobOptions({
    jobId, attempts: 1, priority: 2,
    deduplication: first ? { id: `${key}-first` } : { id: key, ttl: VISIT_GAP_MS, extend: true },
  }))
  // Within a visit the queue answers with the job of its opening instead of a new one.
  return job.id === jobId || !['completed', 'failed', 'unknown'].includes(await queue.getJobState(job.id!))
}

/** The saved stand somebody is looking at is being rebuilt; `as_of` is the oldest part of it. */
export interface LagebildRefreshing { as_of: string | null }

/**
 * All authenticated readers may request due work; for whom it is also kept up is decided elsewhere.
 * The answer does not wait for the queue where it need not: `queued` settles with the requests.
 */
export async function requestLagebildReadRefresh(db: Kysely<Database>, scope: LagebildScope): Promise<{ refreshing: LagebildRefreshing | null; queued: Promise<unknown> }> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || !scope.userId)
    throw new Error('LAGEBILD_USER_CONTEXT_REQUIRED')
  const sections = LAGEBILD_BUILD_SECTIONS.filter(section => section !== 'start_learnings')
  const { rows } = await sql<{section: LagebildBuildSection; missing: boolean; as_of: Date | null; building: boolean; just_started: boolean}>`
    SELECT wanted.section, saved.id IS NULL AS missing, saved.as_of, coalesce(saved.lease_until>=now(),false) AS building,
      coalesce(saved.last_started_at>now()-interval '1 minute',false) AS just_started
    FROM unnest(${sections}::text[]) wanted(section)
    LEFT JOIN public.lagebild_section saved ON saved.tenant_id=${scope.tenantId}::uuid
      AND saved.user_id=${scope.userId}::uuid AND saved.section=wanted.section
    LEFT JOIN public.user_preferences preference ON preference.user_id=${scope.userId}::uuid
    WHERE saved.lease_until>=now() OR saved.stale_since IS NOT NULL OR saved.as_of IS NULL
        OR (wanted.section='calendar' AND saved.payload->>'meaning_context_version' IS DISTINCT FROM '1')
        OR (wanted.section='important_mail' AND saved.payload->'saved_hints'->>'version' IS DISTINCT FROM ${String(BRIEFING_HINT_VIEW_VERSION)})
        OR saved.payload->'build_info'->>'schema_version' IS DISTINCT FROM '1'
        OR coalesce(saved.payload->'briefing_scope'->>'version','0') IS DISTINCT FROM
          coalesce(preference.additional_preferences->'briefing'->(${scope.tenantId}::text)->>'version','0')
        OR ${sectionAged('saved', sql`${scope.tenantId}::text`)}
        OR saved.built_local_day IS DISTINCT FROM (now() AT TIME ZONE
          coalesce(preference.additional_preferences->'locale'->>'time_zone','Europe/Vienna'))::date
    ORDER BY wanted.section`.execute(db)
  const due = rows.filter(row => !row.building && !row.just_started)
  const oldest = rows.flatMap(row => row.as_of ? [new Date(row.as_of).toISOString()] : []).sort()[0] ?? null
  const nothing = Promise.resolve()
  if (!rows.length) return { refreshing: null, queued: nothing }
  if (!await isTodayPrepared(db, scope)) {
    // SARA reading for him, in a chat or by herself, is not somebody opening his page.
    const opened = !actor.canonicalAgentOperation && due.length > 0 && await enqueueTodayOpening(db, scope, due)
    return { refreshing: opened || rows.some(row => row.building) ? { as_of: oldest } : null, queued: nothing }
  }
  // What is due and not asked for here was started within the last minute and follows by itself.
  return { refreshing: { as_of: oldest }, queued: Promise.all(due.map(row => enqueueLagebildDemandBuild(db, scope, row.section, row.missing))) }
}
