/**
 * Abandoned `sync_run` detection, and the platform-wide sweep that closes what is left over.
 *
 * A worker that is killed, restarted, or stalled mid-sync leaves `sync_run` rows with
 * `finished_at IS NULL` and `status IS NULL` forever, so a dead integration is indistinguishable
 * from an idle one. `IntegrationAccountService.startSyncRun` closes such rows opportunistically,
 * but only for the exact tenant/account/product it is about to start - an account that never syncs
 * again keeps its orphan open forever, and an orphan on another product is never reached. The
 * heartbeat sweep in this module closes the remainder across every tenant by default. Demo passes
 * an explicit owner-tenant fence so its isolated worker cannot sweep another Demo tenant.
 *
 * Timeout-based abandonment is defined once, in {@link syncRunAbandonedExpression}, shared by
 * the opportunistic path and the sweep. Acquiring the exclusive account lock separately proves
 * that older heartbeat runs have no living worker, allowing immediate closure without a timeout.
 */
import type { Expression, ExpressionBuilder, Kysely, SqlBool } from 'kysely'
import type { Database } from '../config/database'
import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

/**
 * A `sync_run` that neither finished nor logged a `sync_item` within this window is treated as
 * abandoned by a dead or stalled worker and is closed with an honest error status.
 */
export const ABANDONED_SYNC_RUN_TIMEOUT_MS = 45 * 60 * 1000

/**
 * Rows closed per heartbeat tick. A backlog drains over several ticks instead of producing one
 * unbounded update, and the oldest runs are always closed first.
 */
export const ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT = 100

/** Upper bound on the configurable batch limit, so a bad caller cannot unbound the sweep. */
const ABANDONED_SYNC_RUN_SWEEP_MAX_BATCH_LIMIT = 1000

export const SYNC_RUN_ABANDONED_ERROR_CODE = 'SYNC_RUN_ABANDONED'

export type AbandonedSyncRunTrigger = 'new_run_started' | 'heartbeat_sweep' | 'account_lock_acquired'

/** The instant before which a run must have started to be eligible for abandonment. */
export function abandonedSyncRunCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - ABANDONED_SYNC_RUN_TIMEOUT_MS)
}

/**
 * The one definition of "abandoned".
 *
 * A run qualifies only when it is still open, started before the cutoff, *and* logged no
 * `sync_item` inside that same window - so a slow but progressing run is never mislabelled.
 * Usable against any query rooted at `sync_run`, both the scoped update in
 * `IntegrationAccountService` and the platform-wide sweep below.
 */
export function syncRunAbandonedExpression(
  eb: ExpressionBuilder<Database, 'sync_run'>,
  cutoff: Date
): Expression<SqlBool> {
  return eb.and([
    eb('finished_at', 'is', null),
    eb('started_at', '<', cutoff),
    eb.not(
      eb.exists(
        eb
          .selectFrom('sync_item')
          .select('sync_item.id')
          .whereRef('sync_item.sync_run_id', '=', 'sync_run.id')
          .where('sync_item.created_at', '>', cutoff)
      )
    ),
  ])
}

/** The error payload written onto a closed run. The code is stable; only the cause differs. */
export function abandonedSyncRunError(trigger: AbandonedSyncRunTrigger): {
  code: string
  message: string
  reason?: 'worker_stopped'
} {
  if (trigger === 'account_lock_acquired') {
    return {
      code: SYNC_RUN_ABANDONED_ERROR_CODE,
      reason: 'worker_stopped',
      message: 'Sync run ended without a result because its worker stopped; closed when the next fetch of this account took the account lock.',
    }
  }
  const minutes = Math.round(ABANDONED_SYNC_RUN_TIMEOUT_MS / 60000)
  return {
    code: SYNC_RUN_ABANDONED_ERROR_CODE,
    message:
      trigger === 'new_run_started'
        ? `Sync run made no progress for ${minutes} minutes and was closed when a newer run started.`
        : `Sync run made no progress for ${minutes} minutes and was closed by the heartbeat abandoned-run sweep.`,
  }
}

