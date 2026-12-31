import { ObjectWikiRestoreError, objectWikiRestoreFailureMessage } from '../semantic-memory/wiki/ObjectWikiProjectionRestore'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { WikiLanguage } from '@sara/contracts'

import type { Database } from '../../config/database'
import { getPreparationLaneOperationalPolicy } from '../prepared-work/PreparationLaneRegistry'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import {
  OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION,
} from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import {
  OBJECT_WIKI_REGENERATION_IDEMPOTENCY_PREFIX,
  OBJECT_WIKI_REGENERATION_IDLE,
  OBJECT_WIKI_REGENERATION_JOB_SCHEMA,
  OBJECT_WIKI_REGENERATION_JOB_VERSION,
  OBJECT_WIKI_REGENERATION_LANE,
  OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
  type ObjectWikiRegenerationJobMetadata,
  type ObjectWikiRegenerationJobState,
  type ObjectWikiRegenerationQueuePort,
  type ObjectWikiRegenerationRequest,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'

/**
 * The regeneration queue on top of the existing `prepared_job` ledger.
 *
 * No new table and no migration: `prepared_job.lane` is plain TEXT with only a non-empty CHECK, so
 * a new lane is a TypeScript registration, not a schema change. What this class adds on top of
 * `PreparedWorkLedgerService.ensure` is the one thing the ledger has no opinion about -- the
 * page-level coalescing rule.
 *
 * `ensure` coalesces on `(tenant_id, idempotency_key)` alone, and this job's identity has to carry
 * the fingerprint (the same key with a different `source_hash` is refused as an identity conflict).
 * A fingerprint in the key would let a burst of unit changes queue one job per fingerprint, which is
 * the storm the owner ruled out. So the page-level rule lives here: look for an ACTIVE job for this
 * (tenant, object_ref, language) first, and only reach for `ensure` when there is none.
 *
 * That look-then-insert is not atomic on its own, and the idempotency key cannot make it atomic:
 * a caller without a fingerprint is identified by a fresh UUID, so two concurrent readers of the
 * same stale page produce two different keys and `ensure` coalesces neither. Both would insert, and
 * each row is a 103-162 s provider generation. The insert decision therefore runs inside one
 * transaction holding a per-page `pg_advisory_xact_lock`, so the loser of the race re-reads inside
 * the lock and finds the winner's row.
 */

export interface ObjectWikiRegenerationJobRow {
  readonly id: string
  readonly status: string
  readonly created_at: Date
  readonly updated_at: Date
  readonly run_after: Date
  readonly error_json: unknown
  readonly previous_failure?: { at: string; error: unknown } | null
  readonly requested_by?: string
  readonly source_hash?: string
  readonly requested_fingerprint?: string | null
  readonly page_revision?: string | null
  readonly restore_request?: { readonly projection_id: string; readonly request_id: string } | null
}

const ACTIVE_STATUSES = ['pending', 'retry_scheduled', 'running'] as const

/** One page, one key: `prepared_job.source_job_id`. */
function pageJobKey(objectRefId: string, language: string): string {
  return `${objectRefId}:${language}`
}

/**
 * The advisory-lock identity, in the shape the rest of `prepared-work` uses
 * (`pg_advisory_xact_lock(hashtextextended(<identity>, 0))`). Scoped to one page so two readers of
 * different pages never wait on each other, and prefixed so it cannot collide with another lane's
 * key space.
 */
export function objectWikiRegenerationLockIdentity(
  tenantId: string,
  objectRefId: string,
  language: string
): string {
  return `sara:object-wiki-regeneration:${tenantId}:${pageJobKey(objectRefId, language)}`
}

export class KyselyObjectWikiRegenerationQueue implements ObjectWikiRegenerationQueuePort {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async enqueueInvalidated(input: {
    readonly tenantId: string
    readonly limit: number
  }): Promise<{ readonly scanned: number; readonly enqueued: number }> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new Error('OBJECT_WIKI_INVALIDATED_LIMIT_INVALID')
    }
    const result = await sql<{
      object_ref_id: string
      object_type: ObjectWikiRegenerationRequest['objectType']
      object_id: string
      language: WikiLanguage
      last_authorized_user_id: string
      projection_id: string
      current_epoch: string
      refresh_version: string
    }>`
      SELECT certification.object_ref_id::text,
             certification.object_type,
             certification.object_id::text,
             certification.language,
             certification.last_authorized_user_id::text,
             certification.projection_id::text,
             epoch.epoch::text AS current_epoch,
             certification.refresh_version::text
      FROM public.object_wiki_projection_certification AS certification
      JOIN public.object_wiki_admission_epoch AS epoch
        ON epoch.tenant_id = certification.tenant_id
      WHERE certification.tenant_id = ${input.tenantId}::uuid
        AND (
          NOT certification.admission_valid
          OR certification.contract_revision <> ${OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION}
          OR certification.certified_refresh_version <> certification.refresh_version
        )
        AND (
          certification.dispatched_epoch IS NULL
          OR certification.refresh_version <> certification.dispatched_refresh_version
        )
      ORDER BY certification.updated_at, certification.projection_id
      LIMIT ${input.limit}
    `.execute(this.db)

    let enqueued = 0
    for (const row of result.rows) {
      const state = await this.enqueue({
        tenantId: input.tenantId,
        objectRefId: row.object_ref_id,
        objectType: row.object_type,
        objectId: row.object_id,
        language: row.language,
        userId: row.last_authorized_user_id,
        fingerprint: null,
        origin: 'change',
      })
      if (state.status === 'queued' || state.status === 'running') enqueued += 1
      if (state.status === 'queued' || state.status === 'running') {
        await sql`
          SELECT public.object_wiki_mark_admission_dispatched_v1(
            ${input.tenantId}::uuid,
            ${row.projection_id}::uuid,
            ${row.current_epoch}::bigint,
            ${row.refresh_version}::bigint
          )
        `.execute(this.db)
      }
    }
    return { scanned: result.rows.length, enqueued }
  }

  async enqueue(request: ObjectWikiRegenerationRequest): Promise<ObjectWikiRegenerationJobState> {
    const now = this.clock()
    const key = {
      tenantId: request.tenantId,
      objectRefId: request.objectRefId,
      language: request.language,
      statuses: ACTIVE_STATUSES,
    }
    // The path every stale page takes once its job exists: one indexed read, no write, no lock.
    // A read reports the job it found and never touches it -- pushing a pending job's start out
    // would make the reader delay the rewrite it is waiting for, and a polled page would say
    // "being rewritten" for as long as anyone kept looking, with nothing running.
    const active = await this.latest(this.db, key)
    if (active && (!request.restore || active.restore_request)) return this.coalesced(active, request)

    // Nothing active, so this call may have to INSERT -- and that decision cannot be made outside a
    // lock. Two readers of one stale page arrive here together; a caller without a fingerprint is
    // identified by a fresh UUID (see below), so their idempotency keys differ and `ensure`
    // coalesces nothing. Both would insert, and each row is a 103-162 s provider generation.
    return await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${objectWikiRegenerationLockIdentity(
        request.tenantId,
        request.objectRefId,
        request.language
      )}, 0))`.execute(trx)
      // Re-read INSIDE the lock: the loser of the race sees the winner's committed row here and
      // returns it, which is the whole point of taking the lock.
      const concurrent = await this.latest(trx, key)
      if (concurrent) {
        if (!request.restore || concurrent.restore_request) return this.coalesced(concurrent, request)
        await new PreparedWorkLedgerService(trx).cancel({ tenantId: request.tenantId,
          preparedJobId: concurrent.id, reason: 'Owner requested restoration of an earlier contact profile version' })
      }

      const metadata: ObjectWikiRegenerationJobMetadata = {
        schema: OBJECT_WIKI_REGENERATION_JOB_SCHEMA,
        object_ref_id: request.objectRefId,
        object_type: request.objectType,
        object_id: request.objectId,
        language: request.language,
        requested_by_user_id: request.userId,
        requested_fingerprint: request.fingerprint,
        origin: request.origin,
        enqueued_at: now.toISOString(),
        ...(request.restore ? { restore: request.restore } : {}),
      }
      /**
       * The hash covers the job's IDENTITY and nothing else -- deliberately not the whole metadata.
       *
       * `PreparedWorkLedgerService.ensure` refuses an idempotency key it has seen before with a
       * different `source_hash` (`PREPARED_WORK_IDEMPOTENCY_CONFLICT`). The key is time-invariant,
       * so hashing `enqueued_at`, `requested_by_user_id` or `origin` with it guaranteed that
       * collision on the second enqueue of the same page and fingerprint -- reachable on an
       * ordinary path: a rejected model output settles the page as `deterministic`, the runner
       * fails the job, three attempts later the row is `permanent_error`, and from then on EVERY
       * read of that page threw, with the raw error reaching the model prompt and the page. Those
       * three fields stay in `metrics` where the runner reads them; only what makes this job THIS
       * job is hashed.
       */
      const { source_hash: subjectSourceHash, page_revision } = await this.readSourceRevision(trx, request)
      // A read is not a request to repeat exhausted work. A legacy action has no page
      // revision, so keep its failure visible until a change event or explicit refresh.
      if (request.origin === 'read') {
        const settled = await this.latest(trx, { ...key, userId: request.userId,
          statuses: ['completed', 'permanent_error'] })
        if (settled?.status === 'permanent_error' && !settled.restore_request &&
            settled.source_hash === subjectSourceHash &&
            settled.requested_fingerprint === request.fingerprint &&
            (settled.page_revision == null || settled.page_revision === page_revision)) {
          return regenerationJobState(settled)
        }
      }
      // A caller without a fingerprint (an applied item action knows the page changed without
      // having assembled the input) still needs an identity no earlier job can collide with. It is
      // also why the advisory lock above is load-bearing rather than belt-and-braces.
      const identity = request.restore
        ? `restore:${request.restore.projection_id}:${request.restore.request_id}`
        : request.fingerprint ?? `action:${randomUUID()}`
      const policy = getPreparationLaneOperationalPolicy(OBJECT_WIKI_REGENERATION_LANE)
      await new PreparedWorkLedgerService(trx).ensure({
        tenantId: request.tenantId,
        // Set, not NULL, and that is what makes this lookup affordable: `idx_prepared_job_object`
        // (tenant_id, object_ref_id, created_at DESC) WHERE object_ref_id IS NOT NULL already
        // exists, and it is the only index on this 1.1M-row table that can answer "is a job queued
        // for this page?". With it NULL there is none, and `latest()` was a Parallel Seq Scan.
        objectRefId: request.objectRefId,
        // The runner refuses any other value; the constant's doc comment says why it is this one.
        sourceJobTable: OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
        sourceJobId: pageJobKey(request.objectRefId, request.language),
        lane: OBJECT_WIKI_REGENERATION_LANE,
        requirementKey: null,
        // `object_ref.source_hash`, not the wiki fingerprint: setting `object_ref_id` above turns
        // on `PreparedWorkLedgerService.complete`'s guard, which refuses to complete unless this
        // column still equals the object's own source hash.
        sourceHash: subjectSourceHash,
        jobVersion: OBJECT_WIKI_REGENERATION_JOB_VERSION,
        // The source hash is IN the key, so the key determines the hash and
        // `PREPARED_WORK_IDEMPOTENCY_CONFLICT` is unreachable by construction. It was reachable
        // before: the key was time-invariant while the hash covered `enqueued_at`, so the second
        // enqueue of the same page and fingerprint threw -- and a page whose job had settled into
        // `permanent_error` would then throw on EVERY read, with the raw error reaching the model
        // prompt and the UI.
        idempotencyKey: `${OBJECT_WIKI_REGENERATION_IDEMPOTENCY_PREFIX}${request.objectRefId}:${request.language}:${identity}:${subjectSourceHash}`,
        // p2, matching `prepared.object_register`, and NOT the p4 the lane started with. Untracked
        // discovery is one shared window `ORDER BY priority_class, run_after, created_at, id LIMIT
        // 100` across all lanes, and dev currently holds 57,372 due p3 `prepared.signal` rows and
        // 22,103 due p4 `prepared.refresh` rows -- a p4 job would never be in the top 100, so the
        // page would say `queued` forever. p2 clears both backlogs. It is not higher because p2
        // ties with `prepared.object_register`, which other lanes depend on, and a tie is broken by
        // `run_after` -- so an older registration still goes first.
        priorityClass: 'p2',
        maxAttempts: policy.retry.maxAttempts,
        // Due immediately. There is no quiet window to wait out: nothing on the write side
        // enqueues, so a burst of unit writes produces no jobs at all until someone reads the page,
        // and the page key already collapses however many reads that is into this one row. A delay
        // here would only be time the reader spends looking at a page that is known to be behind.
        runAfter: now,
        metrics: { object_wiki_regeneration: metadata, object_wiki_page_revision: page_revision },
      })
      const created = await this.latest(trx, key)
      return created ? regenerationJobState(created) : OBJECT_WIKI_REGENERATION_IDLE
    })
  }

  private coalesced(active: ObjectWikiRegenerationJobRow, request: ObjectWikiRegenerationRequest) {
    if (request.restore && (active.restore_request?.projection_id !== request.restore.projection_id ||
      active.restore_request?.request_id !== request.restore.request_id)) {
      throw new ObjectWikiRestoreError('WIKI_RESTORE_PAGE_BUSY', 409)
    }
    if (active.restore_request && request.origin === 'manual') {
      throw new ObjectWikiRestoreError('WIKI_RESTORE_PAGE_BUSY', 409)
    }
    const state = regenerationJobState(active)
    // The page lock is shared, but another actor's error details are private.
    return active.requested_by && active.requested_by !== request.userId
      ? { ...state, last_error_at: null, last_error_reason: null }
      : state
  }

  async peek(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly language: WikiLanguage
    readonly userId?: string
  }): Promise<ObjectWikiRegenerationJobState> {
    const active = await this.latest(this.db, { ...input, statuses: ACTIVE_STATUSES })
    if (active) return regenerationJobState(active)
    // No job waiting: the only thing still worth saying is that the last one failed. A page whose
    // rewrite failed must never look like a page nobody has tried to rewrite. But a failure that a
    // later completed job has superseded is history, not state -- so this looks at the newest
    // SETTLED row (failure or success) and reports the failure only when that newest row IS one.
    // `regenerationJobState` has no `completed` branch to hit: `ObjectWikiRegenerationJobState`
    // only models 'none' | 'queued' | 'running' | 'failed', and `settled` only ever reaches it
    // below through the ternary's `permanent_error` arm -- a completed row never reaches it.
    const settled = await this.latest(this.db, {
      ...input,
      statuses: ['permanent_error', 'completed'],
    })
    return settled?.status === 'permanent_error'
      ? regenerationJobState(settled)
      : OBJECT_WIKI_REGENERATION_IDLE
  }

  /**
   * The newest job row for one page in any of the given states.
   *
   * Leads on `(tenant_id, object_ref_id)` so `idx_prepared_job_object` serves it. The first form of
   * this query filtered on `metrics_json` and was a Parallel Seq Scan of `prepared_job` --
   * 1,149,235 rows, 2.9 GB, ~1.36 GB of I/O and 0.9-1.75 s per call against a 128 MB
   * `shared_buffers` -- on a path that runs on every stale page read. `idx_prepared_job_tenant_due`
   * cannot serve it either: it is partial on `status IN ('pending','retry_scheduled')` and this
   * lookup must also see `running`. Lane, status and language stay as residual filters over the
   * handful of rows one object_ref has ever had.
   */
  private async latest(
    executor: Kysely<Database>,
    input: {
      readonly tenantId: string
      readonly objectRefId: string
      readonly language: WikiLanguage
      readonly statuses: readonly string[]
      readonly userId?: string
    }
  ): Promise<ObjectWikiRegenerationJobRow | null> {
    const result = await sql<ObjectWikiRegenerationJobRow>`
      SELECT id::text, status, created_at, updated_at, run_after, error_json, source_hash,
        metrics_json #>> '{object_wiki_regeneration,requested_by_user_id}' AS requested_by,
        metrics_json #>> '{object_wiki_regeneration,requested_fingerprint}' AS requested_fingerprint,
        metrics_json ->> 'object_wiki_page_revision' AS page_revision,
        metrics_json #> '{object_wiki_regeneration,restore}' AS restore_request,
        CASE WHEN status IN ('pending', 'retry_scheduled', 'running') AND error_json IS NULL THEN (
          SELECT CASE WHEN prior.status = 'permanent_error' THEN
            jsonb_build_object('at', prior.updated_at, 'error', prior.error_json) END
          FROM public.prepared_job AS prior
          WHERE prior.tenant_id = job.tenant_id AND prior.object_ref_id = job.object_ref_id
            AND prior.lane = job.lane AND prior.source_job_id = job.source_job_id
            AND prior.status IN ('completed', 'permanent_error')
            AND prior.metrics_json #>> '{object_wiki_regeneration,requested_by_user_id}'
              = job.metrics_json #>> '{object_wiki_regeneration,requested_by_user_id}'
            AND prior.metrics_json #> '{object_wiki_regeneration,restore}' IS NULL
          ORDER BY prior.created_at DESC, prior.id DESC LIMIT 1
        ) END AS previous_failure
      FROM public.prepared_job AS job
      WHERE tenant_id = ${input.tenantId}::uuid
        AND object_ref_id = ${input.objectRefId}::uuid
        AND lane = ${OBJECT_WIKI_REGENERATION_LANE}
        AND source_job_id = ${pageJobKey(input.objectRefId, input.language)}
        AND status IN (${sql.join(input.statuses.map((status) => sql`${status}`))})
        ${input.userId ? sql`AND metrics_json #>> '{object_wiki_regeneration,requested_by_user_id}' = ${input.userId}` : sql``}
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `.execute(executor)
    return result.rows[0] ?? null
  }

  /**
   * `object_ref.source_hash`, which `PreparedWorkLedgerService.complete` fences on once
   * `object_ref_id` is set. Read here rather than carried in, because the enqueuing read has no
   * reason to know it.
   */
  private async readSourceRevision(executor: Kysely<Database>, request: ObjectWikiRegenerationRequest) {
    const result = await sql<{ source_hash: string; page_revision: string }>`
      SELECT source_hash, COALESCE((
        SELECT projection_id::text || ':' || refresh_version::text
        FROM public.object_wiki_projection_certification
        WHERE tenant_id = ${request.tenantId}::uuid AND object_ref_id = ${request.objectRefId}::uuid
          AND language = ${request.language}
        ORDER BY certified_at DESC, projection_id DESC
        LIMIT 1
      ), 'uncertified') AS page_revision
      FROM public.object_ref
      WHERE tenant_id = ${request.tenantId}::uuid AND id = ${request.objectRefId}::uuid
    `.execute(executor)
    const revision = result.rows[0]
    if (!revision?.source_hash) throw new Error('OBJECT_WIKI_REGENERATION_SUBJECT_SOURCE_HASH_MISSING')
    return revision
  }
}

function readError(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const error = value as Record<string, unknown>
  const code = typeof error.code === 'string' ? error.code : null
  const message = typeof error.message === 'string' ? error.message : null
  if (!code && !message) return null
  return [code, message].filter(Boolean).join(': ').slice(0, 240)
}

/** One `prepared_job` row as the page reports it. */
export function regenerationJobState(
  row: ObjectWikiRegenerationJobRow
): ObjectWikiRegenerationJobState {
  const failure = row.error_json ?? row.previous_failure?.error
  const rawError = readError(failure)
  const error = rawError && row.restore_request
    ? objectWikiRestoreFailureMessage((row.error_json as { code?: string })?.code ?? '')
    : (failure as { code?: string } | null)?.code === 'OBJECT_WIKI_GENERATION_PRESERVED'
      ? 'Die neue Profilfassung wurde nicht gespeichert. Die bisherige Seite bleibt erhalten.'
    : rawError
  const lastErrorAt = row.previous_failure
    ? new Date(row.previous_failure.at).toISOString()
    : error ? row.updated_at.toISOString() : null
  if (row.status === 'running') {
    return {
      status: 'running',
      queued_at: row.created_at.toISOString(),
      // `prepared_job` has no `started_at`; the claim UPDATE is the last write before the work
      // begins, and `prepared_job_set_updated_at` stamps it, so this IS the start time.
      started_at: row.updated_at.toISOString(),
      last_error_at: lastErrorAt,
      last_error_reason: error,
    }
  }
  if (row.status === 'permanent_error') {
    return {
      status: 'failed',
      queued_at: row.created_at.toISOString(),
      started_at: null,
      last_error_at: row.updated_at.toISOString(),
      last_error_reason: error,
    }
  }
  // pending / retry_scheduled. A retry still carries the error that caused it: the page says both
  // that a rewrite is coming and that the last one did not finish.
  return {
    status: 'queued',
    queued_at: row.created_at.toISOString(),
    started_at: null,
    last_error_at: lastErrorAt,
    last_error_reason: error,
  }
}
