import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { getPreparationLaneOperationalPolicy } from './PreparationLaneRegistry'
import { PreparedWorkLedgerService, type PreparedWorkEnvelopeV1 } from './PreparedWorkLedgerService'

export const PREPARED_EMAIL_SIGNAL_REFRESH_VERSION = 'email-signals-tenant.v1' as const

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function preparedEmailSignalRefreshRevision(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

export async function ensurePreparedEmailSignalRefresh(input: {
  db: Kysely<Database>
  tenantId: string
  reason: string
  dependencyRevision: string
  cursor?: string | null
  priorityClass?: PreparedJobPriorityClass
  runAfter?: Date
}): Promise<PreparedWorkEnvelopeV1 | null> {
  // Tenant-wide refresh has no immutable source identity and fans out over historical mail.
  // Demo requires each prepared job to prove its original source arrival before execution;
  // its discovery and queue guards therefore cannot ever execute this envelope. New eligible
  // messages already schedule their signals through the per-object preparation path.
  if (getCapturedRuntimeEnvironmentIfPresent() === 'demo') {
    console.warn(`[${new Date().toISOString()}] [prepared-work] PREPARED_EMAIL_REFRESH_SOURCE_UNAVAILABLE`, {
      tenantId: input.tenantId,
      reason: input.reason,
      refreshKind: 'email_signals_tenant',
    })
    return null
  }
  const cursor = input.cursor?.trim() || null
  const sourceHash = preparedEmailSignalRefreshRevision({
    version: PREPARED_EMAIL_SIGNAL_REFRESH_VERSION,
    dependency_revision: input.dependencyRevision,
  })
  const policy = getPreparationLaneOperationalPolicy('prepared.refresh')
  return new PreparedWorkLedgerService(input.db).ensure({
    tenantId: input.tenantId,
    lane: 'prepared.refresh',
    sourceHash,
    jobVersion: PREPARED_EMAIL_SIGNAL_REFRESH_VERSION,
    idempotencyKey: [
      'prepared',
      'prepared.refresh',
      input.tenantId,
      PREPARED_EMAIL_SIGNAL_REFRESH_VERSION,
      input.dependencyRevision,
      cursor ?? 'start',
    ].join(':'),
    priorityClass: input.priorityClass ?? 'p4',
    maxAttempts: policy.retry.maxAttempts,
    runAfter: input.runAfter,
    metrics: {
      refresh_kind: 'email_signals_tenant',
      refresh_reason: input.reason,
      dependency_revision: input.dependencyRevision,
      cursor,
      batch_size: 50,
    },
  })
}

/**
 * Transaction-scoped serialization identity for tenant-wide `prepared_object_requirement`
 * invalidation — **every** path that multi-row-invalidates that table for a tenant must take
 * THIS key.
 *
 * The point that is easy to get wrong: two paths holding *different* advisory keys exclude
 * nothing. A well-named private key per call site would read as careful and serialize against
 * precisely nobody. So the key is one shared value, and its literal must not be changed casually:
 * during a rolling deploy, an old and a new instance holding different strings are unserialized
 * against each other for exactly the window the change is live.
 *
 * The `prepared-email-signal-invalidation:` prefix is historical — the lock was introduced by #142
 * for the mail-signal path — and is kept precisely because changing it would break the property
 * above for no behavioural gain.
 */
export function preparedObjectRequirementInvalidationLockIdentity(tenantId: string): string {
  return `prepared-email-signal-invalidation:${tenantId}`
}

/**
 * Transaction-scoped serialization identity for tenant-wide prepared-email signal invalidation.
 *
 * Exported so the integration test pins the exact key the production path takes rather than
 * re-deriving a lookalike that could silently drift away from it. Delegates to
 * {@link preparedObjectRequirementInvalidationLockIdentity} so the two can never diverge.
 */
export function preparedEmailSignalInvalidationLockIdentity(tenantId: string): string {
  return preparedObjectRequirementInvalidationLockIdentity(tenantId)
}

export async function invalidatePreparedEmailSignals(input: {
  db: Kysely<Database>
  tenantId: string
  reason: string
  signalKeys: Array<'email.mailbox_identity' | 'email.reply_state'>
}): Promise<{ signals: number; requirements: number; jobs: number }> {
  const now = new Date()
  return input.db.transaction().execute(async (trx) => {
    // Serialize tenant-wide invalidation against itself. Two mail products (google +
    // microsoft) finishing a sync at the same moment both land here for the same tenant, and
    // the requirement UPDATE below is a plain `Seq Scan` over a 111 MB table (measured dev
    // 2026-08-13: 7,202 current `email_signals` rows on one tenant). Postgres synchronizes
    // concurrent sequential scans on any table larger than shared_buffers/4, so the second
    // scan starts wherever the first one already is and wraps around: the two transactions
    // take row locks on the same rows in rotated order and deadlock (measured: 316 sync runs
    // failed on `deadlock detected` in 24h). Ordering the row locks instead would have to be
    // re-pinned in all three statements and again on every plan change; the lock is
    // plan-independent. Serializing costs nothing semantically because the operation is
    // idempotent — the loser simply finds nothing current left to invalidate — and the key is
    // per tenant, so unrelated tenants keep running in parallel.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${preparedEmailSignalInvalidationLockIdentity(
      input.tenantId
    )}, 0))`.execute(trx)
    const signals = await trx
      .updateTable('prepared_object_signal')
      .set({ status: 'stale', invalidated_at: now, updated_at: now })
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'active')
      .where('signal_key', 'in', input.signalKeys)
      .executeTakeFirst()
    const staleRequirements = await sql<{ id: string }>`
      UPDATE public.prepared_object_requirement
      SET
        is_current = FALSE,
        state = 'stale',
        freshness_status = 'stale',
        readiness_status = 'stale',
        blocker_code = ${input.reason},
        invalidated_at = ${now},
        evaluated_at = ${now}
      WHERE tenant_id = ${input.tenantId}::uuid
        AND requirement_key = 'email_signals'
        AND is_current = TRUE
      RETURNING id::text
    `.execute(trx)
    const requirementIds = staleRequirements.rows.map((row) => row.id)
    // The ::text casts inside jsonb_build_object are load-bearing: the function is variadic
    // "any", so Postgres cannot infer bind-parameter types there and fails the whole statement
    // with `could not determine data type of parameter $1`.
    const jobs = requirementIds.length
      ? await sql<{ id: string }>`
          UPDATE public.prepared_job
          SET
            status = 'cancelled',
            lease_owner = NULL,
            lease_until = NULL,
            error_json = jsonb_build_object(
              'code', 'PREPARED_EMAIL_SIGNAL_INVALIDATED',
              'reason', ${input.reason}::text,
              'invalidated_at', ${now.toISOString()}::text
            )
          WHERE tenant_id = ${input.tenantId}::uuid
            AND requirement_id IN (${sql.join(requirementIds.map((id) => sql`${id}::uuid`))})
            AND status IN ('pending', 'retry_scheduled', 'running')
          RETURNING id::text
        `.execute(trx)
      : { rows: [] }
    return {
      signals: Number(signals.numUpdatedRows ?? 0),
      requirements: requirementIds.length,
      jobs: jobs.rows.length,
    }
  })
}
