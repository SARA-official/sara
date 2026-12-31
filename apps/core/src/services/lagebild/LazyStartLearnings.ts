import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { withoutDatabaseConnectionScope, withIdleDatabaseConnectionsReleased } from '../../config/database-connection-scope'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TodayBriefComposer } from '../today/TodayBriefComposer'
import { createSharedTodayRead } from '../today/SharedTodayRead'
import { enqueueLagebildDemandBuild } from './LagebildDemandRefresh'
import { isTodayPrepared } from './TodayPreparation'
import { savedSectionIsComplete } from './SavedSectionPublication'
import type { LagebildPayload, LagebildScope } from './types'

function savedLearning(db: Kysely<Database>, scope: LagebildScope) {
  return db.selectFrom('lagebild_section').selectAll()
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('section', '=', 'start_learnings').executeTakeFirst()
}
type SavedLearning = Awaited<ReturnType<typeof savedLearning>>
type CachedLearning = { row: SavedLearning }
type SharedLearningRead = ReturnType<typeof createSharedTodayRead<CachedLearning>>

const readers = new WeakMap<Kysely<Database>, SharedLearningRead>()

function warn(error: unknown) {
  console.warn('Lazy saved learnings refresh failed', {
    code: (error as { code?: string })?.code ?? 'LAGEBILD_LAZY_BUILD_FAILED',
  })
}

function needsBuild(row: SavedLearning) {
  if (!row?.as_of || row.state !== 'ready' || row.stale_since) return true
  const payload = row.payload as LagebildPayload | null
  const minutes = Number((payload?.briefing_scope as { refresh_minutes?: number })?.refresh_minutes) || 15
  return Date.now() - row.as_of.getTime() >= minutes * 60_000 ||
    !savedSectionIsComplete(payload ?? { items: [], test_items: [], source_refs: [], limitations: [], collapsed_test_count: 0 })
}

/** Both legacy readers share the existing Today authority-fenced 15s/120s SWR policy. */
export async function readLazyStartLearnings(db: Kysely<Database>, scope: LagebildScope): Promise<SavedLearning> {
  const authority = new TodayBriefComposer(db)
  // This also asserts that the requested scope is the current authenticated actor.
  const revision = await authority.readAuthorityRevision(scope)
  let shared = readers.get(db)
  if (!shared) readers.set(db, shared = createSharedTodayRead<CachedLearning>())

  const actor = getDatabaseTenantContext()!
  const value = await withIdleDatabaseConnectionsReleased(() => shared(JSON.stringify([scope.tenantId, scope.userId]), revision,
    () => withoutDatabaseConnectionScope(() =>
      runWithDatabaseTenantContext({ ...actor }, async () => {
        const row = await savedLearning(db, scope)
        const payload = row?.payload as LagebildPayload | null
        if (!payload?.snapshot || needsBuild(row)) {
          // Keep the stored pending/last-good response while a deduplicated worker build is queued.
          const oncePerVisit = async () => !!payload?.snapshot && !await isTodayPrepared(db, scope)
          await oncePerVisit().then(once => enqueueLagebildDemandBuild(db, scope, 'start_learnings', !row, once)).catch(warn)
        }
        return { value: { row }, revision: await authority.readAuthorityRevision(scope) }
      })
    ), warn), 'lagebild.lazy_learnings')
  return value.row ? structuredClone(value.row) : undefined
}