/** Caller must hold the account advisory lock: older heartbeat runs have no living owner. */
export async function closeOrphanedHeartbeatSyncRuns(input: {
  db: Kysely<Database>
  tenantId: string
  accountId: string
  before: Date
}): Promise<number> {
  const updated = await runWithDatabaseTenantContext({ tenantId: input.tenantId }, () =>
    input.db
      .updateTable('sync_run')
      .set({
        status: 'error',
        finished_at: new Date(),
        error: abandonedSyncRunError('account_lock_acquired'),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('integration_account_id', '=', input.accountId)
      .where('run_trigger', '=', 'heartbeat')
      .where('finished_at', 'is', null)
      .where('started_at', '<', input.before)
      .executeTakeFirst()
  )
  return Number(updated?.numUpdatedRows ?? 0)
}

export interface AbandonedSyncRunSweepResult {
  /** Candidate rows the discovery query returned this tick (never more than the batch limit). */
  scanned: number
  /** Rows actually transitioned to `status='error'`. */
  closed: number
  /** Distinct tenants touched, for backlog shape without naming any tenant. */
  tenantsAffected: number
  /** True when discovery filled the batch, i.e. a backlog remains for the next tick. */
  batchLimitReached: boolean
  /** Age of the oldest candidate in minutes, or null when nothing was eligible. */
  oldestAgeMinutes: number | null
  /** Tenant batches whose update failed. The sweep continues past a failing tenant. */
  errors: number
}

export interface AbandonedSyncRunSweepOptions {
  db?: Kysely<Database>
  limit?: number
  now?: Date
  /** Optional tenant fence used by Demo's owner-scoped Heartbeat reaper. */
  tenantIds?: readonly string[]
  /** Optional root cutoff that keeps pre-activation runs parked in Demo. */
  sourceCutoff?: Date
}

/**
 * Close abandoned open `sync_run` rows oldest first, bounded per call. When no `tenantIds` are
 * supplied the platform-wide sweep is retained; Demo passes its explicit owner-only scope and
 * root-managed source cutoff.
 *
 * Discovery is platform-scoped by default, or fenced before the limit when `tenantIds` are
 * supplied. Every mutation is re-entered under the concrete tenant context of the rows it touches,
 * and the abandonment predicate is re-evaluated in the update so a run that started logging items
 * between discovery and close is left alone.
 */
export async function sweepAbandonedSyncRuns(
  options: AbandonedSyncRunSweepOptions = {}
): Promise<AbandonedSyncRunSweepResult> {
  if (options.tenantIds?.length === 0) {
    return {
      scanned: 0,
      closed: 0,
      tenantsAffected: 0,
      batchLimitReached: false,
      oldestAgeMinutes: null,
      errors: 0,
    }
  }

  const db = options.db ?? getDatabase()
  const now = options.now ?? new Date()
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? ABANDONED_SYNC_RUN_SWEEP_BATCH_LIMIT)),
    ABANDONED_SYNC_RUN_SWEEP_MAX_BATCH_LIMIT
  )
  const cutoff = abandonedSyncRunCutoff(now)

  let candidateQuery = db.selectFrom('sync_run').select(['id', 'tenant_id', 'started_at'])
  if (options.tenantIds) {
    candidateQuery = candidateQuery.where('tenant_id', 'in', [...options.tenantIds])
  }
  if (options.sourceCutoff) {
    candidateQuery = candidateQuery.where('started_at', '>=', options.sourceCutoff)
  }
  const candidates = await candidateQuery
    .where((eb) => syncRunAbandonedExpression(eb, cutoff))
    .orderBy('started_at', 'asc')
    .limit(limit)
    .execute()

  const oldestStartedAt = candidates[0]?.started_at ?? null

  const result: AbandonedSyncRunSweepResult = {
    scanned: candidates.length,
    closed: 0,
    tenantsAffected: 0,
    batchLimitReached: candidates.length >= limit,
    oldestAgeMinutes: oldestStartedAt
      ? Math.max(0, Math.round((now.getTime() - new Date(oldestStartedAt).getTime()) / 60000))
      : null,
    errors: 0,
  }

  if (candidates.length === 0) {
    return result
  }

  const idsByTenant = new Map<string, string[]>()
  for (const candidate of candidates) {
    const existing = idsByTenant.get(candidate.tenant_id)
    if (existing) {
      existing.push(candidate.id)
    } else {
      idsByTenant.set(candidate.tenant_id, [candidate.id])
    }
  }
  result.tenantsAffected = idsByTenant.size

  const abandonedError = abandonedSyncRunError('heartbeat_sweep')

  for (const [tenantId, ids] of idsByTenant) {
    try {
      const updated = await runWithDatabaseTenantContext({ tenantId }, () =>
        db
          .updateTable('sync_run')
          .set({
            status: 'error',
            finished_at: now,
            error: abandonedError as Record<string, any>,
          })
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', ids)
          .$if(Boolean(options.sourceCutoff), (query) =>
            query.where('started_at', '>=', options.sourceCutoff!)
          )
          .where((eb) => syncRunAbandonedExpression(eb, cutoff))
          .executeTakeFirst()
      )
      result.closed += Number(updated?.numUpdatedRows ?? 0)
    } catch {
      // One tenant's failure must not strand the rest of the backlog. The count is reported;
      // the rows stay eligible and are retried on the next tick.
      result.errors += 1
    }
  }

  return result
}
